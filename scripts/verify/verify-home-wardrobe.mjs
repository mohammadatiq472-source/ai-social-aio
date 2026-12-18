import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dinnerCommands } from '../../world/rooms/buildable-home/dinner-state.mjs';
import { createEntryControls } from '../../world/rooms/buildable-home/entry-controls.mjs';
import { entryTray } from '../../world/rooms/buildable-home/entry-layout.mjs';
import { wardrobeBox } from '../../world/rooms/buildable-home/home-spaces.mjs';
import { coins, newHome, restore, storageKey } from '../../world/rooms/buildable-home/home-state.mjs';
import { linenLocation, linenShelves, shelfThickness, validWardrobe, wardrobeCommands } from '../../world/rooms/buildable-home/wardrobe-state.mjs';

const legacy = newHome();
legacy.rooms = ['living', 'kitchen', 'bedroom'];
legacy.bedroom = { door: true, light: true, wardrobe: false };
assert.equal(linenLocation(restore(JSON.stringify(legacy), {})), 'middle');
assert.deepEqual(wardrobeCommands(legacy, true), {});
const opened = { ...legacy, bedroom: { ...legacy.bedroom, wardrobe: true } };
assert.deepEqual(wardrobeCommands(opened, false), {});
assert.deepEqual(wardrobeCommands({ ...opened, rooms: [] }, true), {});
const held = wardrobeCommands(opened, true)['wardrobe-take'].next;
assert.equal(linenLocation(held), 'hand');
assert.equal(linenLocation(wardrobeCommands(held, true)['wardrobe-lower'].next), 'lower');
assert.equal(validWardrobe({ ...held, bedroom: { ...held.bedroom, linenAt: ['middle'] } }), false);
const occupied = structuredClone(opened);
occupied.dinner.items['0:cup'].at = 'hand';
assert.equal(wardrobeCommands(occupied, true)['wardrobe-take'].disabled, true);
assert.equal(validWardrobe({ ...occupied, bedroom: held.bedroom }), false);
const carryingFood = { ...opened, dinner: { ...opened.dinner, prep: 'raw' } };
assert.equal(wardrobeCommands(carryingFood, true)['wardrobe-take'].disabled, true);
const trayHome = structuredClone(held);
trayHome.rooms.push('foyer');
trayHome.dinner.items['0:cup'].at = 'tray';
assert.equal(createEntryControls({ x: entryTray.x - .35, z: entryTray.z }).actions(trayHome, () => {})['entry-pick'], undefined);
const context = { table: true, kitchen: true, near: () => true, fridgeReady: true, doorClear: true, end: 0, seat: null };
const diningFixture = { ...opened, dining: { chairs: true, tableware: true }, dinner: { ...opened.dinner, fridge: true } };
assert.ok(dinnerCommands(diningFixture, context)['dining-cup']);
assert.ok(dinnerCommands(diningFixture, context)['meal-take']);
assert.equal(dinnerCommands(diningFixture, { ...context, handBusy: true })['dining-cup'], undefined);
assert.equal(dinnerCommands(diningFixture, { ...context, handBusy: true })['meal-take'], undefined);
console.log('PASS legacy default, panel interlock, shelf commands, invalid save and exclusive carrying across wardrobe, kitchen and tray');

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = requireWorld('playwright');
const { PerspectiveCamera, Vector3 } = requireWorld('three');
const sharp = requireWorld('sharp');
const output = resolve(process.argv[2] ?? 'D:/AIO-Buildable-Home-20261129');
const recording = process.argv.includes('--record');
const browser = await chromium.launch({ channel: 'chrome', args: process.argv.includes('--hardware')
  ? ['--use-angle=d3d11'] : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });

try {
  const savedHome = { ...legacy, owned: ['chairs', 'table', 'tableware'],
    dining: { table: { id: 'table', x: 4.45, z: -.35, turn: 0 }, chairs: true, tableware: true } };
  const viewport = { width: 1180, height: 790 };
  const page = await browser.newPage({ offline: true, viewport,
    ...(recording ? { recordVideo: { dir: output, size: { width: 780, height: 520 } } } : {}) });
  const errors = [];
  const remote = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => {
    if (entry.type() === 'error' || /context lost/i.test(entry.text())) errors.push(entry.text());
  });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) remote.push(request.url()); });
  await page.addInitScript(({ key, seed }) => {
    if (location.protocol === 'file:' && !localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(seed));
  }, { key: storageKey, seed: savedHome });
  const button = (id) => page.locator(`#${id}`);
  const stage = button('stage');
  const state = () => stage.evaluate((node) => ({ ...node.dataset }));
  const save = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), storageKey);
  const frames = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const ready = () => page.locator('#stage[data-ready=true][data-resident=model]').waitFor({ timeout: 90000 });
  const view = (name) => page.locator(`#stage[data-view=${name}]`).waitFor({ timeout: 12000 });
  const at = (where) => page.locator(`#stage[data-wardrobe-linen=${where}]`).waitFor({ timeout: 10000 });

  async function click(id) {
    try { await button(id).click({ timeout: 9000 }); await frames(); }
    catch (error) {
      const { x, z, room, wardrobeZ, wardrobeLinen, diningHeldId } = await state();
      throw new Error(`Unavailable ${id} at ${x},${z} in ${room}: wardrobe=${wardrobeZ}/${wardrobeLinen}, dishes=${diningHeldId}`, { cause: error });
    }
  }
  async function walk(axis, target) {
    const origin = Number((await state())[axis]);
    if (Math.abs(origin - target) < .035) return;
    const sign = Math.sign(target - origin);
    const key = axis === 'x' ? sign > 0 ? 'd' : 'a' : sign > 0 ? 's' : 'w';
    await page.keyboard.down(key);
    try {
      await page.waitForFunction(([coord, direction, end]) =>
        (Number(document.querySelector('#stage').dataset[coord]) - end) * direction >= 0,
      [axis, sign, target], { timeout: 35000 });
    } catch (error) {
      const { x, z, room } = await state();
      throw new Error(`Walk to ${axis}=${target} stopped at ${x},${z} in ${room}`, { cause: error });
    } finally {
      await page.keyboard.up(key);
    }
  }
  async function drag(dx, dy) {
    await page.mouse.move(420, 322);
    await page.mouse.down();
    await page.mouse.move(420 + dx, 322 + dy);
    await page.mouse.up();
    await frames();
  }
  async function enterLiving() {
    await drag(-16, 0);
    await walk('x', 1.65);
    await walk('z', .98);
    await walk('x', 4.65);
    assert.equal((await state()).room, 'living');
  }
  async function reachWardrobe() {
    await walk('z', .95);
    await walk('x', 9.67);
    await walk('z', 1.13);
    assert.equal((await state()).room, 'bedroom');
  }
  async function returnToDining() {
    await walk('z', .96);
    await walk('x', 4.65);
    assert.equal((await state()).room, 'living');
  }
  async function shelfSnapshot(name) {
    await frames();
    return page.screenshot({ path: join(output, name) });
  }
  function shelfCrop(shot, pose, slot) {
    const cam = new PerspectiveCamera(61, viewport.width / viewport.height, .04, 22);
    cam.position.fromArray(pose.cameraPosition.split(',').map(Number));
    cam.quaternion.fromArray(pose.cameraHeading.split(',').map(Number));
    cam.updateMatrixWorld();
    const point = new Vector3((wardrobeBox.west + wardrobeBox.east) / 2 + .055,
      linenShelves[slot].centerY + .06, (wardrobeBox.north + 3 * wardrobeBox.south) / 4).project(cam);
    const x = Math.round((point.x + 1) * viewport.width / 2);
    const y = Math.round((1 - point.y) * viewport.height / 2);
    return sharp(shot).extract({ left: x - 20, top: y - 10, width: 40, height: 20 }).removeAlpha().raw().toBuffer();
  }
  async function changedPixels(a, b, pose, slot) {
    const [from, to] = await Promise.all([shelfCrop(a, pose, slot), shelfCrop(b, pose, slot)]);
    let changed = 0;
    for (let i = 0; i < from.length; i += 3) {
      if (Math.max(...[0, 1, 2].map((channel) => Math.abs(from[i + channel] - to[i + channel]))) >= 20) changed++;
    }
    return changed;
  }

  await page.goto(pathToFileURL(join(output, 'index.html')).href);
  await ready().catch((error) => { throw new Error(errors.join('\n') || error.message); });
  await enterLiving();
  await click('dining-cup');
  assert.match((await state()).diningHeldId, /:cup$/);
  await reachWardrobe();
  assert.ok(await button('wardrobe-take').isHidden());
  await click('bedroom-wardrobe');
  await button('wardrobe-take').waitFor();
  assert.ok(await button('wardrobe-take').isDisabled());
  assert.equal((await save()).bedroom.linenAt, undefined);
  await returnToDining();
  await click('dining-cup');
  await reachWardrobe();
  await drag(314, 76);
  const viewAtWardrobe = await state();
  const middle = await shelfSnapshot('wardrobe-middle-shelf.png');
  assert.equal(Number(viewAtWardrobe.wardrobeLinenBottom), linenShelves.middle.centerY + shelfThickness / 2);
  await click('wardrobe-take');
  await at('hand');
  assert.equal((await state()).wardrobeLinenHeldVisible, 'true');
  await click('mode');
  await view('orbit');
  assert.equal((await state()).wardrobeLinenHeldVisible, 'false');
  assert.equal((await save()).bedroom.linenAt, 'hand');
  await click('mode');
  await view('walk');
  assert.equal((await state()).wardrobeLinenHeldVisible, 'true');
  assert.equal((await state()).cameraPosition, viewAtWardrobe.cameraPosition);
  assert.equal((await state()).cameraHeading, viewAtWardrobe.cameraHeading);
  await click('wardrobe-lower');
  await at('lower');
  assert.equal((await state()).wardrobeLinenHeldVisible, 'false');
  assert.equal(Number((await state()).wardrobeLinenBottom), linenShelves.lower.centerY + shelfThickness / 2);
  const lower = await shelfSnapshot('wardrobe-lower-shelf.png');
  const cleared = await changedPixels(middle, lower, viewAtWardrobe, 'middle');
  const stored = await changedPixels(middle, lower, viewAtWardrobe, 'lower');
  assert.ok(cleared > 35 && stored > 35, `Shelf pixels did not show the transfer: ${cleared}, ${stored}`);
  await click('bedroom-wardrobe');
  assert.ok(await button('wardrobe-take').isHidden());
  await click('bedroom-wardrobe');
  await click('wardrobe-take');
  await at('hand');
  await drag(-314, -76);
  await returnToDining();
  assert.ok(await button('dining-cup').isHidden());
  assert.ok(await button('dining-plate').isHidden());
  await page.reload();
  await ready();
  assert.equal((await state()).wardrobeLinenHeldVisible, 'true');
  assert.equal((await save()).bedroom.linenAt, 'hand');
  await enterLiving();
  await reachWardrobe();
  await click('wardrobe-middle');
  await at('middle');
  await click('bedroom-wardrobe');
  const closed = await save();
  assert.equal(Number(await button('coins').textContent()), coins(savedHome));
  await page.reload();
  await ready();
  assert.equal((await state()).wardrobeLinen, 'middle');
  assert.deepEqual(await save(), closed);
  assert.deepEqual(remote, []);
  assert.deepEqual(errors, []);
  console.log(`PASS real two-shelf transfer (${cleared}/${stored} changed pixels), interlocked cup and plates, carried state and view across build, reload in hand and stored, zero browser errors or remote requests`);
  if (recording) {
    const video = page.video();
    await page.close();
    await video.saveAs(join(output, 'wardrobe-playthrough.webm'));
    await video.delete();
  }
} finally {
  await browser.close();
}
