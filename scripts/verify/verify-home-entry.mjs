import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { newHome, proposeExpansion, storageKey } from '../../world/rooms/buildable-home/home-state.mjs';
import { homeStructure, homeWalkable } from '../../world/rooms/buildable-home/home-spaces.mjs';
import { foyer, lift, liftMouth } from '../../world/rooms/buildable-home/entry-layout.mjs';
import { spawn } from '../../world/rooms/home-showroom/layout.mjs';

const legacy = newHome();
legacy.rooms = ['living', 'kitchen', 'bedroom'];
legacy.owned = ['table', 'chairs', 'tableware'];
legacy.dining = { chairs: true, tableware: true, table: { id: 'table', x: 0, z: -.10, turn: 0 } };
legacy.water.cups[0] = 1;
legacy.dinner.prep = 'cooked';
legacy.bedroom.light = true;
delete legacy.entry;
const built = proposeExpansion({ ...newHome(), rooms: legacy.rooms }, {}, spawn).next;
assert.equal(built.rooms.at(-1), foyer.id);
const closed = homeStructure(built.rooms, false, false, false, false);
const open = homeStructure(built.rooms, false, false, true, true);
assert.equal(homeWalkable(0, 1.99, closed, built.rooms), false);
assert.equal(homeWalkable(0, 1.99, open, built.rooms), true);
assert.equal(homeWalkable(.75, 1.99, open, built.rooms), false);
assert.equal(homeWalkable(-3.5, (liftMouth.north + liftMouth.south) / 2, closed, built.rooms), false);
assert.equal(homeWalkable(-3.5, (liftMouth.north + liftMouth.south) / 2, open, built.rooms), true);
assert.equal(homeWalkable(1.4, 3.40, open, built.rooms), false);
assert.equal(homeWalkable(0, 7.35, open, built.rooms), false);
console.log('PASS actual entrance and elevator collisions, closed doors and exterior boundaries');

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
    ...(recording ? { recordVideo: { dir: join(output, 'entry-recording'), size: { width: 760, height: 500 } } } : {}) });
  const errors = [];
  const external = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => { if (entry.type() === 'error' || /context lost/i.test(entry.text())) errors.push(entry.text()); });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) external.push(request.url()); });
  await page.addInitScript(({ key, data }) => {
    if (location.protocol === 'file:' && !localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(data));
  }, { key: storageKey, data: legacy });
  const button = (id) => page.locator(`#${id}`);
  const state = () => button('stage').evaluate((node) => ({ ...node.dataset }));
  const saved = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), storageKey);
  const frame = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const ready = () => page.locator('#stage[data-ready=true][data-resident=model]').waitFor({ timeout: 90000 });
  const view = (value) => page.locator(`#stage[data-view=${value}]`).waitFor();
  const coins = () => button('coins').textContent();
  async function click(id) {
    try { await button(id).click({ timeout: 14000 }); await frame(); }
    catch (error) {
      const { x, z, room, diningHeldId } = await state();
      throw new Error(`Unavailable ${id} at ${x},${z} in ${room} holding ${diningHeldId}`, { cause: error });
    }
  }
  async function walk(axis, target) {
    const from = Number((await state())[axis]);
    if (Math.abs(target - from) < .04) return;
    const sign = Math.sign(target - from);
    const key = axis === 'x' ? sign > 0 ? 'd' : 'a' : sign > 0 ? 's' : 'w';
    await page.keyboard.down(key);
    try {
      await page.waitForFunction(([coord, direction, end]) =>
        (Number(document.querySelector('#stage').dataset[coord]) - end) * direction >= 0,
      [axis, sign, target], { timeout: 45000 });
    } catch (error) {
      const { x, z, room } = await state();
      throw new Error(`Walk ${key} to ${axis}=${target} stopped at ${x},${z} in ${room}`, { cause: error });
    } finally {
      await page.keyboard.up(key);
    }
  }
  async function drag(dx, dy) {
    await page.mouse.move(525, 340);
    await page.mouse.down();
    await page.mouse.move(525 + dx, 340 + dy);
    await page.mouse.up();
    await frame();
  }
  async function turnAround(direction, down) {
    for (let i = 0; i < 2; i++) await drag(314 * direction, down / 2);
  }
  async function againstDoor() {
    await page.keyboard.down('s');
    try { await page.waitForTimeout(570); } finally { await page.keyboard.up('s'); }
  }
  async function shot(name) {
    const png = await page.screenshot({ path: join(output, name) });
    const central = await sharp(png).extract({ left: 144, top: 110, width: 764, height: 420 }).toBuffer();
    assert.ok((await sharp(central).stats()).channels.some((channel) => channel.stdev > 10), `Blank scene for ${name}`);
  }

  await page.goto(pathToFileURL(join(output, 'index.html')).href);
  await ready();
  assert.equal(await coins(), '25');
  await drag(-16, 0);
  await click('dining-cup');
  const original = await saved();
  const held = (await state()).diningHeldId;
  assert.equal(held, '0:cup');
  await click('mode');
  await view('orbit');
  await click('expand-home');
  assert.equal((await state()).foyer, 'preview');
  assert.equal(await button('confirm').textContent(), '接通');
  await click('cancel');
  assert.deepEqual(await saved(), original);
  await click('expand-home');
  await click('confirm');
  assert.equal((await state()).foyer, 'built');
  assert.equal(await coins(), '25');
  await click('undo');
  assert.deepEqual(await saved(), original);
  await click('expand-home');
  await click('confirm');
  await shot('32-entry-and-gallery.png');
  await click('mode');
  await view('walk');
  assert.equal((await state()).diningHeldId, held);
  await againstDoor();
  assert.equal((await state()).room, 'starter');
  assert.ok(Number((await state()).z) < foyer.north);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await click('entry-door');
  await page.waitForFunction(() => Math.abs(Number(document.querySelector('#stage').dataset.entryDoorAngle)) > 1.55);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await walk('z', 2.43);
  assert.equal((await state()).room, 'foyer');
  assert.ok(await button('entry-door').isDisabled());
  await walk('x', .27);
  await page.keyboard.press('e');
  await frame();
  assert.equal((await state()).entryLightOn, 'true');
  await walk('z', 3.13);
  await click('entry-drop');
  assert.equal((await saved()).dinner.items[held].at, 'tray');
  assert.equal((await state()).waterLevels, '1,0');
  await drag(314, 62);
  await shot('33-entry-tray.png');
  const traySave = await saved();
  await page.reload();
  await ready();
  assert.deepEqual(await saved(), traySave);
  await drag(-16, 0);
  await walk('z', 3.14);
  await walk('x', .27);
  await click('entry-pick');
  assert.equal((await state()).diningHeldId, held);
  console.log('PASS preview/cancel/undo without charge, closed door and swing safety, lighting, filled cup on tray and retrieved after refresh');

  await walk('z', 5.62);
  assert.equal((await state()).room, 'gallery');
  await walk('x', -3.49);
  await walk('z', 6.28);
  await againstDoor();
  assert.equal((await state()).room, 'elevator-hall');
  assert.ok(Number((await state()).z) < lift.north);
  await click('entry-lift');
  assert.equal((await state()).liftSlide, '1.000');
  await walk('z', 5.66);
  await turnAround(1, 32);
  await shot('34-entry-elevator.png');
  await turnAround(-1, -32);
  await walk('z', 7.40);
  assert.equal((await state()).room, 'lift');
  await click('entry-lift');
  assert.equal((await state()).liftSlide, '0.000');
  await click('entry-lift');
  await walk('z', 5.67);
  await walk('x', 3.76);
  assert.equal((await state()).room, 'lounge');
  await turnAround(1, 116);
  await shot('35-entry-lounge.png');
  await turnAround(-1, -116);
  await click('public-sit');
  const seat = await state();
  assert.equal(seat.publicSeated, 'true');
  await click('mode');
  await view('orbit');
  await click('mode');
  await view('walk');
  assert.equal((await state()).cameraPosition, seat.cameraPosition);
  assert.equal((await state()).diningHeldId, held);
  await click('public-stand');
  assert.equal((await state()).publicSeated, 'false');
  console.log('PASS elevator call and car entry/exit, independent public seating, held cup and seat preserved through build mode');

  await walk('x', .04);
  await walk('z', 3.08);
  assert.equal((await state()).room, 'foyer');
  await walk('z', 1.48);
  assert.equal((await state()).room, 'starter');
  assert.equal((await state()).diningHeldId, held);
  await click('entry-door');
  await click('dining-cup');
  const home = await saved();
  assert.deepEqual(home.entry, { door: false, light: true, lift: true });
  assert.equal(home.dinner.items[held].at, 'table');
  assert.deepEqual(home.water.cups, [1, 0]);
  assert.equal(await coins(), '25');
  assert.deepEqual(home.dining, legacy.dining);
  assert.deepEqual(home.bedroom, legacy.bedroom);
  assert.equal(home.dinner.prep, legacy.dinner.prep);
  await page.reload();
  await ready();
  assert.deepEqual(await saved(), home);
  assert.equal((await state()).room, 'starter');
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
  console.log('PASS actual return route, private layout, kitchen preparation, bedroom lighting, balance, and persisted door/light/tableware state');
  if (recording) {
    const video = page.video();
    await page.close();
    console.log(`Replay: ${await video.path()}`);
  }
} finally {
  await browser.close();
}
