import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { room, playerRadius } from '../../world/rooms/home-showroom/layout.mjs';

const target = resolve(process.argv[2] ?? 'D:/AIO-Home-Showroom-20261129');
const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium, devices } = requireWorld('playwright');
const sharp = requireWorld('sharp');
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-swiftshader'] });
const url = pathToFileURL(join(target, 'index.html')).href;
const stageSelector = '#stage[data-ready=true]';
async function snapshot(page, filename) {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  return page.screenshot({ path: join(target, filename) });
}
const state = (page) => page.locator(stageSelector).evaluate((stage) => ({ ...stage.dataset }));

async function move(page, key, axis, direction, destination) {
  await page.keyboard.down(key);
  try {
    await page.waitForFunction(([a, d, v]) => (Number(document.querySelector('#stage').dataset[a]) - v) * d >= 0,
      [axis, direction, destination], { timeout: 12000 });
  } finally {
    await page.keyboard.up(key);
  }
}

function verifyContact(current) {
  for (const property of ['floorGap', 'lampFloorGap']) assert.ok(Math.abs(Number(current[property])) < 0.001, property);
  assert.equal(current.textiles, 'true');
  for (const contact of current.contacts.split(',')) {
    const [samples, gap] = contact.split('/').map(Number);
    assert.ok(samples >= 15 && gap > 0 && gap <= 0.003, contact);
  }
}

try {
  const page = await browser.newPage({ offline: true, viewport: { width: 1280, height: 800 } });
  const errors = [];
  const network = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) network.push(request.url()); });
  await page.goto(url);
  await page.locator(stageSelector).waitFor({ timeout: 45000 }).catch((error) => { throw new Error(errors.join('\n') || error.message); });
  const single = await state(page);
  verifyContact(single);
  assert.equal(single.bed, 'single');
  await snapshot(page, 'single-bed.jpg');
  await page.locator('#shift').click();
  const moved = await state(page);
  for (const key of ['pillowWorld', 'blanketWorld']) {
    const base = single[key].split(',').map(Number);
    const after = moved[key].split(',').map(Number);
    assert.ok(Math.abs(after[0] - base[0] - 0.20) < 0.001);
    assert.ok(Math.abs(after[1] - base[1]) < 0.001);
    assert.ok(Math.abs(after[2] - base[2] - 0.13) < 0.001);
  }
  verifyContact(moved);
  await page.locator('#bedding').click();
  assert.equal((await state(page)).textiles, 'false');
  await page.locator('#bedding').click();
  await page.locator('#shift').click();
  verifyContact(await state(page));
  console.log('PASS single bed and lamp on floor, independent pillow and blanket contact and follow measured bed movement');

  await page.locator('#view').click();
  assert.equal((await state(page)).view, 'overview');
  const lit = await snapshot(page, 'lamp-on.jpg');
  await page.locator('#lamp').click();
  assert.equal((await state(page)).lamp, 'false');
  const unlit = await snapshot(page, 'lamp-off.jpg');
  const region = { left: 485, top: 265, width: 380, height: 225 };
  const [on, off] = await Promise.all([lit, unlit].map((shot) => sharp(shot).extract(region).greyscale().raw().toBuffer()));
  const delta = on.reduce((sum, pixel, i) => sum + pixel - off[i], 0) / on.length;
  assert.ok(delta > 3, `Lamp did not light furniture and floor: mean luminance change ${delta.toFixed(2)}`);
  await page.locator('#lamp').click();
  await page.locator('#view').click();
  console.log(`PASS lamp switch visibly lights scene, mean grayscale +${delta.toFixed(2)} / 255 at fixed camera`);

  await move(page, 'a', 'x', -1, -1.78);
  await move(page, 'w', 'z', -1, -1.48);
  await move(page, 's', 'z', 1, 0.98);
  await move(page, 'd', 'x', 1, 0.82);
  await page.locator('#reset').click();
  console.log(`PASS single-bed layout: west aisle ${single.westClearance} m, foot aisle ${single.footClearance} m; walked bedside and across`);
  await move(page, 'a', 'x', -1, -1.78);
  await move(page, 'w', 'z', -1, -0.65);
  await move(page, 'd', 'x', 1, -1.20);
  await page.locator('#double').click();
  assert.equal((await state(page)).placement, 'blocked');
  assert.equal((await state(page)).bed, 'single');
  console.log('PASS expanding bed footprint refuses to overlap the standing player');
  await page.locator('#reset').click();
  await page.locator('#double').click();
  const double = await state(page);
  assert.equal(double.bed, 'double');
  verifyContact(double);
  assert.ok(Number(single.westClearance) - Number(double.westClearance) > 0.24);
  assert.ok(Number(double.westClearance) > 0.9 && Number(double.footClearance) > 1.4);
  assert.ok(Number(double.lampClearance) > 0 && Number(double.lampClearance) < 2 * playerRadius);
  await page.locator('#shift').click();
  assert.equal((await state(page)).placement, 'blocked');
  assert.equal((await state(page)).bedX, double.bedX);
  await page.locator('#double').click();
  await snapshot(page, 'double-bed.jpg');
  await page.locator('#view').click();
  await snapshot(page, 'double-layout.jpg');
  await page.locator('#view').click();
  await move(page, 'a', 'x', -1, -1.78);
  await move(page, 'w', 'z', -1, -1.48);
  assert.ok(Number((await state(page)).x) > room.west + playerRadius - 0.0002);
  await page.keyboard.down('d');
  await page.waitForTimeout(650);
  await page.keyboard.up('d');
  assert.ok(Number((await state(page)).x) < -1.33, 'Player crossed double-bed collider');
  await move(page, 's', 'z', 1, 1.03);
  await move(page, 'd', 'x', 1, 1.05);
  const end = await state(page);
  assert.ok(Number(end.x) >= 1.05 && Number(end.z) >= 0.74);
  await page.locator('#reset').click();
  const pinch = (Number(double.bedEast) + Number(double.lampWest)) / 2;
  await move(page, 'd', 'x', 1, pinch - 0.035);
  await page.keyboard.down('w');
  await page.waitForFunction(() => Number(document.querySelector('#stage').dataset.z) < 0.98);
  await page.waitForTimeout(650);
  await page.keyboard.up('w');
  assert.ok(Number((await state(page)).z) > 0.51, 'Player entered the pinch between the lamp and bed');
  await page.locator('#reset').click();
  await move(page, 'd', 'x', 1, 1.40);
  await move(page, 'w', 'z', -1, 0.18);
  await page.keyboard.press('e');
  assert.equal((await state(page)).lamp, 'false');
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  console.log(`PASS double-bed layout: west aisle ${double.westClearance} m, foot aisle ${double.footClearance} m, lamp gap ${double.lampClearance} m; real walking and collision, blocked furniture overlap, near-lamp E`);
  await page.close();

  const mobile = await browser.newPage({ ...devices['Pixel 5'], offline: true });
  await mobile.goto(url);
  await mobile.locator(stageSelector).waitFor({ timeout: 45000 });
  await mobile.locator('#double').tap();
  await mobile.locator('#lamp').tap();
  assert.equal((await state(mobile)).bed, 'double');
  assert.equal((await state(mobile)).lamp, 'false');
  assert.ok(await mobile.getByRole('button', { name: '前进' }).isVisible());
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth), await mobile.evaluate(() => innerWidth));
  console.log('PASS mobile emulation responds to touch for furniture and lights without horizontal overflow');
} finally {
  await browser.close();
}
