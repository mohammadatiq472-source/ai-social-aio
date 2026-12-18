import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { coins as balance, newHome, proposeExpansion, restore, storageKey } from '../../world/rooms/buildable-home/home-state.mjs';
import { homeWalkable, junction, junctionApproach, partition } from '../../world/rooms/buildable-home/home-spaces.mjs';
import { spawn } from '../../world/rooms/home-showroom/layout.mjs';

const { rooms, ...legacy } = newHome();
assert.deepEqual(restore(JSON.stringify(legacy), {}).rooms, rooms);
const extended = proposeExpansion(newHome(), {}, spawn).next;
assert.equal(balance(extended), 720);
const withKitchen = proposeExpansion(extended, {}, spawn).next;
assert.deepEqual(withKitchen.rooms, ['living', 'kitchen']);
const withBedroom = proposeExpansion(withKitchen, {}, spawn).next;
assert.deepEqual(withBedroom.rooms, ['living', 'kitchen', 'bedroom']);
const withFoyer = proposeExpansion(withBedroom, {}, spawn).next;
assert.deepEqual(withFoyer.rooms, ['living', 'kitchen', 'bedroom', 'foyer']);
assert.match(proposeExpansion(withFoyer, {}, spawn).reason, /已经/);
assert.match(proposeExpansion({ ...newHome(), owned: ['double', 'desk', 'table'] }, {}, spawn).reason, /余额/);
assert.throws(() => restore(JSON.stringify({ ...extended, rooms: ['living', 'living'] }), {}));
const seam = (junction.west + junction.east) / 2;
assert.ok(homeWalkable(seam, .9, partition, extended.rooms));
assert.equal(homeWalkable(seam, 0, partition, extended.rooms), false);
assert.equal(homeWalkable(3, .9, [], []), false);
console.log('PASS legacy save, single expansion charge, duplicate and invalid budget guards, closed and open seam collision');

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = requireWorld('playwright');
const { Matrix4, Vector3 } = requireWorld('three');
const sharp = requireWorld('sharp');
const output = resolve(process.argv[2] ?? 'D:/AIO-Buildable-Home-20261129');
const url = pathToFileURL(join(output, 'index.html')).href;
const browser = await chromium.launch({
  channel: 'chrome',
  args: process.argv.includes('--hardware') ? ['--use-angle=d3d11']
    : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
try {
  const page = await browser.newPage({ offline: true, viewport: { width: 1350, height: 875 }, reducedMotion: 'reduce' });
  const errors = [];
  const network = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error' || /context lost/i.test(msg.text())) errors.push(msg.text());
  });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) network.push(request.url()); });
  const stage = page.locator('#stage');
  const mode = page.locator('#mode');
  const confirm = page.locator('#confirm');
  const cancel = page.locator('#cancel');
  const undo = page.locator('#undo');
  const expand = page.locator('#expand-home');
  const cup = page.locator('#dining-cup');
  const info = page.locator('#preview-info');
  const state = () => stage.evaluate((node) => ({ ...node.dataset }));
  const save = () => page.evaluate((key) => localStorage.getItem(key), storageKey);
  const coins = async () => Number(await page.locator('#coins').textContent());
  const frame = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const ready = () => page.locator('#stage[data-ready=true][data-resident=model]').waitFor({ timeout: 90000 });
  const view = (name) => page.locator(`#stage[data-view=${name}]`).waitFor();
  const shot = async (name) => {
    await frame();
    const png = await page.screenshot({ path: join(output, name) });
    const pixels = await sharp(png).extract({ left: 225, top: 190, width: 940, height: 530 }).toBuffer();
    const view = await sharp(pixels).stats();
    assert.ok(view.channels.some((channel) => channel.stdev > 10), `Canvas lost its rendered scene in ${name}. ${errors.join(' | ')}`);
  };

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
    assert.ok(Math.abs(screen.x) < 1 && Math.abs(screen.y) < 1);
    await page.mouse.click(canvas.x + (screen.x + 1) * canvas.width / 2, canvas.y + (1 - screen.y) * canvas.height / 2);
  }

  async function place(id, x, z) {
    await choose(id);
    if (x !== undefined) await aim(x, z);
    assert.equal((await state()).preview, 'valid', await info.textContent());
    await confirm.click();
  }

  async function walk(key, axis, sign, stop) {
    await page.keyboard.down(key);
    try {
      await page.waitForFunction(([name, direction, target]) =>
        (Number(document.querySelector('#stage').dataset[name]) - target) * direction >= 0, [axis, sign, stop], { timeout: 55000 });
    } catch (error) {
      const { x, z } = await state();
      throw new Error(`Walking ${key} towards ${axis}=${stop} stopped at (${x}, ${z})`, { cause: error });
    } finally {
      await page.keyboard.up(key);
    }
  }

  async function faceNorth() {
    await page.mouse.move(650, 420);
    await page.mouse.down();
    await page.mouse.move(634, 420);
    await page.mouse.up();
  }
  async function enterAnnex() {
    await walk('d', 'x', 1, 1.68);
    await walk('w', 'z', -1, 1.05);
    await walk('d', 'x', 1, 3.34);
    assert.equal((await state()).room, 'living');
  }

  await page.goto(url);
  await ready().catch((error) => { throw new Error(errors.join('\n') || error.message); });
  assert.equal((await state()).expansion, '');
  await mode.click();
  await view('orbit');
  await expand.click();
  assert.equal((await state()).expansion, 'preview');
  assert.equal(await coins(), 1000);
  await shot('17-expansion-preview.png');
  await cancel.click();
  assert.equal(await save(), null);
  assert.equal((await state()).expansion, '');

  await place('table', 0, .20);
  await place('chairs');
  await place('tableware');
  await place('console', -1.25, 1.60);
  const oldTable = (await state()).diningPose;
  assert.equal(await coins(), 575);
  await mode.click();
  await view('walk');
  await cup.click();
  const old = await save();
  const held = (await state()).diningHeldId;
  assert.match(held, /:cup$/);
  await mode.click();
  await view('orbit');

  await expand.click();
  await confirm.click();
  assert.equal((await state()).expansion, 'built');
  assert.equal(await coins(), 295);
  assert.equal((await state()).diningPose, oldTable);
  assert.deepEqual(JSON.parse(await save()).rooms, ['living']);
  await undo.click();
  assert.equal(await save(), old);
  assert.equal((await state()).expansion, '');
  await expand.click();
  await confirm.click();

  await choose('console');
  await aim(2.80, .95);
  assert.ok(await confirm.isDisabled());
  assert.match(await info.textContent(), /新房门洞/);
  const [conflict] = JSON.parse((await state()).placementConflicts);
  assert.equal(conflict.kind, 'annexDoorway');
  assert.ok(conflict.box.east <= junctionApproach.east && conflict.box.west >= junctionApproach.west);
  assert.equal(await coins(), 295);
  await shot('18-junction-protection.png');
  await cancel.click();
  await place('console', 5.25, 1.45);
  await undo.click();
  assert.equal((await state()).expansion, 'built');
  assert.equal(JSON.parse((await state()).consolePose).x, -1.25);
  await place('console', 5.25, 1.45);
  await place('table', 4.90, -.55);
  assert.equal((await state()).diningCounts, '1,2,4');
  assert.equal((await state()).diningHeldId, held);
  await shot('19-expanded-layout.png');
  const installed = await save();
  console.log('PASS preview and cancel, expansion charge and undo, partial junction highlight, ordinary furniture move/undo, dining set transfers to the new room without duplicating the held cup');

  await mode.click();
  await view('walk');
  await faceNorth();
  await enterAnnex();
  assert.equal((await state()).diningHeldId, held);
  await walk('w', 'z', -1, -.47);
  await page.locator('#dining-seat').click();
  assert.equal((await state()).diningSeated, 'true');
  await cup.click();
  assert.equal((await state()).diningHeld, '');
  await cup.click();
  assert.match((await state()).diningHeldId, /:cup$/);
  await shot('20-dining-in-expansion.png');
  await page.locator('#dining-seat').click();
  await walk('a', 'x', -1, 2.62);
  await page.keyboard.down('a');
  try { await page.waitForTimeout(700); } finally { await page.keyboard.up('a'); }
  assert.ok(Number((await state()).x) > 2.46, 'shared wall must stop the player outside the opening');
  await walk('s', 'z', 1, 1.04);
  await walk('a', 'x', -1, 1.68);
  assert.equal((await state()).room, 'starter');
  assert.match((await state()).diningHeldId, /:cup$/);
  await page.reload();
  await ready().catch(async (error) => {
    const { expansion, resident, ready, loadError } = await state();
    throw new Error(`Reload did not restore the home: ${JSON.stringify({ expansion, resident, ready, loadError })} ${errors.join(' | ')}`, { cause: error });
  });
  assert.equal(await save(), installed);
  assert.equal(await coins(), 295);
  assert.equal((await state()).expansion, 'built');
  await faceNorth();
  await enterAnnex();
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  console.log('PASS walked both ways through the opening with a cup, shared wall stayed solid, sat and returned the original cup in the new dining room, and walked through again after reload');
} finally {
  await browser.close();
}
