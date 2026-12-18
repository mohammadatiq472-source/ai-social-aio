import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = requireWorld('playwright');
const output = resolve(process.argv[2] ?? 'D:/AIO-Home-Dining-Rehearsal-20261130');
const record = process.argv.includes('--record');
const solo = process.argv.includes('--solo');
const browser = await chromium.launch({ channel: 'chrome', args: ['--use-angle=d3d11'] });
try {
  const page = await browser.newPage({ offline: true, viewport: { width: 1280, height: 850 },
    ...(record ? { recordVideo: { dir: output, size: { width: 1024, height: 680 } } } : {}) });
  const errors = [];
  const remote = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => { if (/^https?:/.test(request.url())) remote.push(request.url()); });
  await page.goto(pathToFileURL(join(output, 'index.html')).href);
  await page.locator('#stage[data-ready=true]').waitFor({ timeout: 90000 }).catch((error) => {
    throw new Error(`${errors.join(', ')} ${error.message}`);
  });
  const stage = page.locator('#stage');
  const button = (id) => page.locator(`#do-${id}`);
  const snapshot = () => page.evaluate(() => window.diningRehearsal.snapshot());
  const objects = () => page.evaluate(() => window.diningRehearsal.objects());
  const events = () => page.evaluate(() => window.diningRehearsal.events());
  const shot = (file) => page.screenshot({ path: join(output, `${file}.png`) });
  const guest = page.locator('#guest');
  const waitForAll = () => page.waitForFunction(() => !window.diningRehearsal.busy('resident') && !window.diningRehearsal.busy('guest'),
    undefined, { timeout: 22000 });
  const request = (...commands) => page.evaluate((commands) => commands.map((command) => window.diningRehearsal.request(...command)), commands);
  async function action(id) {
    await button(id).click();
    await page.locator('#stage[data-busy=false]').waitFor({ timeout: 18000 });
  }

  for (const [seat, approach] of ['left', 'right'].entries()) {
    const initial = await objects();
    await action(approach);
    assert.equal(await stage.getAttribute('data-phase'), 'at-chair');
    await action('sit');
    assert.equal(await stage.getAttribute('data-phase'), 'seated');
    assert.equal((await snapshot()).seats[seat], 'resident');
    await page.locator('[data-camera=side]').click();
    await shot(`seat-${seat}`);
    await page.locator('[data-camera=back]').click();
    await shot(`seat-${seat}-back`);
    for (const type of ['cup', 'plate']) {
      const item = `${seat}:${type}`;
      await page.locator('[data-camera=contact]').click();
      await action(type);
      await shot(`${type}-${seat}-held`);
      const take = (await events()).at(-1);
      console.log(JSON.stringify(take));
      assert.equal(take?.ok, true, `${item} failed the take contact`);
      assert.equal((await snapshot()).actors.resident.hand, item);
      assert.equal((await objects())[item].id, initial[item].id);
      assert.notDeepEqual((await objects())[item].at, initial[item].slot);
      await action(type);
      const place = (await events()).at(-1);
      console.log(JSON.stringify(place));
      assert.equal(place?.ok, true, `${item} failed the place contact`);
      assert.ok(Math.abs(place.baseY - place.supportY) < .002);
      assert.equal((await snapshot()).actors.resident.hand, null);
      assert.deepEqual((await objects())[item], initial[item]);
    }
    await page.locator('[data-camera=room]').click();
    await action('stand');
    assert.equal(await stage.getAttribute('data-phase'), 'standing');
    assert.deepEqual((await snapshot()).seats, [null, null]);
  }

  const soloEvents = await events();
  if (!solo) {
    const initialDishes = await objects();
    await guest.click();
    await page.locator('#guest[aria-pressed=true]').waitFor({ timeout: 90000 });
    const [firstSeat, retry, blockedSeat, secondSeat] = await request(
      ['resident', 'approach', 0, 'seat-a'], ['resident', 'approach', 0, 'seat-a'],
      ['guest', 'approach', 0, 'seat-taken'], ['guest', 'approach', 1, 'seat-b']);
    assert.equal(firstSeat.ok, true);
    assert.deepEqual(retry, { ...firstSeat, duplicate: true });
    assert.deepEqual(blockedSeat, { ok: false, reason: 'seat-in-use' });
    assert.equal(secondSeat.ok, true);
    assert.deepEqual((await snapshot()).seats, ['resident', 'guest']);
    await waitForAll();
    assert.ok((await request(['resident', 'sit'], ['guest', 'sit'])).every((response) => response.ok));
    await waitForAll();
    assert.equal((await snapshot()).actors.guest.phase, 'seated');

    const [firstDish, blockedDish, independentDish] = await request(
      ['resident', 'take', '0:cup'], ['guest', 'take', '0:cup', 'dish-taken'], ['guest', 'take', '1:plate']);
    assert.equal(firstDish.ok, true);
    assert.deepEqual(blockedDish, { ok: false, reason: 'dish-in-use' });
    assert.equal(independentDish.ok, true);
    const reserved = await snapshot();
    assert.equal(reserved.dishes['0:cup'].pending, 'resident');
    assert.equal(reserved.dishes['1:plate'].pending, 'guest');
    assert.equal(reserved.dishes['0:cup'].holder, null);
    await waitForAll();
    assert.equal((await snapshot()).dishes['0:cup'].holder, 'resident');
    assert.equal((await snapshot()).dishes['1:plate'].holder, 'guest');
    assert.equal((await objects())['1:plate'].id, initialDishes['1:plate'].id);
    assert.deepEqual((await request(['guest', 'stand']))[0], { ok: false, reason: 'hand-busy' });
    await shot('two-residents');

    await guest.click();
    assert.equal((await snapshot()).seats[1], null);
    assert.deepEqual((await objects())['1:plate'], initialDishes['1:plate']);
    assert.equal((await snapshot()).dishes['0:cup'].holder, 'resident');
    await guest.click();
    await page.locator('#guest[aria-pressed=true]').waitFor({ timeout: 90000 });
    assert.deepEqual((await request(['guest', 'take', '1:plate', 'dish-taken']))[0], { ...blockedDish, duplicate: true });
    assert.ok((await request(['guest', 'approach', 1], ['resident', 'place', '0:cup'])).every((response) => response.ok));
    await waitForAll();
    assert.ok((await request(['guest', 'sit']))[0].ok);
    await waitForAll();
    assert.ok((await request(['guest', 'take', '1:plate']))[0].ok);
    assert.equal((await snapshot()).dishes['1:plate'].pending, 'guest');
    await guest.click();
    assert.equal((await snapshot()).seats[1], null);
    assert.equal((await snapshot()).actors.guest.pending, null);
    assert.deepEqual((await snapshot()).dishes['1:plate'], { pending: null, holder: null });
    await waitForAll();
    await action('stand');
    assert.deepEqual((await snapshot()).seats, [null, null]);
    assert.deepEqual(await objects(), initialDishes);
    console.log('PASS simultaneous seating, same-seat/dish denial, independent transfers, retry, hold interlock and guest leave/rejoin');
  }

  assert.deepEqual(errors, []);
  assert.deepEqual(remote, []);
  const motionEvents = await events();
  const contacts = motionEvents.filter((event) => 'contactError' in event);
  await writeFile(join(output, 'dining-rehearsal-proof.json'), `${JSON.stringify({ solo: soloEvents, dual: motionEvents.slice(soloEvents.length),
    maxIndexGapMm: Math.max(...contacts.map((event) => event.index)) * 1000,
    maxThumbGapMm: Math.max(...contacts.map((event) => event.thumb)) * 1000,
    maxSampledPenetrationMm: -Math.min(...contacts.map((event) => event.penetration)) * 1000,
    browserErrors: errors, remoteRequests: remote }, null, 2)}\n`, 'utf8');
  console.log('PASS both seats: walk, sit, grasp and place the same cup and plate, supported release, stand, offline');
  if (record) {
    const video = page.video();
    await page.close();
    await video.saveAs(join(output, 'dining-rehearsal.webm'));
    await video.delete();
  }
} finally {
  await browser.close();
}
