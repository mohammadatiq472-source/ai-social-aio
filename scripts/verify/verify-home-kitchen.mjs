import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from '../../world/rooms/home-showroom/layout.mjs';
import { newHome, proposeExpansion, restore, storageKey } from '../../world/rooms/buildable-home/home-state.mjs';
import { homeStructure, homeWalkable, kitchenApproach, kitchenOpening, sinkPosition } from '../../world/rooms/buildable-home/home-spaces.mjs';

const living = proposeExpansion(newHome(), {}, spawn).next;
const kitchen = proposeExpansion(living, {}, spawn).next;
const legacy = { ...living };
delete legacy.water;
assert.deepEqual(restore(JSON.stringify(legacy), {}).water, { tap: false, cups: [0, 0] });
assert.throws(() => restore(JSON.stringify({ ...kitchen, rooms: ['kitchen'] }), {}), /rooms/);
assert.throws(() => restore(JSON.stringify({ ...living, water: { tap: true, cups: [0, 0] } }), {}), /water/);
assert.throws(() => restore(JSON.stringify({ ...kitchen, water: { tap: false, cups: [1, 0] } }), {}), /dining/);
const passage = (kitchenOpening.north + kitchenOpening.south) / 2;
const structure = homeStructure(kitchen.rooms);
assert.equal(homeWalkable(sinkPosition.x, passage, structure, kitchen.rooms), true);
assert.equal(homeWalkable(3.22, passage, structure, kitchen.rooms), false);
assert.equal(homeWalkable(1.50, -2.70, structure, kitchen.rooms), false);
assert.equal(homeWalkable(sinkPosition.x, sinkPosition.z, structure, kitchen.rooms), false);
console.log('PASS legacy water migration, ordered rooms, invalid water rejection, opening and fixed cabinet collision');

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = requireWorld('playwright');
const { Matrix4, Vector3 } = requireWorld('three');
const sharp = requireWorld('sharp');
const output = resolve(process.argv[2] ?? 'D:/AIO-Buildable-Home-20261129');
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
  const button = (id) => page.locator(`#${id}`);
  const state = () => stage.evaluate((node) => ({ ...node.dataset }));
  const save = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), storageKey);
  const coins = async () => Number(await button('coins').textContent());
  const ready = () => page.locator('#stage[data-ready=true][data-resident=model]').waitFor({ timeout: 90000 });
  const view = (name) => page.locator(`#stage[data-view=${name}]`).waitFor();
  const frame = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

  async function shot(name) {
    await frame();
    const png = await page.screenshot({ path: join(output, name) });
    const pixels = await sharp(png).extract({ left: 240, top: 195, width: 875, height: 550 }).toBuffer();
    const stats = await sharp(pixels).stats();
    assert.ok(stats.channels.some((channel) => channel.stdev > 10), `Canvas lost its rendered scene in ${name}. ${errors.join(' | ')}`);
    return png;
  }

  async function choose(id) {
    await button('open-shop').click();
    await page.locator(`[data-item="${id}"]`).click();
    await button('shop-select').click();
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
    assert.equal((await state()).preview, 'valid', await button('preview-info').textContent());
    await button('confirm').click();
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

  async function pauseAgainstWall(key) {
    await page.keyboard.down(key);
    try { await page.waitForTimeout(1000); } finally { await page.keyboard.up(key); }
  }

  async function enterLiving() {
    await page.mouse.move(650, 420);
    await page.mouse.down();
    await page.mouse.move(634, 420);
    await page.mouse.up();
    await walk('w', 'z', -1, 1.05);
    await walk('d', 'x', 1, 3.28);
    assert.equal((await state()).room, 'living');
  }

  await page.goto(pathToFileURL(join(output, 'index.html')).href);
  await ready().catch((error) => { throw new Error(errors.join('\n') || error.message); });
  await button('mode').click();
  await view('orbit');
  await place('table', 0, .20);
  await place('chairs');
  await place('tableware');
  await button('expand-home').click();
  await button('confirm').click();
  assert.deepEqual((await save()).rooms, ['living']);
  assert.equal(await coins(), 365);
  await button('mode').click();
  await view('walk');
  assert.ok(await button('kitchen-tap').isHidden());
  await button('dining-cup').click();
  const old = await save();
  const held = (await state()).diningHeldId;
  assert.equal(held, '0:cup');
  await button('mode').click();
  await view('orbit');
  await button('expand-home').click();
  assert.equal((await state()).kitchen, 'preview');
  assert.match(await button('preview-info').textContent(), /开放厨房.*8\.4/);
  assert.match(await button('confirm').textContent(), /160/);
  await button('cancel').click();
  assert.deepEqual(await save(), old);
  await button('expand-home').click();
  await button('confirm').click();
  assert.equal((await state()).kitchen, 'built');
  assert.deepEqual((await save()).rooms, ['living', 'kitchen']);
  assert.equal(await coins(), 205);
  await button('undo').click();
  assert.deepEqual(await save(), old);
  await button('expand-home').click();
  await button('confirm').click();
  await choose('console');
  await aim(5.2, -1.46);
  assert.ok(await button('confirm').isDisabled());
  const [conflict] = JSON.parse((await state()).placementConflicts);
  assert.equal(conflict.kind, 'kitchenDoorway');
  assert.ok(conflict.box.south <= kitchenApproach.south && conflict.box.north >= kitchenApproach.north);
  await button('cancel').click();
  await place('table', 4.90, .15);
  assert.equal((await state()).diningHeldId, held);
  await shot('21-kitchen-build.png');
  console.log('PASS kitchen previews and cancels, charges 160 once, undoes, protects the doorway, and moves the dining set with cup identity intact');

  await button('mode').click();
  await view('walk');
  await enterLiving();
  await walk('w', 'z', -1, -1.46);
  await pauseAgainstWall('w');
  assert.equal((await state()).room, 'living');
  assert.ok(Number((await state()).z) >= kitchenOpening.south);
  assert.ok(await button('kitchen-tap').isHidden());
  await walk('d', 'x', 1, sinkPosition.x - .08);
  await walk('w', 'z', -1, -2.60);
  assert.equal((await state()).room, 'kitchen');
  assert.equal((await state()).diningHeldId, held);
  assert.ok(await button('kitchen-fill').isHidden());
  await page.mouse.move(650, 420);
  await page.mouse.down();
  await page.mouse.move(650, 490);
  await page.mouse.up();
  await frame();
  const tapClosed = await page.screenshot();
  await button('kitchen-tap').click();
  assert.equal((await state()).tapOpen, 'true');
  const tapRunning = await shot('22-kitchen-running-water.png');
  const streamBounds = { left: 570, top: 340, width: 210, height: 345 };
  const closedPixels = await sharp(tapClosed).extract(streamBounds).removeAlpha().raw().toBuffer();
  const runningPixels = await sharp(tapRunning).extract(streamBounds).removeAlpha().raw().toBuffer();
  assert.ok(runningPixels.filter((value, i) => Math.abs(value - closedPixels[i]) > 16).length > 200,
    'Opening the faucet should visibly change the sink region');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await button('kitchen-fill').click();
  await stage.locator('xpath=self::*[@data-water-levels="1,0"][@data-filling="false"]').waitFor();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal((await state()).waterLevels, '1,0');
  assert.ok(await button('kitchen-fill').isHidden());
  await button('kitchen-tap').click();
  assert.equal((await state()).tapOpen, 'false');
  const cupFull = await shot('23-kitchen-full-cup.png');
  const cupBounds = { left: 970, top: 560, width: 228, height: 145 };
  const emptyPixels = await sharp(tapRunning).extract(cupBounds).removeAlpha().raw().toBuffer();
  const fullPixels = await sharp(cupFull).extract(cupBounds).removeAlpha().raw().toBuffer();
  assert.ok(fullPixels.filter((value, i) => Math.abs(value - emptyPixels[i]) > 10).length > 120,
    'Filling the cup should visibly change its interior');
  await walk('s', 'z', 1, -.94);
  assert.equal((await state()).room, 'living');
  await button('dining-cup').click();
  assert.equal((await state()).diningHeldId, '');
  const full = await save();
  assert.deepEqual(full.water, { tap: false, cups: [1, 0] });
  console.log('PASS walking through kitchen mouth in both directions, a solid wall beside it, and carrying a filled cup back to the table');

  await page.reload();
  await ready().catch((error) => { throw new Error(errors.join('\n') || error.message); });
  assert.deepEqual(await save(), full);
  assert.equal((await state()).kitchen, 'built');
  assert.equal((await state()).waterLevels, '1,0');
  assert.equal(await coins(), 205);
  await enterLiving();
  await walk('w', 'z', -1, -.91);
  await walk('d', 'x', 1, 4.35);
  await button('dining-cup').click();
  assert.equal((await state()).diningHeldId, held);
  await button('kitchen-drink').click();
  assert.equal((await state()).waterLevels, '0,0');
  assert.deepEqual((await save()).water, { tap: false, cups: [0, 0] });
  await button('dining-cup').click();
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  console.log('PASS reload kitchen and balance, retrieve the original full cup, drink it outside the kitchen, and put it back');
} finally {
  await browser.close();
}
