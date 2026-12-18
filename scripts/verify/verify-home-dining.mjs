import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { doorway, storageKey } from '../../world/rooms/buildable-home/home-state.mjs';

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = requireWorld('playwright');
const { Matrix4, Vector3 } = requireWorld('three');
const output = resolve(process.argv[2] ?? 'D:/AIO-Buildable-Home-20261129');
const url = pathToFileURL(join(output, 'index.html')).href;
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-swiftshader'] });

try {
  const page = await browser.newPage({ offline: true, viewport: { width: 1350, height: 875 }, reducedMotion: 'reduce' });
  const errors = [];
  const external = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) external.push(request.url()); });
  const stage = page.locator('#stage');
  const mode = page.locator('#mode');
  const confirm = page.locator('#confirm');
  const cancel = page.locator('#cancel');
  const info = page.locator('#preview-info');
  const state = () => stage.evaluate((node) => ({ ...node.dataset }));
  const save = () => page.evaluate((key) => localStorage.getItem(key), storageKey);
  const coins = async () => Number(await page.locator('#coins').textContent());
  const frame = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const ready = () => page.locator('#stage[data-ready=true][data-resident=model]').waitFor({ timeout: 90000 });
  const shot = async (name) => { await frame(); await page.screenshot({ path: join(output, name) }); };

  async function choose(id) {
    await page.locator('#open-shop').click();
    await page.locator(`[data-item="${id}"]`).click();
    await page.locator('#shop-select').click();
  }

  async function aim(x, z) {
    await frame();
    const canvas = await page.locator('canvas').boundingBox();
    const matrix = new Matrix4().fromArray((await state()).viewProjection.split(',').map(Number));
    const screen = new Vector3(x, 0, z).applyMatrix4(matrix);
    await page.mouse.click(canvas.x + (screen.x + 1) * canvas.width / 2, canvas.y + (1 - screen.y) * canvas.height / 2);
  }

  async function walk(key, axis, sign, destination) {
    await page.keyboard.down(key);
    try {
      await page.waitForFunction(([name, direction, stop]) =>
        (Number(document.querySelector('#stage').dataset[name]) - stop) * direction >= 0, [axis, sign, destination], { timeout: 20000 });
    } finally {
      await page.keyboard.up(key);
    }
  }

  await page.goto(url);
  await ready().catch((error) => { throw new Error(errors.join('\n') || error.message, { cause: error }); });
  const resident = await state();
  assert.equal(resident.placedCount, '0');
  await mode.click();
  await page.locator('#stage[data-view=orbit]').waitFor();
  assert.ok(await page.locator('#resident-policy').isHidden(), 'standard build uses the default policy directly');
  await choose('chairs');
  assert.match(await info.textContent(), /先摆一张餐桌/);
  await cancel.click();
  await choose('single');
  assert.equal((await state()).resident, 'marker');
  await aim(0.25, .70);
  assert.ok(await confirm.isDisabled());
  assert.match(await info.textContent(), /挡住门口/);
  const [door] = JSON.parse((await state()).placementConflicts);
  assert.equal(door.kind, 'doorway');
  assert.ok(door.box.west > doorway.west && door.box.east <= doorway.east
    && door.box.north >= doorway.north && door.box.south <= doorway.south, 'mark only the intersection with the doorway');
  await shot('11-door-conflict.png');
  await cancel.click();
  assert.equal((await state()).residentId, resident.residentId);
  assert.equal((await state()).resident, 'model');
  assert.equal((await state()).placementConflicts, '[]');
  const [rx, , rz] = resident.residentPosition.split(',').map(Number);
  await choose('table');
  await aim(rx + .69, rz);
  assert.ok(await confirm.isDisabled(), await info.textContent());
  assert.match(await info.textContent(), /有住客/);
  const [person] = JSON.parse((await state()).placementConflicts);
  assert.equal(person.kind, 'resident');
  assert.ok(person.box.west > rx && person.box.east <= rx + .29 && person.box.south <= rz + .29);
  assert.equal(await save(), null);
  assert.equal(await coins(), 1000);
  await shot('12-resident-conflict.png');
  await cancel.click();
  await choose('table');
  await aim(0, 0.20);
  assert.equal((await state()).preview, 'valid', await info.textContent());
  await confirm.click();
  assert.equal((await state()).resident, 'model');
  for (const id of ['chairs', 'tableware']) {
    await choose(id);
    assert.equal((await state()).preview, 'valid', await info.textContent());
    await confirm.click();
  }
  assert.equal((await state()).diningCounts, '1,2,4');
  assert.equal(await coins(), 645);
  const placed = await save();
  const laid = await state();
  assert.ok(laid.diningGround.split(',').map(Number).every((y) => Math.abs(y) < .002));
  for (const slot of JSON.parse(laid.diningSupport)) {
    for (const [, y] of Object.values(slot)) assert.ok(y > .72 && y < .82, `tableware rests at tabletop height, received ${y}`);
  }
  await shot('13-furnished-dining.png');

  await choose('table');
  await aim(.15, .35);
  assert.equal((await state()).preview, 'valid', await info.textContent());
  await confirm.click();
  assert.ok(JSON.parse((await state()).diningSeats)[0].x > JSON.parse(laid.diningSeats)[0].x);
  assert.equal((await state()).diningCounts, '1,2,4');
  await page.locator('#undo').click();
  assert.equal(await save(), placed);
  await page.keyboard.press('Control+z');
  assert.equal(await coins(), 690);
  assert.equal((await state()).diningCounts, '1,2,0');
  await choose('tableware');
  await confirm.click();
  assert.equal(await save(), placed);
  assert.equal((await state()).residentId, resident.residentId);
  console.log('PASS default resident policy, partial doorway and resident highlights, no charge on invalid placement, live table with two chairs and four tableware models, undo moves and refunds a purchase');

  await mode.click();
  await page.locator('#stage[data-view=walk]').waitFor();
  const seat = page.locator('#dining-seat');
  await walk('a', 'x', -1, -1.55);
  await walk('w', 'z', -1, .30);
  const cup = page.locator('#dining-cup');
  await cup.click();
  await frame();
  const atTable = await state();
  assert.equal(atTable.diningHeld, 'cup');
  await mode.click();
  await page.locator('#stage[data-view=orbit]').waitFor();
  assert.equal((await state()).diningHeldId, atTable.diningHeldId);
  assert.equal((await state()).diningHeldVisible, 'false');
  await choose('lamp');
  await aim(1.45, -1.20);
  assert.equal((await state()).preview, 'valid', await info.textContent());
  await confirm.click();
  assert.equal(await coins(), 495);
  await mode.click();
  await page.locator('#stage[data-view=walk]').waitFor();
  const resumed = await state();
  assert.equal(resumed.diningHeldId, atTable.diningHeldId);
  assert.equal(resumed.diningHeldVisible, 'true');
  assert.equal(resumed.cameraPosition, atTable.cameraPosition);
  assert.equal(resumed.cameraHeading, atTable.cameraHeading);
  await shot('16-resume-held-cup.png');
  await cup.click();
  assert.equal((await state()).diningHeld, '');

  await seat.click();
  assert.equal((await state()).diningSeated, 'true');
  await shot('14-dining-seat.png');
  await frame();
  const seated = await state();
  await mode.click();
  await page.locator('#stage[data-view=orbit]').waitFor();
  await choose('table');
  await aim(.20, .35);
  assert.ok(await confirm.isDisabled());
  assert.match(await info.textContent(), /餐椅正在使用/);
  await cancel.click();
  await choose('lamp');
  await aim(1.45, -1.35);
  assert.equal((await state()).preview, 'valid', await info.textContent());
  await confirm.click();
  await page.locator('#undo').click();
  assert.equal(await coins(), 495);
  await mode.click();
  await page.locator('#stage[data-view=walk]').waitFor();
  assert.equal((await state()).diningSeated, 'true');
  assert.equal((await state()).cameraPosition, seated.cameraPosition);
  assert.equal((await state()).cameraHeading, seated.cameraHeading);
  const placedWithLamp = await save();
  console.log('PASS same held cup and standing pose after furnishing; seated pose restored, occupied dining set protected, lamp can still be moved and undone');
  for (const item of ['cup', 'plate']) {
    const button = page.locator(`#dining-${item}`);
    await button.click();
    assert.equal((await state()).diningHeld, item);
    if (item === 'plate') await shot('15-holding-plate.png');
    await button.click();
    assert.equal((await state()).diningHeld, '');
  }
  await seat.click();
  assert.equal((await state()).diningSeated, 'false');
  await page.locator('#reset').click();
  await walk('d', 'x', 1, 1.55);
  await walk('w', 'z', -1, .34);
  await seat.click();
  assert.equal((await state()).diningSeated, 'true');
  assert.ok(Number((await state()).x) > .9);
  await seat.click();

  await page.reload();
  await ready();
  assert.equal(await save(), placedWithLamp);
  assert.equal((await state()).diningCounts, '1,2,4');
  assert.equal(await coins(), 495);
  await mode.click();
  await page.locator('#stage[data-view=orbit]').waitFor();
  await choose('console');
  await aim(-1.25, 1.60);
  assert.equal((await state()).preview, 'valid', await info.textContent());
  await confirm.click();
  assert.equal(await coins(), 425);
  const consolePose = (await state()).consolePose;
  assert.equal(JSON.parse(consolePose).id, 'console');
  await page.reload();
  await ready();
  assert.equal((await state()).consolePose, consolePose);
  assert.equal(await coins(), 425);
  assert.equal((await state()).diningCounts, '1,2,4');
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('PASS walked to both chairs, sat and stood, picked up and returned a cup and a plate, bought a cabinet and refreshed the saved arrangement, fully offline');
} finally {
  await browser.close();
}
