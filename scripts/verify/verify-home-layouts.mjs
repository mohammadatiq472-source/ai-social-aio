import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { catalogue, coins, layoutProblem, storageKey } from '../../world/rooms/buildable-home/home-state.mjs';
import { createLayoutExample } from '../../world/rooms/buildable-home/layout-examples.mjs';
import { spawn } from '../../world/rooms/home-showroom/layout.mjs';

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = requireWorld('playwright');
const { Matrix4, Vector3 } = requireWorld('three');
const output = resolve(process.argv[2] ?? 'D:/AIO-Home-Layouts-20261129');
const url = pathToFileURL(join(output, 'index.html')).href;
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-swiftshader'] });
try {
  const page = await browser.newPage({ offline: true, viewport: { width: 1350, height: 875 }, reducedMotion: 'reduce' });
  const errors = [];
  const network = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) network.push(request.url()); });
  const stage = page.locator('#stage');
  const state = () => stage.evaluate((node) => ({ ...node.dataset }));
  const frame = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const shot = async (name) => { await frame(); await page.screenshot({ path: join(output, name) }); };
  async function captureLayout(key, count, balance) {
    if (key !== 'studio') await page.locator(`#layout-links a[href="#${key}"]`).click();
    await page.locator(`#stage[data-example=${key}][data-view=orbit]`).waitFor({ timeout: 90000 })
      .catch((error) => { throw new Error(errors.join('\n') || error.message); });
    const status = await state();
    assert.equal(status.layoutError, '');
    assert.equal(status.resident, 'model', `${key} keeps a standing resident`);
    assert.equal(Number(status.placedCount), count);
    assert.equal(Number(await page.locator('#coins').textContent()), balance);
    const bounds = JSON.parse(status.layoutBounds);
    const [x, , z] = status.residentPosition.split(',').map(Number);
    const occupant = { west: x - .29, east: x + .29, north: z - .29, south: z + .29 };
    assert.equal(layoutProblem(createLayoutExample(key, bounds, spawn), bounds, spawn, occupant), null);
    await shot(`${key}.jpg`);
  }

  await page.goto(url);
  await captureLayout('studio', 12, 15);
  await page.locator('#mode').click();
  await page.locator('#stage[data-view=walk]').waitFor();
  await page.mouse.move(650, 420);
  await page.mouse.down();
  await page.mouse.move(634, 420);
  await page.mouse.up();
  async function walk(key, axis, sign, stop) {
    await page.keyboard.down(key);
    try {
      await page.waitForFunction(([axis, sign, stop]) =>
        (Number(document.querySelector('#stage').dataset[axis]) - stop) * sign >= 0, [axis, sign, stop], { timeout: 22000 });
    } catch (error) {
      const { x, z } = await state();
      throw new Error(`Walking ${key} to ${axis}=${stop} halted at (${x}, ${z})`, { cause: error });
    } finally {
      await page.keyboard.up(key);
    }
  }
  await walk('s', 'z', 1, 1.62);
  await walk('d', 'x', 1, .62);
  const seat = page.locator('#dining-seat');
  await seat.click();
  assert.equal((await state()).diningSeated, 'true');
  await seat.click();
  await walk('a', 'x', -1, -.27);
  await walk('w', 'z', -1, -1.38);
  await walk('d', 'x', 1, .66);
  await seat.click();
  assert.equal((await state()).diningSeated, 'true');
  await shot('studio-inner-seat.jpg');
  await seat.click();
  await page.locator('#switch').click();
  assert.equal((await state()).light, 'false');
  await page.locator('#switch').click();
  await walk('a', 'x', -1, -.27);
  await walk('s', 'z', 1, 1.45);
  assert.equal((await state()).light, 'true');

  await captureLayout('bedroom', 5, 210);
  await captureLayout('work', 10, 395);
  await page.locator('#open-shop').click();
  await page.locator('[data-item="desk"]').click();
  await page.locator('#shop-select').click();
  const canvas = await page.locator('canvas').boundingBox();
  await frame();
  const matrix = new Matrix4().fromArray((await state()).viewProjection.split(',').map(Number));
  const aim = new Vector3(1.05, 0, -1.55).applyMatrix4(matrix);
  await page.mouse.click(canvas.x + (aim.x + 1) * canvas.width / 2, canvas.y + (1 - aim.y) * canvas.height / 2);
  assert.equal((await state()).preview, 'valid', await page.locator('#preview-info').textContent());
  await page.locator('#confirm').click();
  assert.equal(JSON.parse((await state()).deskPose).x, 1.05);
  await page.locator('#undo').click();
  assert.equal(JSON.parse((await state()).deskPose).x, .85);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), storageKey), null);

  const ids = Object.keys(catalogue).filter((id) => id !== 'display');
  const slots = (id) => catalogue[id].slot ?? catalogue[id].type;
  const counts = { chairs: 2, tableware: 4, desk: 2 };
  let maxAffordable = 0;
  for (let mask = 0; mask < 2 ** ids.length; mask++) {
    const owned = ids.filter((_, i) => mask & 2 ** i);
    const fitted = owned.map((id) => catalogue[id].type === 'bedding' ? id : slots(id));
    if (coins({ owned }) < 0 || new Set(fitted).size !== fitted.length
      || ['chairs', 'tableware', 'pendant'].some((slot) => fitted.includes(slot) && !fitted.includes('table'))
      || (owned.includes('pillow') || owned.includes('blanket')) && !fitted.includes('bed')) continue;
    const count = fitted.reduce((sum, slot) => sum + (counts[slot] ?? 1), 0);
    maxAffordable = Math.max(maxAffordable, count);
  }
  assert.equal(maxAffordable, 12);
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  console.log('PASS three offline layouts (12/10/5 items), resident and routes, walking to both studio seats and back to door, lamp interaction, desk placement and undo without altering the game save, and 12-item maximum under the current budget and catalogue');
} finally {
  await browser.close();
}
