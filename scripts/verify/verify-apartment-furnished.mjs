import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { furnishedRooms } from '../../world/rooms/apartment-whitebox/furnished-plan.mjs';
import { depth, furniture, hallDepth, isWalkable, markers, rooms, spawn, width } from '../../world/rooms/apartment-whitebox/plan.mjs';

const output = resolve(process.argv[2] ?? 'world/tmp/apartment-furnished');
const binary = await readFile(join(output, 'apartment-furnished.glb'));
assert.equal(binary.toString('ascii', 0, 4), 'glTF');
assert.equal(binary.readUInt32LE(4), 2);
assert.equal(binary.readUInt32LE(8), binary.length);
assert.ok(binary.length < 8 * 1024 * 1024);
const model = JSON.parse(binary.toString('utf8', 20, 20 + binary.readUInt32LE(12)));
const nodes = new Map(model.nodes.map((node) => [node.name, node]));
const layout = JSON.parse(await readFile(join(output, 'apartment-layout.json'), 'utf8'));
const provenance = JSON.parse(await readFile(join(output, 'asset-provenance.json'), 'utf8'));
assert.deepEqual(layout.rooms, rooms);
assert.deepEqual(layout.markers, markers);
assert.deepEqual(layout.furniture.slice(0, furniture.length), furniture);
assert.equal(layout.furniture.length, 39);
assert.equal(nodes.get('Furniture_assets').children.length, 39);
assert.equal(nodes.has('Furniture_placeholders'), false);
for (const [name] of layout.furniture) {
  const node = nodes.get(name);
  assert.ok(node?.children?.length, `Asset missing geometry: ${name}`);
  assert.ok(node.children.some((child) => model.nodes[child].mesh !== undefined));
}
const imported = [...nodes.values()].filter((node) => node.extras?.asset_license === 'CC0-1.0');
assert.equal(imported.length, 5);
assert.deepEqual(new Set(imported.map((node) => node.extras.asset_source)), new Set(provenance.map((item) => item.page)));
assert.ok(provenance.every((item) => item.files.every((file) => /^[a-f0-9]{64}$/.test(file.sha256))));
assert.ok(model.images.length >= 12);
assert.ok(nodes.has('dining_pendant') && nodes.has('living_woven_rug') && nodes.has('gym_full_mirror'));
const triangles = model.meshes.reduce((sum, mesh) => sum + mesh.primitives.reduce(
  (count, primitive) => count + model.accessors[primitive.indices].count / 3, 0,
), 0);
console.log(`PASS GLB 39 furnishing assets, 5 placed CC0 instances, ${triangles} triangles, ${binary.length} bytes`);

const step = 10;
const cols = width * step + 1;
const rows = (depth + hallDepth) * step + 1;
const key = (x, z) => Math.round(z * step) * cols + Math.round(x * step);
const queue = [key(spawn.x, spawn.z)];
const visited = new Set(queue);
const footprints = layout.collision.footprints;
for (let i = 0; i < queue.length; i += 1) {
  const x = queue[i] % cols;
  const z = Math.floor(queue[i] / cols);
  for (const [nextX, nextZ] of [[x - 1, z], [x + 1, z], [x, z - 1], [x, z + 1]]) {
    const index = nextZ * cols + nextX;
    if (nextX < 0 || nextX >= cols || nextZ < 0 || nextZ >= rows || visited.has(index)) continue;
    if (!isWalkable(nextX / step, nextZ / step, footprints)) continue;
    visited.add(index);
    queue.push(index);
  }
}
for (const { id, point } of rooms) {
  const [x, z] = furnishedRooms[id]?.view ?? point;
  assert.ok(isWalkable(x, z, footprints), `Furnished viewpoint obstructed: ${id}`);
  assert.ok(visited.has(key(x, z)), `Furnished viewpoint unreachable: ${id}`);
}
for (const [id, x, z] of markers) assert.ok(isWalkable(x, z, footprints), `Marker obstructed: ${id}`);
console.log('PASS added furniture collision, all 13 room viewpoints reachable, role markers clear');

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium, devices } = requireWorld('playwright');
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-swiftshader'] });
const url = pathToFileURL(join(output, 'index.html')).href;
const stageReady = '#stage[data-ready="true"][data-furnished="true"]';

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 }, offline: true });
  const errors = [];
  const requests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  await page.goto(url);
  await page.waitForSelector(stageReady, { timeout: 25000 });
  assert.equal(await page.locator('#labels button:visible').count(), 13);
  assert.match(await page.locator('#room-note').textContent(), /燕麦色三人沙发/);
  await page.screenshot({ path: join(output, 'overview.png') });
  console.log('PASS textured asset GLB loaded in offline desktop overview');
  await page.getByRole('button', { name: '进屋漫游' }).click();
  await page.waitForSelector('#stage[data-location="elevator"]');
  await page.keyboard.down('w');
  try {
    await page.waitForSelector('#stage[data-location="entry"]', { timeout: 16000 });
    await page.waitForSelector('#stage[data-location="corridor"]', { timeout: 16000 });
    await page.waitForSelector('#stage[data-location="living"]', { timeout: 16000 });
  } finally {
    await page.keyboard.up('w');
  }
  console.log('PASS physically walked elevator, foyer, corridor and living room in furnished preview');
  const snapshots = new Set(['living', 'study', 'kitchen', 'primary', 'ensuite', 'bed-a', 'bed-b', 'gym', 'dining', 'bath-a']);
  for (const { id } of rooms) {
    await page.locator(`#room-buttons [data-room="${id}"]`).click();
    await page.waitForSelector(`#stage[data-location="${id}"]`);
    if (snapshots.has(id)) await page.screenshot({ path: join(output, `${id}.png`) });
  }
  await page.getByRole('button', { name: '回电梯厅' }).click();
  await page.waitForSelector('#stage[data-location="elevator"]');
  await page.getByRole('button', { name: '户型俯看' }).click();
  assert.equal(await page.locator('#stage').getAttribute('data-mode'), 'overview');
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, []);
  console.log('PASS all 13 room jumps, 10 room captures, return and view switch, zero browser errors or external requests');

  const mobile = await browser.newPage({ ...devices['Pixel 5'], offline: true });
  await mobile.goto(url);
  await mobile.waitForSelector(stageReady, { timeout: 25000 });
  await mobile.getByRole('button', { name: '进屋漫游' }).tap();
  assert.ok(await mobile.getByRole('button', { name: '前进' }).isVisible());
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  console.log('PASS emulated mobile layout and touch controls');
  if (process.env.APARTMENT_FURNISHED_URL) {
    const dev = await browser.newPage();
    const response = await dev.goto(process.env.APARTMENT_FURNISHED_URL);
    assert.equal(response.status(), 200);
    await dev.waitForSelector(stageReady, { timeout: 25000 });
    console.log('PASS furnished view loaded on the reused AIO local service');
  }
} finally {
  await browser.close();
}
