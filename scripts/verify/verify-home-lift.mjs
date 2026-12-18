import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLiftJourney, doorAtFloor, floors, groundWalkable } from '../../world/rooms/buildable-home/lift-floors.mjs';
import { newHome, storageKey } from '../../world/rooms/buildable-home/home-state.mjs';

const unit = createLiftJourney();
let entry = { door: false, light: false, lift: true };
const commit = (next) => { entry = next; return ''; };
assert.ok(unit.start(entry, 'ground', true, commit));
assert.equal(unit.start(entry, 'ground', true, commit), false);
assert.equal(entry.lift, false);
unit.advance(entry, .25, false, true, commit);
assert.equal(unit.carHeight(entry), 0);
unit.advance(entry, .21, true, true, commit);
assert.equal(unit.carHeight(entry), floors.ground.y / 2);
unit.advance(entry, .21, true, true, commit);
assert.equal(unit.floor, 'ground');
assert.ok(doorAtFloor(entry, 'ground'));
assert.equal(doorAtFloor(entry, 'home'), false);
assert.equal(groundWalkable(-3.5, 6.81, false), false);
assert.equal(groundWalkable(-3.5, 6.81, true), true);
assert.equal(groundWalkable(.1, 7, true), false);
assert.ok(unit.start(entry, 'home', false, commit));
assert.equal(unit.aboard, false);
unit.advance(entry, .5, true, true, commit);
assert.equal(unit.floor, 'ground');
assert.ok(doorAtFloor(entry, 'home'));
console.log('PASS door interlock, vertical travel, floor-specific collision, and empty call');

const legacy = newHome();
legacy.rooms = ['living', 'kitchen', 'bedroom', 'foyer'];
legacy.owned = ['table', 'chairs', 'tableware'];
legacy.dining = { chairs: true, tableware: true, table: { id: 'table', x: 0, z: -.10, turn: 0 } };
legacy.water.cups[0] = 1;
legacy.dinner.prep = 'cooked';
legacy.bedroom.light = true;
legacy.entry = { door: true, light: true, lift: false };
const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = requireWorld('playwright');
const sharp = requireWorld('sharp');
const output = resolve(process.argv[2] ?? 'D:/AIO-Buildable-Home-20261129');
const browser = await chromium.launch({
  channel: 'chrome', args: process.argv.includes('--hardware') ? ['--use-angle=d3d11']
    : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const recording = process.argv.includes('--record');
  const page = await browser.newPage({ offline: true, viewport: { width: 1050, height: 690 }, reducedMotion: 'reduce',
    ...(recording ? { recordVideo: { dir: join(output, 'lift-recording'), size: { width: 760, height: 500 } } } : {}) });
  const errors = [];
  const external = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => { if (entry.type() === 'error' || /context lost/i.test(entry.text())) errors.push(entry.text()); });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) external.push(request.url()); });
  await page.addInitScript(({ key, data }) => {
    if (location.protocol === 'file:' && !localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(data));
  }, { key: storageKey, data: legacy });
  const button = (id) => page.locator(`#${id}`);
  const stage = button('stage');
  const state = () => stage.evaluate((node) => ({ ...node.dataset }));
  const saved = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), storageKey);
  const frame = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const ready = () => page.locator('#stage[data-ready=true][data-resident=model]').waitFor({ timeout: 90000 });
  const waitDoors = () => page.locator('#stage[data-lift-slide="1.000"]').waitFor();
  const waitFloor = (floor) => page.locator(`#stage[data-floor=${floor}][data-lift-moving=false]`).waitFor();
  const view = (value) => page.locator(`#stage[data-view=${value}]`).waitFor();

  async function click(id) {
    try { await button(id).click({ timeout: 12000 }); await frame(); }
    catch (error) { throw new Error(`Could not use ${id}: ${JSON.stringify(await state())}`, { cause: error }); }
  }
  async function walk(axis, target) {
    const from = Number((await state())[axis]);
    if (Math.abs(target - from) < .042) return;
    const sign = Math.sign(target - from);
    const key = axis === 'x' ? sign > 0 ? 'd' : 'a' : sign > 0 ? 's' : 'w';
    await page.keyboard.down(key);
    try {
      await page.waitForFunction(([coord, direction, end]) =>
        (Number(document.querySelector('#stage').dataset[coord]) - end) * direction >= 0,
      [axis, sign, target], { timeout: 45000 });
    } catch (error) {
      const { x, z, room, floor } = await state();
      throw new Error(`Walk ${key} to ${axis}=${target} stopped at ${x},${z} in ${room} on ${floor}`, { cause: error });
    } finally {
      await page.keyboard.up(key);
    }
  }
  async function faceNorth() {
    await page.mouse.move(525, 330);
    await page.mouse.down();
    await page.mouse.move(509, 330);
    await page.mouse.up();
    await frame();
  }
  async function reachUpperHall() {
    await walk('z', 5.67);
    await walk('x', -3.48);
    await walk('z', 6.24);
    assert.equal((await state()).room, 'elevator-hall');
  }
  async function shot(name) {
    const png = await page.screenshot({ path: join(output, name) });
    const central = await sharp(png).extract({ left: 125, top: 135, width: 800, height: 390 }).toBuffer();
    assert.ok((await sharp(central).stats()).channels.some((channel) => channel.stdev > 10), `Blank render in ${name}`);
  }

  await page.goto(pathToFileURL(join(output, 'index.html')).href);
  await ready();
  await click('dining-cup');
  const held = (await state()).diningHeldId;
  assert.equal(held, '0:cup');
  await faceNorth();
  await reachUpperHall();
  await click('entry-lift');
  await waitDoors();
  await walk('z', 7.41);
  assert.equal((await state()).room, 'lift');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const start = await state();
  await click('lift-to-ground');
  const moving = page.locator('#stage[data-lift-moving=true]');
  await moving.waitFor();
  assert.ok(await button('mode').isDisabled());
  await page.keyboard.down('w');
  try {
    await page.waitForFunction(() => {
      const el = document.querySelector('#stage');
      const y = Number(el.dataset.liftY);
      return y < -.45 && y > -2.75 && el.dataset.liftSlide === '0.000';
    });
    const between = await state();
    assert.equal(between.z, start.z);
    assert.ok(Math.abs(Number(between.cameraPosition.split(',')[1]) - Number(between.liftY) - 1.58) < .003);
  } finally {
    await page.keyboard.up('w');
  }
  await waitFloor('ground');
  await waitDoors();
  assert.equal((await state()).liftY, '-3.350');
  assert.equal((await state()).diningHeldId, held);
  await walk('z', 5.35);
  await walk('x', -.64);
  assert.equal((await state()).room, 'ground-lobby');
  assert.ok(await button('reset').isDisabled());
  await shot('36-lift-ground-lobby.png');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const lobbyPose = (await state()).cameraPosition;
  await click('mode');
  await view('orbit');
  await click('mode');
  await view('walk');
  assert.equal((await state()).cameraPosition, lobbyPose);
  console.log('PASS real vertical movement after close, walk out onto the ground-floor lobby, stay on the same floor through building');

  await walk('x', -3.49);
  await walk('z', 7.43);
  await click('lift-to-home');
  await waitFloor('home');
  await waitDoors();
  await walk('z', 5.68);
  await walk('x', .04);
  await walk('z', 1.42);
  assert.equal((await state()).diningHeldId, held);
  assert.equal((await state()).room, 'starter');
  await shot('37-lift-back-home.png');
  await click('dining-cup');
  let result = await saved();
  assert.equal(result.dinner.items[held].at, 'table');
  assert.equal(result.dinner.prep, 'cooked');
  assert.equal(result.entry.liftFloor, 'home');
  assert.deepEqual(result.water, legacy.water);
  assert.deepEqual(result.dining, legacy.dining);
  assert.deepEqual(result.bedroom, legacy.bedroom);
  console.log('PASS ride back, walk home and return the same full cup without losing preparation or room state');

  await reachUpperHall();
  await walk('z', 7.39);
  await click('lift-to-ground');
  await waitFloor('ground');
  await waitDoors();
  result = await saved();
  await page.reload();
  await ready();
  assert.deepEqual(await saved(), result);
  assert.equal((await state()).floor, 'home');
  assert.equal((await state()).liftY, '-3.350');
  await faceNorth();
  await reachUpperHall();
  assert.equal((await state()).liftSlide, '0.000');
  await click('entry-lift');
  await moving.waitFor();
  assert.ok(await button('mode').isDisabled());
  await waitDoors();
  assert.equal((await state()).floor, 'home');
  assert.equal((await state()).liftY, '0.000');
  assert.equal((await saved()).entry.liftFloor, 'home');
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('PASS refresh at a different floor restores the private home safely, then recalls the empty car from the lobby');
  if (recording) {
    const video = page.video();
    await page.close();
    console.log(`Replay: ${await video.path()}`);
  }
} finally {
  await browser.close();
}
