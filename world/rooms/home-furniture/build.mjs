import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import vm from 'node:vm';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { textureCompress } from '@gltf-transform/functions';
import { MeshoptDecoder } from 'meshoptimizer';
import sharp from 'sharp';
import { sources } from './sources.mjs';
import { renderCatalogue } from './catalogue.mjs';

const [blender, target] = process.argv.slice(2);
if (!blender || !target) throw new Error('Usage: node world/rooms/home-furniture/build.mjs <blender.exe> <output>');
const output = resolve(target);
const require = createRequire(import.meta.url);
const basisJs = require.resolve('three/addons/libs/basis/basis_transcoder.js');
const context = vm.createContext({ TextDecoder, TextEncoder, console });
vm.runInContext(await readFile(basisJs, 'utf8'), context, { filename: basisJs });
const basis = await context.BASIS({ wasmBinary: await readFile(join(dirname(basisJs), 'basis_transcoder.wasm')) });
basis.initializeBasis();
await MeshoptDecoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
const hash = (data, algorithm = 'sha256') => createHash(algorithm).update(data).digest('hex');

async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(45000), headers: { 'User-Agent': 'AIO Furniture Asset Build/1.0' } });
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return response;
}

async function download(url, path, expected) {
  await mkdir(dirname(path), { recursive: true });
  let data = await readFile(path).catch(() => null);
  const matches = (bytes) => bytes && expected &&
    bytes.length === expected.size && hash(bytes, expected.algorithm) === expected.digest;
  if (!matches(data)) {
    data = Buffer.from(await (await get(url)).arrayBuffer());
    if (expected && !matches(data)) throw new Error(`Vendor checksum mismatch for ${basename(path)}`);
    if (path.endsWith('.glb') && (data.toString('ascii', 0, 4) !== 'glTF' || data.readUInt32LE(8) !== data.length)) {
      throw new Error(`Invalid GLB download: ${basename(path)}`);
    }
    await writeFile(path, data);
  }
  return { file: path, bytes: data.length, sha256: hash(data), url, verifiedAgainstSource: Boolean(expected) };
}

async function editableGlb(input, targetPath) {
  const doc = await io.read(input);
  for (const texture of doc.getRoot().listTextures().filter((entry) => entry.getMimeType() === 'image/ktx2')) {
    const file = new basis.KTX2File(new Uint8Array(texture.getImage()));
    try {
      const width = file.getWidth();
      const height = file.getHeight();
      if (!file.isValid() || !file.startTranscoding()) throw new Error(`Invalid KTX2 in ${basename(input)}`);
      const pixels = new Uint8Array(file.getImageTranscodedSizeInBytes(0, 0, 0, 13));
      if (!file.transcodeImage(pixels, 0, 0, 0, 13, 0, -1, -1)) throw new Error(`Cannot decode KTX2 in ${basename(input)}`);
      const png = await sharp(Buffer.from(pixels), { raw: { width, height, channels: 4 } }).resize({
        width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true,
      }).png().toBuffer();
      texture.setImage(png).setMimeType('image/png');
    } finally {
      file.close();
      file.delete();
    }
  }
  for (const ext of doc.getRoot().listExtensionsUsed()) {
    if (['EXT_meshopt_compression', 'KHR_texture_basisu'].includes(ext.extensionName)) ext.dispose();
  }
  await io.write(targetPath, doc);
}

const sourceDir = join(output, 'source');
async function prepare(asset) {
  const dir = join(sourceDir, asset.id);
  let input;
  let files;
  if (asset.kind === 'blend') {
    const meta = await (await get(`https://api.polyhaven.com/files/${asset.id}`)).json();
    const main = meta.blend['1k'].blend;
    input = join(dir, basename(new URL(main.url).pathname));
    files = await Promise.all([
      [input, main],
      ...Object.entries(main.include).map(([path, item]) => {
        const candidate = resolve(dir, path);
        if (!candidate.startsWith(resolve(dir) + '\\') && !candidate.startsWith(resolve(dir) + '/')) {
          throw new Error('Asset path falls outside source directory');
        }
        return [candidate, item];
      }),
    ].map(([path, { url, size, md5 }]) => download(url, path, { size, algorithm: 'md5', digest: md5 })));
  } else {
    input = join(dir, 'original.glb');
    let expected;
    let url = asset.url;
    if (asset.provider === 'tevy') {
      const meta = await (await get(`${asset.page}.json`)).json();
      if (meta.license !== 'CC0-1.0') throw new Error(`License changed for ${asset.id}`);
      const entry = meta.versions.find((version) => version.version === 1).files.find(({ lod }) => lod === asset.lod);
      expected = { size: entry.bytes, algorithm: 'sha256', digest: entry.sha256 };
      url = new URL(entry.path, asset.page).href;
    }
    files = [await download(url, input, expected)];
    if (asset.provider === 'tevy') {
      const converted = join(dir, 'blender-input.glb');
      await editableGlb(input, converted);
      input = converted;
    }
  }
  console.log(`Downloaded and prepared ${asset.id}`);
  return { ...asset, license: 'CC0-1.0', input, files };
}

await mkdir(output, { recursive: true });
const prepared = [];
// Keep peak texture-decoding memory bounded while downloads from each provider still overlap.
for (let i = 0; i < sources.length; i += 3) {
  const batch = await Promise.allSettled(sources.slice(i, i + 3).map(prepare));
  for (const item of batch) {
    if (item.status === 'fulfilled') prepared.push(item.value);
    else console.warn(item.reason.message);
  }
}
if (!prepared.length) throw new Error('No assets prepared');
const spec = join(output, 'sources.json');
await writeFile(spec, JSON.stringify(prepared, null, 2) + '\n', 'utf8');
const py = fileURLToPath(new URL('package-furniture.py', import.meta.url));
const catalogue = [];
for (const asset of prepared) {
  await new Promise((done, fail) => {
    const child = spawn(blender, ['--background', '--factory-startup', '--disable-autoexec', '--threads', '6',
      '--python-exit-code', '1', '--python', py, '--', spec, output, asset.id], {
      stdio: 'inherit', windowsHide: true, env: { ...process.env, TEMP: output, TMP: output },
    });
    child.on('error', fail);
    child.on('exit', (code) => code === 0 ? done() : fail(new Error(`Blender exited with ${code} for ${asset.id}`)));
  });
  const item = JSON.parse(await readFile(join(output, 'assets', asset.id, 'asset.json'), 'utf8'));
  const modelPath = join(output, item.glb);
  const doc = await io.read(modelPath);
  await doc.transform(textureCompress({ encoder: sharp, resize: [1024, 1024], quality: 86 }));
  const binary = await io.writeBinary(doc);
  await writeFile(modelPath, binary);
  catalogue.push({ ...item, glb_bytes: binary.length });
}
await writeFile(join(output, 'catalog.json'), JSON.stringify(catalogue, null, 2) + '\n', 'utf8');
await writeFile(join(output, 'index.html'), renderCatalogue(catalogue), 'utf8');
if (prepared.length !== sources.length) process.exitCode = 2;
