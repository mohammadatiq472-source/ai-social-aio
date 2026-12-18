import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sources } from '../../world/rooms/home-furniture/sources.mjs';

const output = resolve(process.argv[2] ?? 'D:/AIO-Home-Furniture-20261129');
const catalogue = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(join(output, 'catalog.json'))));
assert.deepEqual(catalogue.map(({ id }) => id), sources.map(({ id }) => id));
const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const sharp = requireWorld('sharp');
for (const asset of catalogue) {
  assert.equal(asset.license, 'CC0-1.0');
  assert.ok(Object.values(asset.dimensions_m).every((x) => x > 0 && x < 6));
  assert.ok(asset.triangles > 100 && asset.materials > 0);
  const model = await readFile(join(output, asset.glb));
  assert.equal(model.length, asset.glb_bytes);
  assert.equal(model.toString('ascii', 0, 4), 'glTF');
  assert.equal(model.readUInt32LE(8), model.length);
  const gltf = JSON.parse(model.toString('utf8', 20, 20 + model.readUInt32LE(12)));
  assert.ok(gltf.meshes.length > 0);
  assert.ok(gltf.materials.length > 0);
  assert.ok(gltf.images?.length > 0 && gltf.images.every(({ bufferView, mimeType }) => Number.isInteger(bufferView) && /image\/(jpeg|png|webp)/.test(mimeType)), asset.id);
  assert.ok(gltf.buffers.every(({ uri }) => !uri));
  const binStart = 28 + model.readUInt32LE(12);
  for (const { bufferView } of gltf.images) {
    const { byteOffset = 0, byteLength } = gltf.bufferViews[bufferView];
    const map = await sharp(model.subarray(binStart + byteOffset, binStart + byteOffset + byteLength)).metadata();
    assert.ok(map.width <= 1024 && map.height <= 1024, `Oversized GLB map: ${asset.id}`);
  }
  const preview = await sharp(join(output, asset.preview)).metadata();
  assert.equal(preview.width, 640);
  assert.equal(preview.height, 480);
  assert.ok((await readFile(join(output, asset.blend))).length > 5000);
  for (const source of asset.sources) {
    const bytes = await readFile(join(output, source.file));
    assert.equal(bytes.length, source.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), source.sha256);
  }
  console.log(`PASS ${asset.id} ${asset.triangles} tris, ${gltf.images.length} embedded textures, preview and source hashes`);
}

const { chromium } = requireWorld('playwright');
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ offline: true, viewport: { width: 1400, height: 950 } });
  await page.goto(pathToFileURL(join(output, 'index.html')).href);
  assert.equal(await page.locator('article').count(), catalogue.length);
  assert.equal(await page.locator('article a[download]').count(), catalogue.length * 2);
  assert.ok(await page.locator('img').evaluateAll((images) => images.every(({ complete, naturalWidth }) => complete && naturalWidth === 640)));
  await page.screenshot({ path: join(output, 'catalogue-preview.jpg'), fullPage: true, quality: 86 });
  console.log(`PASS browser catalogue and ${catalogue.length} local preview images`);
} finally {
  await browser.close();
}
