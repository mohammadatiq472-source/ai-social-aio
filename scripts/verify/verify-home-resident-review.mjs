import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { storageKey } from '../../world/rooms/buildable-home/home-state.mjs';

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = requireWorld('playwright');
const { Matrix4, Vector3 } = requireWorld('three');
const sharp = requireWorld('sharp');
const output = resolve(process.argv[2] ?? 'D:/AIO-Home-Resident-Review-20261129');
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
  const mode = page.locator('#mode');
  const policy = page.locator('#resident-policy');
  const cancel = page.locator('#cancel');
  const confirm = page.locator('#confirm');
  const reserve = page.locator('#preview-info');
  const state = () => stage.evaluate((node) => ({ ...node.dataset }));
  const save = () => page.evaluate((key) => localStorage.getItem(key), storageKey);
  const frame = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const shot = async (name) => {
    await frame();
    return page.screenshot({ path: join(output, name) });
  };
  const choose = async (id) => {
    await page.locator('#open-shop').click();
    await page.locator(`[data-item="${id}"]`).click();
    await page.locator('#shop-select').click();
  };
  async function placeAt(x, z) {
    const canvas = await page.locator('canvas').boundingBox();
    const matrix = new Matrix4().fromArray((await state()).viewProjection.split(',').map(Number));
    const screen = new Vector3(x, 0, z).applyMatrix4(matrix);
    await page.mouse.click(canvas.x + (screen.x + 1) * canvas.width / 2, canvas.y + (1 - screen.y) * canvas.height / 2);
  }

  await page.goto(url);
  await page.locator('#stage[data-ready=true][data-resident=model]').waitFor({ timeout: 90000 }).catch((error) => {
    throw new Error(errors.join('\n') || error.message, { cause: error });
  });
  const first = await state();
  assert.ok(first.residentId && first.residentPosition);
  assert.equal(first.placedCount, '0');
  await page.waitForFunction((t) => document.querySelector('#stage').dataset.residentMotion !== t, first.residentMotion);
  await shot('01-first-person.png');
  await mode.click();
  await page.locator('#stage[data-view=orbit]').waitFor();
  assert.equal(await policy.inputValue(), 'focus');
  const before = await state();
  assert.equal(before.resident, 'model');
  const visible = await shot('02-build-keep.png');
  await policy.selectOption('hide');
  assert.equal((await state()).resident, 'marker');
  const marker = await shot('03-build-marker.png');
  // A pixel check of the center excludes the option label so it proves the 3D view changed.
  const region = { left: 350, top: 225, width: 650, height: 470 };
  const [a, b] = await Promise.all([visible, marker].map((png) => sharp(png).extract(region).raw().toBuffer()));
  assert.ok(a.reduce((n, channel, i) => n + Number(Math.abs(channel - b[i]) > 20), 0) > 1200, 'resident visibility must affect scene pixels');
  assert.equal((await state()).residentMotion, before.residentMotion);
  await policy.selectOption('focus');
  await choose('single');
  assert.equal((await state()).resident, 'marker');
  const [x, , z] = first.residentPosition.split(',').map(Number);
  await placeAt(x, z);
  assert.match(await reserve.textContent(), /有住客/);
  assert.ok(await confirm.isDisabled());
  assert.equal(await save(), null);
  const markedPlacement = await shot('04-placement-occupied.png');
  await policy.selectOption('keep');
  assert.equal((await state()).resident, 'model');
  assert.match(await reserve.textContent(), /有住客/);
  const visiblePlacement = await shot('05-placement-keep.png');
  const tealPixels = async (png) => {
    const pixels = await sharp(png).extract(region).removeAlpha().raw().toBuffer();
    let count = 0;
    for (let i = 0; i < pixels.length; i += 3) {
      if (pixels[i] < 65 && pixels[i + 1] > 97 && pixels[i + 1] < 140 && pixels[i + 2] > 120 && pixels[i + 2] < 158) count++;
    }
    return count;
  };
  assert.ok(await tealPixels(markedPlacement) - await tealPixels(visiblePlacement) > 80, 'the ground marker must remain visible over the furniture preview');
  const crop = { left: 260, top: 130, width: 820, height: 620 };
  const [left, right] = await Promise.all([visiblePlacement, markedPlacement].map((png) => sharp(png).extract(crop)
    .resize(600, 454).png().toBuffer()));
  await sharp({ create: { width: 1212, height: 454, channels: 3, background: '#eee8e0' } })
    .composite([{ input: left, left: 0, top: 0 }, { input: right, left: 612, top: 0 }])
    .png().toFile(join(output, 'resident-placement-comparison.png'));
  await policy.selectOption('focus');
  await cancel.click();
  assert.equal((await state()).resident, 'model');
  await choose('single');
  await placeAt(-0.85, -0.65);
  assert.equal((await state()).preview, 'valid', await reserve.textContent());
  await confirm.click();
  assert.equal((await state()).bed, 'single');
  assert.equal((await state()).resident, 'model');
  assert.equal((await state()).residentId, first.residentId);
  assert.equal((await state()).residentPosition, first.residentPosition);
  await mode.click();
  await page.locator('#stage[data-view=walk]').waitFor();
  assert.ok(await policy.isHidden());
  assert.equal((await state()).residentId, first.residentId);
  assert.equal((await state()).residentPosition, first.residentPosition);
  await page.waitForFunction((t) => document.querySelector('#stage').dataset.residentMotion !== t, before.residentMotion);
  await shot('06-return-to-resident.png');
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  console.log('PASS real VRM and idle, three policies, rendered visibility difference, marker stays visible over preview, occupied slot protection without spending, cancel and placement restore same resident, walk resumes idle, fully offline');
} finally {
  await browser.close();
}
