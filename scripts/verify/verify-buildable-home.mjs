import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { storageKey } from '../../world/rooms/buildable-home/home-state.mjs';

const output = resolve(process.argv[2] ?? 'D:/AIO-Buildable-Home-20261129');
const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium, devices } = requireWorld('playwright');
const THREE = requireWorld('three');
const sharp = requireWorld('sharp');
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-swiftshader'] });
const url = pathToFileURL(join(output, 'index.html')).href;
const ready = '#stage[data-ready=true]';
const state = (page) => page.locator(ready).evaluate((node) => ({ ...node.dataset }));
const frame = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
async function choose(page, id) {
  await page.locator('#open-shop').click();
  await page.locator(`[data-item="${id}"]`).click();
  await page.locator('#shop-select').click();
}
const save = (page) => page.evaluate((key) => localStorage.getItem(key), storageKey);
const purse = async (page) => Number(await page.locator('#coins').textContent());
const position = (view) => new THREE.Vector3().fromArray(view.cameraPosition.split(',').map(Number));
const heights = (view) => JSON.parse(view.wallHeights);

async function screenPoint(page, x, z, y = 0) {
  await frame(page);
  const box = await page.locator('canvas').boundingBox();
  const matrix = new THREE.Matrix4().fromArray((await state(page)).viewProjection.split(',').map(Number));
  const screen = new THREE.Vector3(x, y, z).applyMatrix4(matrix);
  assert.ok(Math.abs(screen.x) < 1 && Math.abs(screen.y) < 1, `Target outside canvas: ${x}, ${y}, ${z}`);
  return [box.x + (screen.x + 1) * box.width / 2, box.y + (1 - screen.y) * box.height / 2];
}

async function placeAt(page, x, z, y = 0) {
  await page.mouse.click(...await screenPoint(page, x, z, y));
}

async function dragOrbit(page) {
  await page.mouse.move(315, 430);
  await page.mouse.down();
  await page.mouse.move(645, 430, { steps: 7 });
  await page.mouse.up();
  await frame(page);
}

async function touchGesture(page, client, start, end) {
  const send = (type, touchPoints) => client.send('Input.dispatchTouchEvent', { type, touchPoints });
  await send('touchStart', start);
  for (let step = 1; step <= 7; step++) {
    await send('touchMove', start.map((point, i) => ({
      id: i, y: point.y, x: point.x + (end[i] - point.x) * step / 7,
    })));
    await page.waitForTimeout(35);
  }
  // Let the gesture settle before lifting so Chrome does not treat the next tap as a fling stop.
  await page.waitForTimeout(180);
  await send('touchEnd', []);
  await frame(page);
}

async function buyAt(page, id, x, z, y = 0) {
  await choose(page, id);
  await placeAt(page, x, z, y);
  assert.equal((await state(page)).preview, 'valid', await page.locator('#preview-info').textContent());
  await page.locator('#confirm').click();
}

async function walk(page, key, axis, sign, destination) {
  await page.keyboard.down(key);
  try {
    await page.waitForFunction(([a, s, d]) => (Number(document.querySelector('#stage').dataset[a]) - d) * s >= 0,
      [axis, sign, destination], { timeout: 12000 });
  } finally {
    await page.keyboard.up(key);
  }
}

async function shot(page, name) {
  await frame(page);
  return page.screenshot({ path: join(output, name), quality: 90 });
}

try {
  const page = await browser.newPage({ offline: true, viewport: { width: 1350, height: 875 } });
  const errors = [];
  const network = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) network.push(request.url()); });
  await page.goto(url);
  await page.locator(ready).waitFor({ timeout: 45000 }).catch((error) => { throw new Error(errors.join('\n') || error.message); });
  assert.equal((await state(page)).placedCount, '0');
  assert.equal(await purse(page), 1000);
  assert.equal(await save(page), null);
  assert.ok(await page.locator('#shop').isHidden());
  await shot(page, '01-empty.jpg');
  const eye = position(await state(page));
  await page.locator('#mode').click();
  await page.locator('#stage[data-view=lifting]').waitFor();
  assert.ok(position(await state(page)).distanceTo(eye) < 3.5, 'build camera must start near the player');
  await page.locator('#stage[data-view=orbit]').waitFor();
  assert.ok(await page.locator('#shop').isHidden());
  assert.ok(await page.locator('#preview-info').isHidden());
  const canvasBox = await page.locator('canvas').boundingBox();
  assert.equal(canvasBox.width, 1350, 'room must fill the viewport width');
  const initial = await state(page);
  assert.ok(position(initial).y > eye.y + 2 && position(initial).x > 1 && position(initial).z > 1);
  const initialWalls = heights(initial);
  assert.ok(initialWalls.east < 0.25 && initialWalls.south < 0.25 && initialWalls.north > 2.5 && initialWalls.west > 2.5);
  const wide = await shot(page, '08-empty-build.jpg');
  const borderPixel = await sharp(wide).extract({ left: 6, top: 420, width: 1, height: 1 }).raw().toBuffer();
  assert.ok(borderPixel.every((channel) => channel >= 253), 'build canvas must render a white background');
  await page.locator('#open-shop').click();
  const shop = page.getByRole('dialog', { name: '家具' });
  const shopBox = await shop.boundingBox();
  assert.ok(Math.abs(shopBox.x + shopBox.width / 2 - canvasBox.width / 2) < 2);
  assert.ok(Math.abs(shopBox.y + shopBox.height / 2 - canvasBox.height / 2) < 2);
  assert.match(await shop.evaluate((node) => getComputedStyle(node, '::backdrop').backdropFilter), /blur\(/);
  assert.equal(await shop.locator('button[data-item] img').count(), 17);
  await page.waitForFunction(() => Array.from(document.querySelectorAll('#shop img')).every((img) => img.complete && img.naturalWidth > 0));
  assert.equal(await shop.locator('#item-label').textContent(), '橡木单床');
  await shop.getByRole('button', { name: '下一款' }).click();
  assert.equal(await shop.locator('#item-label').textContent(), '软包双人床');
  assert.equal(await shop.locator('#item-status').textContent(), '420 币');
  await shot(page, '09-furniture-picker.jpg');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await shop.locator('#item-label').textContent(), '橡木单床');
  await page.keyboard.press('Escape');
  assert.ok(await shop.isHidden());
  assert.equal(await page.evaluate(() => document.activeElement.id), 'open-shop');
  await page.locator('#open-shop').click();
  await page.mouse.click(10, 160);
  assert.ok(await shop.isHidden());
  assert.equal(await purse(page), 1000);
  assert.equal(await save(page), null);
  console.log('PASS full-width white canvas, centered blurred picker, seventeen offline thumbnails, arrow navigation, close and focus restoration');
  await choose(page, 'pillow');
  assert.ok(await page.locator('#confirm').isDisabled());
  assert.match(await page.locator('#preview-info').textContent(), /先摆一张床/);
  await choose(page, 'single');
  await placeAt(page, 0, 0.70);
  assert.match(await page.locator('#preview-info').textContent(), /挡住门口/);
  assert.ok(await page.locator('#confirm').isDisabled());
  assert.equal(await purse(page), 1000);
  await shot(page, '02-blocked-door.jpg');
  await page.locator('#cancel').click();
  assert.equal(await save(page), null);
  await choose(page, 'single');
  await dragOrbit(page);
  assert.ok(await page.locator('#confirm').isDisabled(), 'dragging must not confirm a floor position');
  const turned = await state(page);
  assert.ok(position(turned).x < -1);
  const turnedWalls = heights(turned);
  assert.ok(turnedWalls.east > 2.5 && turnedWalls.west < 0.25);
  await page.mouse.wheel(0, -280);
  await page.waitForFunction((raw) => document.querySelector('#stage').dataset.cameraPosition !== raw, turned.cameraPosition);
  const target = new THREE.Vector3(0, 0.90, 0);
  assert.ok(position(await state(page)).distanceTo(target) < position(turned).distanceTo(target));
  await page.locator('#view-reset').click();
  await frame(page);
  assert.ok(position(await state(page)).distanceTo(position(initial)) < 0.001);
  console.log('PASS lift from eye level, diagonal orbit, moving wall cutaway, wheel zoom, reset, and no placement on drag');
  console.log('PASS empty start, attachment requires bed, blocked single-bed doorway and cancellation preserve balance and save');

  await buyAt(page, 'single', -0.25, -0.65);
  assert.equal(await purse(page), 740);
  const singlePlaced = await state(page);
  assert.deepEqual(JSON.parse(singlePlaced.bedPose), { id: 'single', x: -0.25, z: -0.65, turn: 0 });
  assert.ok(Math.abs(Number(singlePlaced.bedGround)) < 0.002);
  await buyAt(page, 'pillow', -0.25, -0.65, 0.48);
  await choose(page, 'blanket');
  await page.getByRole('button', { name: '右侧', exact: true }).click();
  await page.locator('#confirm').click();
  await buyAt(page, 'lamp', 1.45, -1.10);
  assert.equal(await purse(page), 440);
  const complete = await state(page);
  assert.ok(Math.abs(Number(complete.lampGround)) < 0.002);
  assert.equal(complete.placedCount, '4');
  assert.equal(complete.beddingParents, 'single,single');
  assert.equal(complete.blanketSlot, 'right');
  await buyAt(page, 'single', -0.35, -0.65);
  for (const key of ['pillowWorld', 'blanketWorld']) {
    const before = complete[key].split(',').map(Number);
    const after = (await state(page))[key].split(',').map(Number);
    assert.ok(Math.abs(after[0] - before[0] + 0.10) < 0.001);
    assert.ok(Math.abs(after[1] - before[1]) < 0.001 && Math.abs(after[2] - before[2]) < 0.001);
  }
  await buyAt(page, 'single', -0.25, -0.65);
  assert.equal(await purse(page), 440);
  const lamp = JSON.parse(complete.lampPose);
  await choose(page, 'lamp');
  await page.locator('#rotate').click();
  assert.equal((await state(page)).preview, 'valid');
  await page.locator('#confirm').click();
  assert.equal(JSON.parse((await state(page)).lampPose).turn, (lamp.turn + 1) % 4);
  assert.equal(await purse(page), 440);
  await shot(page, '03-built-single.jpg');
  console.log('PASS bought and placed all four pieces; selected bedding slot and followed bed movement; rotated lamp without a new charge');

  await choose(page, 'lamp');
  await placeAt(page, -0.25, -0.65);
  assert.match(await page.locator('#preview-info').textContent(), /重叠/);
  await page.locator('#cancel').click();
  const previousLamp = (await state(page)).lampPose;
  const beforeBlockedSwap = await save(page);
  await choose(page, 'double');
  await dragOrbit(page);
  assert.ok(position(await state(page)).x < -1);
  await placeAt(page, 0, 0.70);
  assert.match(await page.locator('#preview-info').textContent(), /挡住门口/);
  assert.ok(await page.locator('#confirm').isDisabled());
  assert.equal(await purse(page), 440);
  assert.equal(await save(page), beforeBlockedSwap);
  await placeAt(page, -0.25, -0.65);
  assert.equal((await state(page)).preview, 'valid');
  await page.locator('#confirm').click();
  const doublePlaced = await state(page);
  assert.deepEqual(JSON.parse(doublePlaced.bedPose), { id: 'double', x: -0.25, z: -0.65, turn: 0 });
  assert.ok(Math.abs(Number(doublePlaced.bedGround)) < 0.002);
  assert.equal((await state(page)).beddingParents, 'double,double');
  assert.equal(await purse(page), 20);
  await choose(page, 'single');
  await page.locator('#confirm').click();
  await choose(page, 'double');
  await page.locator('#confirm').click();
  assert.equal(await purse(page), 20);
  assert.equal((await state(page)).lampPose, previousLamp);
  await shot(page, '04-built-double.jpg');
  await page.locator('#mode').click();
  await page.locator('#stage[data-view=walk]').waitFor();
  const back = await state(page);
  assert.deepEqual(position(back).toArray(), eye.toArray());
  assert.ok(Object.values(heights(back)).every((height) => height > 2.5));
  await walk(page, 'a', 'x', -1, -1.78);
  await walk(page, 'w', 'z', -1, -1.42);
  await page.keyboard.down('d');
  await page.waitForTimeout(620);
  await page.keyboard.up('d');
  assert.ok(Number((await state(page)).x) < -1.31, 'player crossed the new bed');
  await walk(page, 's', 'z', 1, 1.08);
  await walk(page, 'd', 'x', 1, 1.30);
  await walk(page, 'w', 'z', -1, 0.01);
  assert.ok(await page.locator('#switch').isVisible());
  const lit = await shot(page, '05-light-on.jpg');
  await page.keyboard.press('e');
  assert.equal((await state(page)).light, 'false');
  const dark = await shot(page, '06-light-off.jpg');
  const region = { left: 250, top: 225, width: 850, height: 430 };
  const [on, off] = await Promise.all([lit, dark].map((image) => sharp(image).extract(region).greyscale().raw().toBuffer()));
  const delta = on.reduce((sum, pixel, i) => sum + pixel - off[i], 0) / on.length;
  assert.ok(delta > 2, `Mean luminance change: ${delta.toFixed(2)}`);
  await page.keyboard.press('e');
  assert.equal((await state(page)).light, 'true');
  const beforeRefresh = await save(page);
  await page.reload();
  await page.locator(ready).waitFor({ timeout: 45000 });
  assert.equal(await save(page), beforeRefresh);
  assert.equal(await purse(page), 20);
  const afterRefresh = await state(page);
  assert.equal(afterRefresh.placedCount, '4');
  assert.equal(afterRefresh.bed, 'double');
  assert.equal(afterRefresh.beddingParents, 'double,double');
  assert.equal(afterRefresh.blanketSlot, 'right');
  assert.equal(afterRefresh.lampPose, previousLamp);
  assert.equal(afterRefresh.light, 'true');
  assert.equal(afterRefresh.bedPose, doublePlaced.bedPose);
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  console.log('PASS actual model bottoms are at floor level, and both beds are rejected at the doorway');
  console.log(`PASS overlap rejected; bed swap and precise placement after orbit; walked via bed side and foot; E illumination delta ${delta.toFixed(2)}/255; reload restores pose, bedding, light, balance`);
  await page.close();

  const mobile = await browser.newPage({ ...devices['Pixel 5'], offline: true, reducedMotion: 'reduce' });
  await mobile.goto(url);
  await mobile.locator(ready).waitFor({ timeout: 45000 });
  assert.ok(await mobile.getByRole('button', { name: '前进' }).isVisible());
  await mobile.locator('#mode').tap();
  await mobile.locator('#stage[data-view=orbit]').waitFor();
  await frame(mobile);
  const mobileStart = await state(mobile);
  const touch = await mobile.context().newCDPSession(mobile);
  await touchGesture(mobile, touch, [{ id: 0, x: 130, y: 240 }], [240]);
  assert.ok(position(await state(mobile)).distanceTo(position(mobileStart)) > 1, 'touch drag must orbit');
  await mobile.locator('#view-reset').tap();
  await frame(mobile);
  const mobileReset = await state(mobile);
  assert.ok(position(mobileReset).distanceTo(position(mobileStart)) < 0.001,
    `Touch reset: expected ${mobileStart.cameraPosition}, got ${mobileReset.cameraPosition}`);
  await touchGesture(mobile, touch, [{ id: 0, x: 160, y: 240 }, { id: 1, x: 220, y: 240 }], [120, 260]);
  assert.ok(position(await state(mobile)).distanceTo(target) < position(mobileReset).distanceTo(target), 'pinch must zoom in');
  await mobile.locator('#view-reset').tap();
  await frame(mobile);
  await mobile.locator('#open-shop').tap();
  assert.ok(await mobile.locator('#shop').isVisible());
  await mobile.locator('[data-item="lamp"]').tap();
  assert.equal(await mobile.locator('#item-label').textContent(), '弧形落地灯');
  assert.equal(await mobile.locator('[data-item="lamp"]').getAttribute('aria-pressed'), 'true');
  await shot(mobile, '10-mobile-picker.jpg');
  await mobile.locator('#shop-select').tap();
  assert.ok(await mobile.locator('#shop').isHidden());
  await mobile.touchscreen.tap(...await screenPoint(mobile, 1.45, -1.10));
  assert.equal((await state(mobile)).preview, 'valid');
  await mobile.locator('#confirm').tap();
  assert.equal(await purse(mobile), 850);
  assert.ok(await mobile.locator('#shop').isHidden());
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth), await mobile.evaluate(() => innerWidth));
  await shot(mobile, '07-mobile.jpg');
  console.log('PASS touch orbit, pinch, reset, placement and shop in Chrome mobile emulation; no horizontal overflow; reduced motion supported');
} finally {
  await browser.close();
}
