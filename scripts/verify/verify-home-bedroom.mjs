import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bedroomDoor, bedroomOpening, bedroomRoom, canReachAcrossRooms, homeStructure, homeWalkable } from '../../world/rooms/buildable-home/home-spaces.mjs';
import { coins, furnishingCredit, newHome, proposeExpansion, restore, storageKey } from '../../world/rooms/buildable-home/home-state.mjs';
import { spawn } from '../../world/rooms/home-showroom/layout.mjs';

const old = newHome();
old.rooms = ['living', 'kitchen'];
old.owned = ['single', 'pillow', 'blanket'];
old.bed = { id: 'single', x: -.25, z: -.65, turn: 0 };
old.pillow = old.blanket = true;
old.slots = { pillow: 'left', blanket: 'right' };
delete old.bedroom;
delete old.dinner.eaten;
delete old.dinner.completed;
delete old.furnishingClaimed;
assert.equal(coins(old), 150);
const room = { ...newHome(), rooms: old.rooms };
const built = proposeExpansion(room, {}, spawn).next;
const doorZ = (bedroomOpening.north + bedroomOpening.south) / 2;
assert.equal(homeWalkable(bedroomDoor.x, doorZ, homeStructure(built.rooms, false, false), built.rooms), false);
assert.equal(homeWalkable(bedroomDoor.x, doorZ, homeStructure(built.rooms, false, true), built.rooms), true);
assert.equal(homeWalkable(bedroomDoor.x, 0, homeStructure(built.rooms, false, true), built.rooms), false);
const beforeDoor = { x: bedroomDoor.x - .4, z: doorZ };
const afterDoor = { x: bedroomDoor.x + .4, z: doorZ };
assert.equal(canReachAcrossRooms(beforeDoor, afterDoor, built.rooms, false), false);
assert.equal(canReachAcrossRooms(beforeDoor, afterDoor, built.rooms, true), true);
assert.equal(homeWalkable(bedroomRoom.east - .25, -2.60, [], built.rooms), false);
const cleanLegacy = { ...newHome(), rooms: old.rooms };
delete cleanLegacy.bedroom;
delete cleanLegacy.furnishingClaimed;
const migrated = restore(JSON.stringify(cleanLegacy), {});
assert.deepEqual(migrated.bedroom, { door: false, light: false, wardrobe: false });
assert.equal(migrated.furnishingClaimed, false);
console.log('PASS legacy bedroom defaults, bedroom entrance collision, room borders and reach through actual opening');

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = requireWorld('playwright');
const { Matrix4, Vector3 } = requireWorld('three');
const sharp = requireWorld('sharp');
const output = resolve(process.argv[2] ?? 'D:/AIO-Buildable-Home-20261129');
const browser = await chromium.launch({
  channel: 'chrome', args: process.argv.includes('--hardware') ? ['--use-angle=d3d11']
    : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const viewport = { width: 1150, height: 750 };
  const recording = process.argv.includes('--record');
  const page = await browser.newPage({ offline: true, viewport, reducedMotion: 'reduce',
    ...(recording ? { recordVideo: { dir: join(output, 'bedroom-recording'), size: { width: 768, height: 500 } } } : {}) });
  const errors = [];
  const external = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => { if (entry.type() === 'error' || /context lost/i.test(entry.text())) errors.push(entry.text()); });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) external.push(request.url()); });
  await page.addInitScript(({ key, seed }) => {
    if (location.protocol === 'file:' && !localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(seed));
  }, { key: storageKey, seed: old });
  const button = (id) => page.locator(`#${id}`);
  const stage = button('stage');
  const state = () => stage.evaluate((node) => ({ ...node.dataset }));
  const save = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), storageKey);
  const ready = () => page.locator('#stage[data-ready=true][data-resident=model]').waitFor({ timeout: 90000 });
  const view = (name) => page.locator(`#stage[data-view=${name}]`).waitFor();
  const purse = async () => Number(await button('coins').textContent());
  const frame = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const click = async (id) => {
    try {
      await button(id).click({ timeout: 12000 });
      await frame();
    } catch (error) {
      const { x, z, room, bed, bedFootprint, bedRest } = await state();
      throw new Error(`Unavailable ${id} at ${x},${z} in ${room}, bed ${bed} ${bedFootprint}, rest ${bedRest}`, { cause: error });
    }
  };

  async function walk(axis, target) {
    const from = Number((await state())[axis]);
    if (Math.abs(from - target) < .043) return;
    const sign = Math.sign(target - from);
    const key = axis === 'x' ? sign > 0 ? 'd' : 'a' : sign > 0 ? 's' : 'w';
    await page.keyboard.down(key);
    try {
      await page.waitForFunction(([coord, direction, end]) =>
        (Number(document.querySelector('#stage').dataset[coord]) - end) * direction >= 0,
      [axis, sign, target], { timeout: 50000 });
    } catch (error) {
      const { x, z } = await state();
      throw new Error(`Walking ${key} to ${axis}=${target} stopped at (${x}, ${z})`, { cause: error });
    } finally {
      await page.keyboard.up(key);
    }
  }
  async function drag(dx, dy) {
    await page.mouse.move(575, 335);
    await page.mouse.down();
    await page.mouse.move(575 + dx, 335 + dy);
    await page.mouse.up();
    await frame();
  }
  async function shop(id) {
    await click('open-shop');
    await page.locator(`[data-item="${id}"]`).click();
    await click('shop-select');
  }
  async function aim(x, z) {
    const canvas = await page.locator('canvas').boundingBox();
    const matrix = new Matrix4().fromArray((await state()).viewProjection.split(',').map(Number));
    const point = new Vector3(x, 0, z).applyMatrix4(matrix);
    assert.ok(Math.abs(point.x) < 1 && Math.abs(point.y) < 1, `Target off-camera: ${x},${z}`);
    await page.mouse.click(canvas.x + (point.x + 1) * canvas.width / 2, canvas.y + (1 - point.y) * canvas.height / 2);
    await frame();
  }
  async function shot(name) {
    const png = await page.screenshot({ path: join(output, name) });
    const central = await sharp(png).extract({ left: 166, top: 140, width: 820, height: 455 }).toBuffer();
    assert.ok((await sharp(central).stats()).channels.some((channel) => channel.stdev > 10), `Blank scene for ${name}`);
    return png;
  }
  async function inFrontOfDoor() {
    await walk('z', .94);
    await walk('x', 6.61);
    assert.equal((await state()).room, 'living');
  }
  async function goToBedSide() {
    await walk('x', 7.90);
    await walk('z', -.79);
    const footprint = JSON.parse((await state()).bedFootprint);
    await walk('x', footprint.west - .39);
    assert.equal((await state()).room, 'bedroom');
    assert.ok(await button('bedroom-sit').isVisible());
  }

  await page.goto(pathToFileURL(join(output, 'index.html')).href);
  await ready().catch((error) => { throw new Error(errors.join('\n') || error.message); });
  assert.equal(await purse(), 150);
  assert.equal((await state()).beddingParents, 'single,single');
  await drag(-16, 0);
  const originalBed = JSON.parse((await state()).bedFootprint);
  await walk('x', originalBed.west - .39);
  await walk('z', -.66);
  await click('furnishing-grant');
  assert.equal(await purse(), 150 + furnishingCredit);
  assert.ok(await button('furnishing-grant').isHidden());
  const withCredit = await save();
  await click('mode');
  await view('orbit');
  await click('expand-home');
  assert.equal((await state()).bedroom, 'preview');
  assert.match(await button('preview-info').textContent(), /独立卧室/);
  await click('cancel');
  assert.deepEqual(await save(), withCredit);
  await click('expand-home');
  await click('confirm');
  assert.equal((await state()).bedroom, 'built');
  assert.equal(await purse(), 150 + furnishingCredit - bedroomRoom.price);
  await click('undo');
  assert.deepEqual(await save(), withCredit);
  await click('expand-home');
  await click('confirm');
  await shop('console');
  await aim(7.88, .95);
  assert.ok(await button('confirm').isDisabled());
  assert.ok(JSON.parse((await state()).placementConflicts).some(({ kind }) => kind === 'bedroomDoor'));
  await click('cancel');
  await shop('single');
  await aim(9.49, -.65);
  assert.equal((await state()).preview, 'valid', await button('preview-info').textContent());
  await click('confirm');
  assert.equal((await state()).beddingParents, 'single,single');
  assert.ok(Math.abs(Number((await state()).bedGround)) < .002);
  assert.equal(await purse(), 150 + furnishingCredit - bedroomRoom.price);
  await shot('27-bedroom-single.png');
  console.log('PASS legacy funded bedroom preview, cancel, exact purchase and refund, rejected door-sweep placement, bed and linens moved without repurchase');

  await click('mode');
  await view('walk');
  await inFrontOfDoor();
  await page.keyboard.down('d');
  try { await page.waitForTimeout(720); } finally { await page.keyboard.up('d'); }
  assert.ok(Number((await state()).x) < bedroomOpening.west - .20, 'closed door preserves wall collision');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await click('bedroom-door');
  await page.waitForFunction(() => Math.abs(Number(document.querySelector('#stage').dataset.bedroomDoorAngle)) > 1.55);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await walk('x', 7.58);
  assert.equal((await state()).room, 'bedroom');
  assert.ok(await button('bedroom-door').isDisabled());
  await walk('x', 8.58);
  await click('bedroom-door');
  assert.equal((await state()).bedroomDoorOpen, 'false');
  await goToBedSide();
  const standing = (await state()).cameraPosition;
  await click('bedroom-sit');
  assert.equal((await state()).bedRest, 'sit');
  const sittingHeight = Number((await state()).cameraPosition.split(',')[1]);
  assert.ok(sittingHeight > .87 && sittingHeight < 1.58);
  await click('bedroom-lie');
  assert.ok(Number((await state()).cameraPosition.split(',')[1]) < sittingHeight - .25);
  const lying = (await state()).cameraPosition;
  await click('mode');
  await view('orbit');
  await shop('double');
  await aim(9.49, -.65);
  assert.ok(await button('confirm').isDisabled());
  assert.match(await button('preview-info').textContent(), /床位正在使用/);
  await click('cancel');
  await click('mode');
  await view('walk');
  assert.equal((await state()).bedRest, 'lie');
  assert.equal((await state()).cameraPosition, lying);
  await click('bedroom-stand');
  assert.equal((await state()).cameraPosition, standing);
  await walk('x', 7.96);
  await frame();
  const dark = await page.screenshot();
  await page.keyboard.press('e');
  await frame();
  assert.equal((await state()).bedroomLightOn, 'true');
  const lit = await shot('28-bedroom-bedside-light.png');
  const lightSample = { left: 225, top: 175, width: 645, height: 345 };
  const [off, on] = await Promise.all([dark, lit].map((png) => sharp(png).extract(lightSample).removeAlpha().raw().toBuffer()));
  const delta = on.reduce((sum, pixel, i) => sum + Math.abs(pixel - off[i]), 0) / on.length;
  assert.ok(delta > 3, `Sconce changed the view by only ${delta.toFixed(2)}`);
  await walk('z', 1.12);
  await walk('x', 9.85);
  const panelClosed = Number((await state()).wardrobeZ);
  await click('bedroom-wardrobe');
  assert.ok(Math.abs(panelClosed - Number((await state()).wardrobeZ)) > .5);
  await walk('x', 8.65);
  await click('bedroom-door');
  await walk('x', 6.62);
  assert.equal((await state()).room, 'living');
  await click('bedroom-door');
  assert.equal((await state()).bedroomDoorOpen, 'false');
  await click('reset');
  console.log('PASS real door leaf and blocked sweep, inside and outside operation in both directions, mattress-based sit and lie, occupied bed lock, exact return on stand, lighting pixels and wardrobe panel');

  await click('mode');
  await view('orbit');
  await shop('double');
  await aim(9.49, -.65);
  assert.equal((await state()).preview, 'valid', await button('preview-info').textContent());
  await click('confirm');
  assert.equal((await state()).beddingParents, 'double,double');
  assert.ok(Math.abs(Number((await state()).bedGround)) < .002);
  assert.equal(await purse(), 150 + furnishingCredit - bedroomRoom.price - 420);
  await shot('29-bedroom-double.png');
  await click('mode');
  await view('walk');
  await drag(-16, 0);
  await inFrontOfDoor();
  await click('bedroom-door');
  await walk('x', 8.82);
  await walk('z', 1.19);
  await walk('x', 9.46);
  await drag(0, 40);
  await shot('30-bedroom-night-view.png');
  await drag(0, -40);
  await goToBedSide();
  await click('bedroom-sit');
  assert.equal((await state()).bedRestSide, 'left');
  await click('bedroom-stand');
  const saved = await save();
  assert.deepEqual(saved.bedroom, { door: true, light: true, wardrobe: true });
  await page.reload();
  await ready().catch((error) => { throw new Error(errors.join('\n') || error.message); });
  assert.deepEqual(await save(), saved);
  assert.equal((await state()).beddingParents, 'double,double');
  assert.deepEqual(JSON.parse(await button('stage').getAttribute('data-bed-pose')), { id: 'double', x: 9.5, z: -.65, turn: 0 });
  assert.equal(await purse(), 110);
  await drag(-16, 0);
  await inFrontOfDoor();
  await goToBedSide();
  assert.equal((await state()).room, 'bedroom');
  await page.setViewportSize({ width: 412, height: 820 });
  await click('mode');
  await view('orbit');
  await click('view-reset');
  const centered = (await state()).viewProjection;
  await page.mouse.move(209, 397);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(147, 377);
  await page.mouse.up({ button: 'right' });
  await frame();
  assert.notEqual((await state()).viewProjection, centered);
  await click('view-reset');
  const mobileProjection = new Matrix4().fromArray((await state()).viewProjection.split(',').map(Number));
  for (const target of [
    [-2.05, .02, 1.66], [bedroomRoom.east - .14, .02, bedroomRoom.north + .14],
    [bedroomRoom.east - .14, .02, bedroomRoom.south - .14],
  ]) {
    const point = new Vector3(...target).applyMatrix4(mobileProjection);
    assert.ok(Math.abs(point.x) < .98 && Math.abs(point.y) < .98, `Portrait framing lost ${target}`);
  }
  await page.screenshot({ path: join(output, '31-bedroom-portrait.png') });
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('PASS double bed contact and usable aisle, preserved original linens and claimed balance, re-entered after refresh, and fit the complete home on a portrait viewport');
  if (recording) {
    const video = page.video();
    await page.close();
    console.log(`Replay: ${await video.path()}`);
  }
} finally {
  await browser.close();
}
