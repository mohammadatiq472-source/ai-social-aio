import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { catalogue, newHome, storageKey } from '../../world/rooms/buildable-home/home-state.mjs';

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = requireWorld('playwright');
const sharp = requireWorld('sharp');
const output = resolve(process.argv[2] ?? 'D:/AIO-Home-Modern-20261130');
const url = (file) => pathToFileURL(join(output, file, 'index.html')).href;
const browser = await chromium.launch({ channel: 'chrome', args: process.argv.includes('--hardware')
  ? ['--use-angle=d3d11'] : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const screenshots = {};
const viewport = { width: 1280, height: 820 };
const errors = [];
const external = [];

async function openPage(entry, initial) {
  const page = await browser.newPage({ offline: true, viewport, reducedMotion: 'reduce' });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (entry) => { if (entry.type() === 'error' || /context lost/i.test(entry.text())) errors.push(entry.text()); });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) external.push(request.url()); });
  if (initial) await page.addInitScript(({ key, data }) => {
    if (location.protocol === 'file:' && !localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(data));
  }, { key: storageKey, data: initial });
  await page.goto(entry);
  const el = (id) => page.locator(`#${id}`);
  const stage = el('stage');
  const state = () => stage.evaluate((node) => ({ ...node.dataset }));
  const frame = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const ready = () => page.locator('#stage[data-ready=true][data-resident=model]').waitFor({ timeout: 90000 });
  await ready().catch((error) => { throw new Error(errors.join('\n') || error.message); });
  async function click(id) {
    try { await el(id).click({ timeout: 10000 }); await frame(); }
    catch (error) { throw new Error(`Unavailable ${id} at ${JSON.stringify(await state())}`, { cause: error }); }
  }
  const wait = (name, value) => page.locator(`#stage[data-${name}="${value}"]`).waitFor({ timeout: 10000 });
  const balance = async () => Number(await el('coins').textContent());
  async function walk(axis, target) {
    const from = Number((await state())[axis]);
    if (Math.abs(from - target) < .035) return;
    const sign = Math.sign(target - from);
    const key = axis === 'x' ? sign > 0 ? 'd' : 'a' : sign > 0 ? 's' : 'w';
    await page.keyboard.down(key);
    try {
      await page.waitForFunction(([coordinate, direction, end]) =>
        (Number(document.querySelector('#stage').dataset[coordinate]) - end) * direction >= 0,
      [axis, sign, target], { timeout: 35000 });
    } catch (error) {
      const { x, z } = await state();
      throw new Error(`Walk to ${axis}=${target} stopped at ${x}, ${z}`, { cause: error });
    } finally {
      await page.keyboard.up(key);
    }
    await frame();
  }
  async function drag(start, end) {
    await page.mouse.move(...start);
    await page.mouse.down();
    await page.mouse.move(...end);
    await page.mouse.up();
    await frame();
  }
  async function enterLiving() {
    await drag([640, 390], [624, 390]);
    await walk('x', 1.65);
    await walk('z', .98);
    await walk('x', 3.10);
    assert.equal((await state()).room, 'living');
  }
  return { page, el, state, frame, ready, click, wait, balance, walk, drag, enterLiving };
}

function assertDinner({ diningGround, diningSupport, diningCounts }) {
  assert.equal(diningCounts, '1,2,4');
  assert.ok(diningGround.split(',').every((height) => Math.abs(Number(height)) <= .002));
  for (const seat of JSON.parse(diningSupport)) {
    assert.ok(Object.values(seat).every(([, y]) => y >= .75 && y <= .765));
  }
}

async function centerPixels(image) {
  return sharp(image).extract({ left: 350, top: 270, width: 590, height: 405 }).removeAlpha().raw().toBuffer();
}
async function imageDifference(a, b) {
  const [before, after] = await Promise.all([centerPixels(a), centerPixels(b)]);
  return before.reduce((sum, value, i) => sum + Math.abs(value - after[i]), 0) / before.length;
}

try {
  for (const style of ['warm', 'urban']) {
    const { page, el, state, frame, click, wait, balance, walk, drag, enterLiving } = await openPage(`${url('样板')}#${style}`);
    assert.equal((await state()).layoutError, '');
    assert.equal((await state()).expansion, 'built');
    assert.equal(JSON.parse((await state()).diningPose).id, `table-${style}`);
    assert.equal((await state()).diningChairStyle, `chairs-${style}`);
    assert.equal((await state()).diningPendant, `pendant-${style}`);
    assertDinner(await state());
    assert.equal(await balance(), style === 'warm' ? 50 : 30);
    await wait('view', 'orbit');
    await drag([360, 400], [850, 395]);
    await click('view-in');
    const orbitPose = (await state()).cameraPosition;
    screenshots[`${style}-day`] = await page.screenshot({ path: join(output, `${style}-day.png`) });
    await click('ambience');
    await wait('night', true);
    assert.equal((await state()).cameraPosition, orbitPose);
    screenshots[`${style}-night`] = await page.screenshot({ path: join(output, `${style}-night.png`) });
    assert.ok(await imageDifference(screenshots[`${style}-day`], screenshots[`${style}-night`]) > 9);
    await click('ambience');
    await click('mode');
    await wait('view', 'walk');
    await enterLiving();
    await walk('z', -.80);
    await drag([280, 390], [727, 373]);
    screenshots[`${style}-interior`] = await page.screenshot({ path: join(output, `${style}-interior.png`) });
    const viewpoint = (await state()).cameraHeading;
    await click('ambience');
    assert.equal((await state()).cameraHeading, viewpoint);
    screenshots[`${style}-interior-night`] = await page.screenshot({ path: join(output, `${style}-interior-night.png`) });
    assert.ok(await imageDifference(screenshots[`${style}-interior`], screenshots[`${style}-interior-night`]) > 9);
    await click('ambience');
    await drag([727, 373], [280, 390]);
    await walk('z', .98);
    await walk('x', 5.78);
    await walk('z', .57);
    await click('dining-pendant');
    await wait('dining-pendant-on', false);
    await click('dining-pendant');
    await wait('dining-pendant-on', true);
    await click('dining-chair-move');
    await wait('dining-chairs-pulled', '0,1');
    await wait('dining-chair-moving', '');
    await click('dining-seat');
    assert.equal((await state()).diningSeatIndex, '1');
    await click('dining-plate');
    assert.equal((await state()).diningHeldId, '1:plate');
    await click('dining-seat');
    await walk('x', 3.73);
    assert.equal((await state()).diningHeldId, '1:plate');
    await click('dining-plate');
    await walk('x', 3.16);
    await walk('z', -.86);
    await walk('x', 4.62);
    await click('display-move');
    await page.locator('#stage[data-display-docked=false][data-display-moving=false]').waitFor();
    await click('display-move');
    await page.locator('#stage[data-display-docked=true][data-display-moving=false]').waitFor();
    await frame();
    assert.ok(await el('display-power').isVisible());
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), storageKey), null);
    await page.close();
    console.log(`PASS ${style} composed with real furniture, identical day/night viewpoint, actual two-chair route, dish held across room and screen pushed both ways`);
  }
  assert.ok(await imageDifference(screenshots['warm-day'], screenshots['urban-day']) > 1);

  const old = newHome();
  old.rooms = ['living', 'kitchen'];
  old.owned = ['table', 'tableware'];
  old.dining = { table: { id: 'table', x: 4.75, z: -.15, turn: 0 }, chairs: false, tableware: true };
  old.furnishingClaimed = old.dinner.completed = true;
  old.dinner.items['0:cup'].at = 'hand';
  const { page, el, state, click, wait, ready, balance } = await openPage(url('check'), old);
  assert.equal((await state()).diningHeldId, '0:cup');
  assert.equal(await balance(), 885);
  await click('mode');
  await wait('view', 'orbit');
  await click('open-shop');
  assert.equal(await page.locator('button[data-item] img').count(), 17);
  await page.locator('[data-category=table]').click();
  assert.equal(await page.locator('button[data-item]:visible').count(), 3);
  await click('shop-next');
  assert.match(await el('item-label').textContent(), /胡桃木圆角桌/);
  await page.keyboard.press('ArrowRight');
  assert.match(await el('item-label').textContent(), /薄岩板餐桌/);
  await click('shop-close');
  async function pick(id, category, blocked = false) {
    const before = await balance();
    await click('open-shop');
    await page.locator(`[data-category=${category}]`).click();
    const card = page.locator(`[data-item=${id}]`);
    await card.click();
    assert.ok(await card.locator('img').evaluate((img) => img.complete && img.naturalWidth > 0));
    const cost = (await el('item-status').textContent()).includes('已') ? 0 : catalogue[id].price;
    await click('shop-select');
    if (blocked) {
      assert.ok(await el('confirm').isDisabled());
      assert.equal(await balance(), before);
    } else {
      assert.equal((await state()).preview, 'valid', await el('preview-info').textContent());
      await click('confirm');
      assert.equal(await balance(), before - cost);
    }
  }
  await pick('table-warm', 'table');
  await pick('chairs-warm', 'chairs');
  await pick('pendant-warm', 'lights');
  await pick('table-urban', 'table');
  assert.equal((await state()).diningChairStyle, 'chairs-warm');
  await pick('chairs-urban', 'chairs');
  await pick('table-warm', 'table');
  assert.equal((await state()).diningChairStyle, 'chairs-urban');
  await click('ambience');
  await click('mode');
  await wait('view', 'walk');
  await page.reload();
  await ready();
  await wait('night', true);
  assertDinner(await state());
  assert.equal(JSON.parse((await state()).diningPose).id, 'table-warm');
  assert.equal((await state()).diningChairStyle, 'chairs-urban');
  assert.equal((await state()).diningHeldId, '0:cup');
  assert.equal(await balance(), 80);
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('PASS real store filters and arrows, all thumbnails offline, purchase, mix-and-match, free owned swap, old held-cup save and refreshed styles/lighting');
} finally {
  await browser.close();
}
