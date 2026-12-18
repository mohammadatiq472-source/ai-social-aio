import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cartPose, cartRoute, dockPose } from '../../world/rooms/buildable-home/display-layout.mjs';
import { newHome, propose, restore, storageKey } from '../../world/rooms/buildable-home/home-state.mjs';

const placed = { x: 4, z: -.55, turn: 0 };
const legacy = newHome();
delete legacy.display;
legacy.rooms = ['living'];
assert.equal(restore(JSON.stringify(legacy), {}).display, null);
assert.match(propose(newHome(), 'display', placed, {}).reason, /扩建/);
const installed = propose(legacy, 'display', placed, {});
assert.equal(installed.cost, 185);
assert.equal(installed.next.display.park, 'docked');
assert.equal(cartPose(installed.next.display, 1).x, 5.3);
assert.equal(dockPose(installed.next.display).x, 3.21);
assert.ok(cartRoute({ ...placed, turn: 1 }).north < -2.2);
assert.throws(() => restore(JSON.stringify({ ...installed.next, display: { ...installed.next.display, park: 'other' } }), {}));
console.log('PASS legacy migration, room and currency rules, rotation, stops and invalid save guard');

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = requireWorld('playwright');
const { Matrix4, Vector3 } = requireWorld('three');
const sharp = requireWorld('sharp');
const output = resolve(process.argv[2] ?? 'D:/AIO-Buildable-Home-20261129');
const browser = await chromium.launch({ channel: 'chrome', args: process.argv.includes('--hardware')
  ? ['--use-angle=d3d11'] : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });

try {
  const page = await browser.newPage({ offline: true, viewport: { width: 1220, height: 810 }, reducedMotion: 'reduce' });
  const errors = [];
  const remote = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => {
    if (entry.type() === 'error' || /context lost/i.test(entry.text())) errors.push(entry.text());
  });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) remote.push(request.url()); });
  await page.addInitScript(({ key, data }) => {
    if (location.protocol === 'file:' && !localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(data));
  }, { key: storageKey, data: legacy });
  const el = (id) => page.locator(`#${id}`);
  const state = () => el('stage').evaluate((node) => ({ ...node.dataset }));
  const raw = () => page.evaluate((key) => localStorage.getItem(key), storageKey);
  const saved = async () => JSON.parse(await raw());
  const mode = el('mode');
  const frame = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const ready = () => page.locator('#stage[data-ready=true][data-resident=model]').waitFor({ timeout: 90000 });
  const view = (name) => page.locator(`#stage[data-view=${name}]`).waitFor();
  const move = el('display-move');
  const power = el('display-power');
  const media = el('display-media');
  const waitDisplay = (docked) => page.locator(`#stage[data-display-docked="${docked}"][data-display-moving="false"]`).waitFor();

  async function choose(id) {
    await el('open-shop').click();
    const card = page.locator(`[data-item="${id}"]`);
    await card.click();
    assert.ok(await card.locator('img').evaluate((image) => image.complete && image.naturalWidth > 0));
    await el('shop-select').click();
  }
  async function aim(x, z) {
    await frame();
    const box = await page.locator('canvas').boundingBox();
    const matrix = new Matrix4().fromArray((await state()).viewProjection.split(',').map(Number));
    const screen = new Vector3(x, 0, z).applyMatrix4(matrix);
    assert.ok(Math.abs(screen.x) < 1 && Math.abs(screen.y) < 1);
    await page.mouse.click(box.x + (screen.x + 1) * box.width / 2, box.y + (1 - screen.y) * box.height / 2);
  }
  async function walk(axis, target) {
    const direction = Math.sign(target - Number((await state())[axis]));
    const key = axis === 'x' ? direction > 0 ? 'd' : 'a' : direction > 0 ? 's' : 'w';
    await page.keyboard.down(key);
    try {
      await page.waitForFunction(([coord, sign, end]) =>
        (Number(document.querySelector('#stage').dataset[coord]) - end) * sign >= 0,
      [axis, direction, target], { timeout: 35000 });
    } catch (error) {
      const { x, z } = await state();
      throw new Error(`Walk to ${axis}=${target} stopped at ${x}, ${z}`, { cause: error });
    } finally {
      await page.keyboard.up(key);
    }
  }
  async function reachAnnex() {
    await page.mouse.move(615, 390);
    await page.mouse.down();
    await page.mouse.move(599, 390);
    await page.mouse.up();
    await walk('x', 1.67);
    await walk('z', 1.02);
    await walk('x', 4.80);
    assert.equal((await state()).room, 'living');
  }

  await page.goto(pathToFileURL(join(output, 'index.html')).href);
  await ready().catch((error) => { throw new Error(errors.join('\n') || error.message); });
  assert.equal(await el('coins').textContent(), '720');
  assert.equal((await state()).placedCount, '0');
  await mode.click();
  await view('orbit');
  await choose('display');
  await aim(3.45, .90);
  assert.ok(await el('confirm').isDisabled());
  assert.equal(JSON.parse((await state()).placementConflicts)[0]?.kind, 'annexDoorway');
  assert.equal(await raw(), JSON.stringify(legacy));
  await aim(placed.x, placed.z);
  assert.equal((await state()).preview, 'valid', await el('preview-info').textContent());
  await el('confirm').click();
  assert.equal(await el('coins').textContent(), '535');
  assert.ok(Math.abs(Number((await state()).displayGround)) < .001);
  assert.ok(Math.abs(Number((await state()).displayDockGround)) < .001);
  await el('undo').click();
  assert.deepEqual(await saved(), { ...legacy, display: null });
  assert.equal(await el('coins').textContent(), '720');
  await choose('display');
  await aim(placed.x, placed.z);
  await el('confirm').click();
  await choose('console');
  await aim(4.9, -.55);
  assert.ok(await el('confirm').isDisabled());
  assert.equal(JSON.parse((await state()).placementConflicts)[0]?.kind, 'displayRoute');
  await el('cancel').click();
  await page.screenshot({ path: join(output, 'display-placement.png') });
  await mode.click();
  await view('walk');
  console.log('PASS offline thumbnail, blocked door and cart route, purchase and undo, both parts on the floor');

  await reachAnnex();
  await walk('z', -.53);
  await move.click();
  assert.match(await el('help').textContent(), /让开移动屏/);
  assert.equal((await saved()).display.park, 'docked');
  await walk('z', .40);
  await move.click();
  await waitDisplay(false);
  assert.equal((await saved()).display.park, 'viewing');
  await power.click();
  assert.equal((await saved()).display.power, true);
  const png = await sharp({ create: { width: 144, height: 80, channels: 3, background: '#fa2350' } }).png().toBuffer();
  const chooser = page.waitForEvent('filechooser');
  await media.click();
  await (await chooser).setFiles({ name: 'screen-test.png', mimeType: 'image/png', buffer: png });
  await page.locator('#stage[data-display-media=image][data-display-media-visible=true]').waitFor();
  await frame();
  const screenshot = await page.screenshot({ path: join(output, 'display-local-image.png') });
  const pixels = await sharp(screenshot).removeAlpha().raw().toBuffer();
  let screenPixels = 0;
  for (let i = 0; i < pixels.length; i += 3) {
    if (pixels[i] >= 230 && pixels[i + 1] < 70 && pixels[i + 2] > 50 && pixels[i + 2] < 110) screenPixels++;
  }
  assert.ok(screenPixels >= 1500, `Expected the image on the rendered screen, counted ${screenPixels} pixels`);

  // Same small two-frame VP8 sample as the furnished-apartment playback check.
  const video = Buffer.from(
    'GkXfowEAAAAAAAAfQoaBAUL3gQFC8oEEQvOBCEKChHdlYm1Ch4ECQoWBAhhTgGcB/////////xFNm3RALE27i1OrhBVJqWZT' +
    'rIHlTbuMU6uEFlSua1OsggEjTbuMU6uEElTDZ1OsggFq7AEAAAAAAACqAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmAQAAAAAA' +
    'ADIq17GDD0JATYCNTGF2ZjU4LjI0LjEwMVdBjUxhdmY1OC4yNC4xMDHsAQAAAAAAAAIAABZUrmsBAAAAAAAAO64BAAAAAAAA' +
    'MteBAXPFgQGcgQAitZyDdW5khoVWX1ZQOIOBASPjg4QO5rKA4AEAAAAAAAAGsIEguoESElTDZwEAAAAAAAB7c3MBAAAAAAAA' +
    'LmPAAQAAAAAAAABnyAEAAAAAAAAaRaOHRU5DT0RFUkSHjUxhdmY1OC4yNC4xMDFzcwEAAAAAAAA5Y8ABAAAAAAAABGPFgQFn' +
    'yAEAAAAAAAAhRaOHRU5DT0RFUkSHlExhdmM1OC40Mi4xMDIgbGlidnB4H0O2dQEAAAAAAADU54EAo0CygQAAgLAFAJ0BKiAA' +
    'EgAARwiFhYiFhIgCAgLsvgfoH4q0oHwAaGA0k3/n/5f4PPIlGKUFhzLtNFo+HYD+/i8T//9+r2P/z//75nDn6LA4K7TL5BBI' +
    'NPf/eDT6+iyLK5HbYfjcEiV//x17XodtaE8T0Z1lMuQN+gqdBrsXhS///ULm/9HpDhU7+kL9f/xY+mCf6G0Hr9Qt+v/4uNM2' +
    '+z+iEkB127EWB8I0JMHlAsO/oTFEAKOagQD6ANEBAAEQEAAYAB5AL/QAuMcAlwRa4AA=',
    'base64',
  );
  await el('display-file').setInputFiles({ name: 'screen-test.webm', mimeType: 'video/webm', buffer: video });
  await page.locator('#stage[data-display-media=video][data-display-media-visible=true]').waitFor({ timeout: 6000 });
  await frame();

  const renderedVideoFrames = await page.evaluate(async () => {
    const gl = document.querySelector('canvas').getContext('webgl2');
    const rgba = new Uint8Array(4);
    const y = Math.floor(gl.drawingBufferHeight * .58);
    const seen = new Set();
    const stop = performance.now() + 2500;
    while (seen.size < 2 && performance.now() < stop) {
      await new Promise((done) => requestAnimationFrame(done));
      const colors = [.6, .66, .72, .78, .84].map((fraction) => {
        const x = Math.floor(gl.drawingBufferWidth * fraction);
        gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        return [...rgba.slice(0, 3)].join(',');
      });
      seen.add(colors.join(';'));
    }
    return [...seen];
  });
  assert.equal(renderedVideoFrames.length, 2, `Expected visibly changing video frames: ${renderedVideoFrames}`);
  await power.click();
  assert.equal((await state()).displayMediaVisible, 'false');
  await power.click();
  assert.equal((await state()).displayMediaVisible, 'true');
  await move.click();
  await waitDisplay(true);
  assert.equal((await saved()).display.park, 'docked');
  await move.click();
  await waitDisplay(false);
  const committed = await raw();
  await page.reload();
  await ready();
  await waitDisplay(false);
  assert.equal(await raw(), committed);
  assert.equal((await state()).displayPower, 'true');
  assert.equal((await state()).displayMedia, '');
  await reachAnnex();
  await walk('z', .40);
  await move.click();
  await waitDisplay(true);
  assert.equal((await saved()).display.park, 'docked');
  assert.deepEqual(errors, []);
  assert.deepEqual(remote, []);
  console.log(`PASS walk to use, player obstruction, push/re-dock, local image (${screenPixels} screen pixels) and video, power, refresh, zero remote requests or browser errors`);
} finally {
  await browser.close();
}
