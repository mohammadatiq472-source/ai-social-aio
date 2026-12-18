import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

const sources = [
  ['modern_coffee_table_01', 'Amin'],
  ['modern_arm_chair_01', 'Vibrant Nordic'],
  ['potted_plant_04', 'James Ray Cock'],
];
const withWalnut = process.argv.includes('--walnut');
const destination = resolve(process.argv.slice(2).find((arg) => arg !== '--walnut') ?? 'world/tmp/apartment-furnished-inputs');

async function get(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'AIO-Apartment-Asset-Build/1.0' },
    signal: AbortSignal.timeout(45000),
  });
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return response;
}

async function download(id, artist, files) {
  const dir = resolve(destination, id);
  const records = await Promise.all(files.map(async ([name, { size, url, md5 }]) => {
    const path = resolve(dir, name);
    if (!path.startsWith(dir + '/') && !path.startsWith(dir + '\\')) throw new Error(`Invalid file name: ${name}`);
    if (new URL(url).origin !== 'https://dl.polyhaven.org') throw new Error(`Unexpected asset origin: ${url}`);
    const valid = (data) => data?.length === size && createHash('md5').update(data).digest('hex') === md5;
    let data = await readFile(path).catch(() => null);
    if (!valid(data)) {
      data = Buffer.from(await (await get(url)).arrayBuffer());
      if (!valid(data)) throw new Error(`Vendor checksum mismatch: ${id}/${name}`);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data);
    }
    return { file: name, bytes: size, sha256: createHash('sha256').update(data).digest('hex') };
  }));
  console.log(`Verified ${id}: ${records.length} files`);
  return { id, artist, license: 'CC0-1.0', page: `https://polyhaven.com/a/${id}`, files: records };
}

const manifest = await Promise.all(sources.map(async ([id, artist]) => {
  const metadata = await (await get(`https://api.polyhaven.com/files/${id}`)).json();
  const gltf = metadata.gltf['1k'].gltf;
  const files = [[basename(gltf.url), gltf], ...Object.entries(gltf.include)];
  return { ...await download(id, artist, files), gltf: basename(gltf.url) };
}));
await writeFile(join(destination, 'provenance.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

if (withWalnut) {
  const materials = await Promise.all([
    ['white_stucco_02', 'Dimitrios Savva'],
    ['black_walnut_veneer_01', 'Jenelle van Heerden'],
    ['oak_wood_planks', 'Dimitrios Savva'],
    ['rough_linen', 'Rico Cilliers / colormass'],
    ['poly_wool_herringbone', 'Rico Cilliers / colormass'],
    ['interior_tiles', 'Charlotte Baglioni'],
    ['terrazzo_tiles', 'Amal Kumar'],
  ].map(async ([id, artist]) => {
    const meta = await (await get(`https://api.polyhaven.com/files/${id}`)).json();
    const files = ['Diffuse', 'nor_gl', 'Rough'].map((key) => {
      const file = meta[key]['1k'].jpg;
      return [basename(file.url), file];
    });
    return download(id, artist, files);
  }));
  await writeFile(join(destination, 'materials-provenance.json'), JSON.stringify(materials, null, 2) + '\n', 'utf8');
}
