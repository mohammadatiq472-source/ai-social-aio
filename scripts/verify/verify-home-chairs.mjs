import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chairTravel, diningSeats } from '../../world/rooms/buildable-home/dining-layout.mjs';
import { coins, newHome, proposeChair, restore, storageKey } from '../../world/rooms/buildable-home/home-state.mjs';

const legacy = newHome();
legacy.rooms = ['living'];
legacy.owned = ['chairs', 'table', 'tableware'];
legacy.dining = { table: { id: 'table', x: 4.45, z: -.35, turn: 0 }, chairs: true, tableware: true };
const bounds = {
  table: { min: { x: -.61, z: -.41 }, max: { x: .61, z: .41 } },
  chair: { min: { x: -.224, z: -.22 }, max: { x: .224, z: .225 } },
  console: { min: { x: -.12, z: -.21 }, max: { x: .12, z: .21 } },
};
const reach = { x: 5.58, z: .40 };
assert.deepEqual(restore(JSON.stringify(legacy), bounds), legacy);
assert.ok(proposeChair(legacy, 1, bounds, reach, null, 1).reason.includes('正在使用'));
assert.ok(proposeChair(legacy, 1, bounds, { x: 6.02, z: -.35 }).reason.includes('让开'));
const withCabinet = { ...legacy, owned: [...legacy.owned, 'console'], console: { x: 5.83, z: -.35, turn: 0, id: 'console' } };
assert.equal(proposeChair(withCabinet, 1, bounds, reach).conflicts[0].kind, 'furniture');
const pulled = proposeChair(legacy, 1, bounds, reach).next;
assert.deepEqual(pulled.dining.pulled, [false, true]);
assert.deepEqual(proposeChair(pulled, 1, bounds, reach).next.dining.pulled, [false, false]);
const table = legacy.dining.table;
assert.ok(Math.abs(diningSeats(table, [true])[0].x - diningSeats(table)[0].x + chairTravel) < 1e-9);
const turned = { ...table, turn: 1 };
assert.ok(Math.abs(diningSeats(turned, [true])[0].z - diningSeats(turned)[0].z - chairTravel) < 1e-9);
assert.throws(() => restore(JSON.stringify({ ...pulled, dining: { ...pulled.dining, pulled: [true] } }), bounds));
console.log('PASS old save migration, independent positions, sweep blocks the player, seated lock, rotation and invalid save guard');

const { chromium } = createRequire(new URL('../../world/package.json', import.meta.url))('playwright');
const output = resolve(process.argv[2] ?? 'D:/AIO-Buildable-Home-20261129');
const recording = process.argv.includes('--record');
const browser = await chromium.launch({ channel: 'chrome', args: process.argv.includes('--hardware') ? ['--use-angle=d3d11']
  : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });

try {
  const page = await browser.newPage({ offline: true, viewport: { width: 1190, height: 780 },
    ...(recording ? { recordVideo: { dir: output, size: { width: 780, height: 510 } } } : {}) });
  const errors = [];
  const network = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => {
    if (entry.type() === 'error' || /context lost/i.test(entry.text())) errors.push(entry.text());
  });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) network.push(request.url()); });
  await page.addInitScript(({ key, data }) => {
    if (location.protocol === 'file:' && !localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(data));
  }, { key: storageKey, data: legacy });
  const el = (id) => page.locator(`#${id}`);
  const state = () => el('stage').evaluate((node) => ({ ...node.dataset }));
  const readSave = () => page.evaluate((key) => localStorage.getItem(key), storageKey);
  const waitReady = () => page.locator('#stage[data-ready=true][data-resident=model]').waitFor({ timeout: 90000 });
  const view = (name) => page.locator(`#stage[data-view=${name}]`).waitFor({ timeout: 12000 });
  const frames = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const mode = el('mode');
  const chair = el('dining-chair-move');
  const seat = el('dining-seat');
  const plate = el('dining-plate');
  const url = pathToFileURL(join(output, 'index.html')).href;
  const expectedCoins = String(coins(legacy));

  async function click(button) {
    try {
      await button.click({ timeout: 9000 });
      await frames();
    } catch (error) {
      const { x, z, diningSeated, diningSeatIndex, diningChairsPulled, diningHeldId } = await state();
      throw new Error(`Could not use ${button} at ${x},${z}: seat=${diningSeated}/${diningSeatIndex}, pulled=${diningChairsPulled}, held=${diningHeldId}`, { cause: error });
    }
  }
  async function walk(axis, target) {
    const direction = Math.sign(target - Number((await state())[axis]));
    if (!direction) return;
    const key = axis === 'x' ? direction > 0 ? 'd' : 'a' : direction > 0 ? 's' : 'w';
    await page.keyboard.down(key);
    try {
      await page.waitForFunction(([coord, sign, end]) =>
        (Number(document.querySelector('#stage').dataset[coord]) - end) * sign >= 0,
      [axis, direction, target], { timeout: 30000 });
    } catch (error) {
      const { x, z } = await state();
      throw new Error(`Walk to ${axis}=${target} stopped at ${x}, ${z}`, { cause: error });
    } finally {
      await page.keyboard.up(key);
    }
    await frames();
  }
  async function reachDining() {
    await page.mouse.move(600, 375);
    await page.mouse.down();
    await page.mouse.move(584, 375);
    await page.mouse.up();
    await walk('x', 1.65);
    await walk('z', 1.02);
    await walk('x', 3.10);
    assert.equal((await state()).room, 'living');
  }
  async function chairMoved(expected) {
    await page.locator(`#stage[data-dining-chairs-pulled="${expected}"][data-dining-chair-moving=""]`).waitFor({ timeout: 9000 });
    const { diningGround } = await state();
    assert.ok(diningGround.split(',').every((height) => Math.abs(Number(height)) < .002));
  }

  await page.goto(url);
  await waitReady().catch((error) => { throw new Error(errors.join('\n') || error.message); });
  await reachDining();
  assert.equal((await state()).diningChairsPulled, '0,0');
  const old = await readSave();
  await walk('x', 6.04);
  await walk('z', -.34);
  await click(chair);
  assert.match(await el('help').textContent(), /让开餐椅/);
  assert.equal(await readSave(), old);
  await walk('z', .40);
  await walk('x', 5.59);
  await click(chair);
  await chairMoved('0,1');
  const [, right] = JSON.parse((await state()).diningSeats);
  assert.ok(Math.abs(right.x - (table.x + .93 + chairTravel)) < .001);
  await click(seat);
  assert.equal((await state()).diningSeatIndex, '1');
  assert.ok(await chair.isHidden());
  await click(plate);
  assert.equal((await state()).diningHeldId, '1:plate');
  const sittingView = await state();
  await click(mode);
  await view('orbit');
  await page.screenshot({ path: join(output, 'chairs-pulled-build.png') });
  await click(el('open-shop'));
  await click(page.locator('[data-item=table]'));
  await click(el('shop-select'));
  await page.keyboard.press('ArrowRight');
  assert.ok(await el('confirm').isDisabled());
  assert.match(await el('preview-info').textContent(), /正在使用/);
  await click(el('cancel'));
  await click(mode);
  await view('walk');
  assert.equal((await state()).diningSeatIndex, '1');
  assert.equal((await state()).diningHeldId, '1:plate');
  assert.equal((await state()).cameraPosition, sittingView.cameraPosition);
  assert.equal((await state()).cameraHeading, sittingView.cameraHeading);
  await click(seat);
  assert.equal((await state()).diningSeated, 'false');
  await walk('x', 3.48);
  assert.equal((await state()).diningHeldId, '1:plate');
  await click(chair);
  await chairMoved('1,1');
  await click(seat);
  assert.equal((await state()).diningSeatIndex, '0');
  await click(plate);
  assert.equal((await state()).diningHeldId, '');
  assert.equal(JSON.parse(await readSave()).dinner.items['1:plate'].at, 'table');
  await click(seat);
  await click(chair);
  await chairMoved('0,1');
  const saved = await readSave();
  assert.equal(await el('coins').textContent(), expectedCoins);
  console.log('PASS physically pulled both chairs, no self-intersection, seat lock across build, carry the same plate around the table, sit and return it');

  await page.reload();
  await waitReady();
  assert.equal(await readSave(), saved);
  assert.equal((await state()).diningChairsPulled, '0,1');
  await reachDining();
  await walk('x', 5.59);
  await walk('z', .40);
  await click(chair);
  await chairMoved('0,0');
  assert.deepEqual(JSON.parse(await readSave()).dining.pulled, [false, false]);
  assert.deepEqual(network, []);
  assert.deepEqual(errors, []);
  console.log('PASS saved per-chair state restored, pushed back independently after refresh, zero remote requests or browser errors');
  if (recording) {
    const video = page.video();
    await page.close();
    await video.saveAs(join(output, 'chair-playthrough.webm'));
    await video.delete();
  }
} finally {
  await browser.close();
}
