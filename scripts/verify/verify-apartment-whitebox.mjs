import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  area, collisionBoxes, depth, furniture, hallDepth, isWalkable, markers, rooms, spawn, width,
} from '../../world/rooms/apartment-whitebox/plan.mjs';

const output = resolve(process.argv[2] ?? 'world/tmp/apartment-whitebox');
const collisions = collisionBoxes();
const checked = (message) => console.log(`PASS ${message}`);

const byId = Object.fromEntries(rooms.map((room) => [room.id, room]));
assert.equal(rooms.length, 13);
assert.ok(area(byId.primary) >= 28 && area(byId.ensuite) >= 11 && area(byId.study) >= 17.5);
assert.equal(furniture.find(([name]) => name === 'study-double-desk')[4], 4);
checked('13 named spaces, enlarged suite and study, 4 m desk');

const scale = 10;
const cols = Math.ceil(width * scale) + 1;
const rows = Math.ceil((depth + hallDepth) * scale) + 1;
const cell = (x, z) => Math.round(z * scale) * cols + Math.round(x * scale);
const queue = [cell(spawn.x, spawn.z)];
const visited = new Set(queue);
for (let i = 0; i < queue.length; i += 1) {
  const a = queue[i] % cols;
  const b = Math.floor(queue[i] / cols);
  for (const [x, z] of [[a - 1, b], [a + 1, b], [a, b - 1], [a, b + 1]]) {
    const index = z * cols + x;
    if (x < 0 || x >= cols || z < 0 || z >= rows || visited.has(index)) continue;
    if (!isWalkable(x / scale, z / scale, collisions)) continue;
    visited.add(index);
    queue.push(index);
  }
}
for (const { id, point } of rooms) {
  assert.ok(isWalkable(...point, collisions), `${id} inspection point blocked`);
  assert.ok(visited.has(cell(...point)), `${id} is unreachable from elevator`);
}
for (const [name, x, z] of markers) {
  assert.ok(isWalkable(x, z, collisions), `${name} marker blocked`);
}
assert.equal(isWalkable(9, 0.2, collisions), false, 'French window is solid');
assert.equal(isWalkable(6.2, 3, collisions), false, 'Partition is solid');
assert.ok(isWalkable(8.3, 13.5, collisions), 'Front door passage is clear');
checked('all 13 room points reachable from elevator with furniture and wall collisions');

const binary = await readFile(join(output, 'apartment-whitebox.glb'));
assert.equal(binary.toString('ascii', 0, 4), 'glTF');
assert.equal(binary.readUInt32LE(4), 2);
assert.equal(binary.readUInt32LE(8), binary.length);
const gltf = JSON.parse(binary.toString('utf8', 20, 20 + binary.readUInt32LE(12)));
const nodes = new Set(gltf.nodes.map(({ name }) => name));
for (const name of ['Ceilings', 'Walls', 'Doors', 'Furniture_placeholders', 'Gameplay_markers', ...markers.map(([name]) => name)]) {
  assert.ok(nodes.has(name), `Missing GLB node ${name}`);
}
assert.ok(gltf.meshes.length >= 120);
const layout = JSON.parse(await readFile(join(output, 'apartment-layout.json'), 'utf8'));
assert.deepEqual(layout.rooms, rooms);
assert.deepEqual(layout.collision.footprints, collisions);
assert.ok(layout.doors.some(({ id }) => id === 'front-door'));
checked(`glTF 2.0, ${gltf.meshes.length} meshes, named groups/markers and matching layout export`);

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { GLTFLoader } = await import(pathToFileURL(requireWorld.resolve('three/addons/loaders/GLTFLoader.js')).href);
const { Box3, Vector3 } = requireWorld('three');
const buffer = binary.buffer.slice(binary.byteOffset, binary.byteOffset + binary.byteLength);
const loaded = await new GLTFLoader().parseAsync(buffer, '');
const size = new Box3().setFromObject(loaded.scene).getSize(new Vector3());
assert.ok(Math.abs(size.x - 18.66) < 0.002 && Math.abs(size.z - 16.36) < 0.002);
assert.ok(loaded.scene.getObjectByName('study-double-desk'));
checked('GLB opens in Three.js with expected metre scale and accessible furniture nodes');

const { chromium, devices } = requireWorld('playwright');
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-swiftshader'] });
const url = pathToFileURL(join(output, 'index.html')).href;

try {
  const errors = [];
  const offlineRequests = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 }, offline: true });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (event) => { if (event.type() === 'error') errors.push(event.text()); });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) offlineRequests.push(request.url()); });
  await page.goto(url);
  const stage = page.locator('#stage');
  await page.waitForSelector('#stage[data-ready="true"]');
  assert.equal(await page.locator('#room-buttons button').count(), 13);
  assert.equal(await page.locator('#labels button:visible').count(), 13);
  await page.locator('#labels [data-room="ensuite"]').click();
  assert.equal(await page.locator('#room-area').textContent(), '约 11.0 m²');
  const label = page.locator('#labels [data-room="primary"]');
  const labelBefore = await label.boundingBox();
  await page.mouse.move(110, 170);
  await page.mouse.down();
  await page.mouse.move(205, 170, { steps: 4 });
  await page.mouse.up();
  const labelAfter = await label.boundingBox();
  assert.ok(Math.abs(labelAfter.x - labelBefore.x) > 2 || Math.abs(labelAfter.y - labelBefore.y) > 2);
  await page.reload();
  await page.waitForSelector('#stage[data-ready="true"]');
  await page.screenshot({ path: join(output, 'floor-plan.png') });
  checked('offline desktop render, room labels, area display and orbit drag');

  await page.getByRole('button', { name: '进屋漫游' }).click();
  await page.waitForSelector('#stage[data-location="elevator"]');
  await page.keyboard.down('w');
  try {
    await page.waitForSelector('#stage[data-location="entry"]', { timeout: 10000 });
    await page.waitForSelector('#stage[data-location="corridor"]', { timeout: 10000 });
    await page.waitForSelector('#stage[data-location="living"]', { timeout: 10000 });
  } finally {
    await page.keyboard.up('w');
  }
  checked('live walk from elevator through entrance and corridor to living room');
  for (const { id } of rooms) {
    await page.locator(`#room-buttons [data-room="${id}"]`).click();
    await page.waitForSelector(`#stage[data-location="${id}"]`);
  }
  await page.screenshot({ path: join(output, 'study-walkthrough.png') });
  await page.getByRole('button', { name: '回电梯厅' }).click();
  assert.equal(await stage.getAttribute('data-mode'), 'walk');
  await page.waitForSelector('#stage[data-location="elevator"]');
  await page.getByRole('button', { name: '户型俯看' }).click();
  assert.equal(await stage.getAttribute('data-mode'), 'overview');
  assert.deepEqual(errors, []);
  assert.deepEqual(offlineRequests, []);
  checked('13 room jumps, return to elevator, switch view, zero browser errors/network requests');

  const mobile = await browser.newPage({ ...devices['Pixel 5'], offline: true });
  await mobile.goto(url);
  await mobile.waitForSelector('#stage[data-ready="true"]');
  await mobile.getByRole('button', { name: '进屋漫游' }).tap();
  assert.ok(await mobile.getByRole('button', { name: '前进' }).isVisible());
  await mobile.waitForSelector('#stage[data-location="elevator"]');
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  checked('mobile viewport renders, shows touch controls and has no horizontal overflow');

  if (process.env.APARTMENT_PREVIEW_URL) {
    const dev = await browser.newPage({ viewport: { width: 1180, height: 820 } });
    const devErrors = [];
    dev.on('pageerror', (error) => devErrors.push(error.message));
    const response = await dev.goto(process.env.APARTMENT_PREVIEW_URL);
    assert.equal(response.status(), 200);
    await dev.waitForSelector('#stage[data-ready="true"]');
    assert.equal(await dev.locator('#room-buttons button').count(), 13);
    assert.deepEqual(devErrors, []);
    checked('existing AIO dev service renders the source preview');
  }
} finally {
  await browser.close();
}
