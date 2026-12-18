import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = require('@playwright/test');
const output = resolve(process.argv[2] ?? 'world/tmp/deepseek-greeting/quiet');
const url = pathToFileURL(join(output, 'index.html')).href;
const names = { nod: '点头', shake: '轻摇头', thinking: '嘴角旁思考', idle: '回到待机' };
const errors = [];
const remoteRequests = [];
const checks = {};
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-swiftshader'] });

async function open(viewport, hasTouch = false) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1, hasTouch });
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('request', request => {
    if (/^https?:/.test(request.url())) remoteRequests.push(request.url());
  });
  await page.route(/^https?:/, route => route.abort());
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: names.nod, exact: true }).waitFor({ timeout: 60_000 });
  return page;
}

try {
  const page = await open({ width: 1280, height: 720 });
  const button = id => page.getByRole('button', { name: names[id], exact: true });
  const snap = () => page.evaluate(() => window.__greetingTest.snapshot());
  const waitFor = (predicate, value) => page.waitForFunction(predicate, value, { timeout: 30_000 });
  const idle = () => waitFor(() => {
    const state = window.__greetingTest.snapshot();
    return state.phase === 'idle' && state.idleWeight > .999 &&
      state.waveWeight === 0 && Object.values(state.manual).every(action => action.weight === 0);
  });
  const pressed = async id => assert.equal(await button(id).getAttribute('aria-pressed'), 'true');
  const move = async (key, predicate, distance) => {
    await page.keyboard.down(key);
    try {
      await waitFor(predicate, distance);
    } finally {
      await page.keyboard.up(key);
    }
  };
  const closer = meters => window.__greetingTest.snapshot().distance < meters;
  const farther = meters => window.__greetingTest.snapshot().distance > meters;
  await idle();
  await pressed('idle');
  await move('w', closer, 2.17);
  await waitFor(() => window.__greetingTest.snapshot().phase === 'greeting');
  assert.equal((await snap()).count, 1);

  const angle = (a, b) => {
    const dot = Math.abs(a.reduce((sum, value, i) => sum + value * b[i], 0));
    return 2 * Math.acos(Math.min(1, dot)) * 180 / Math.PI;
  };
  const displacement = (a, b) => Math.hypot(...a.map((value, i) => value - b[i]));
  async function sampleFullMotion(id, start) {
    await start();
    await waitFor(name => window.__greetingTest.snapshot().phase === name, id);
    await pressed(id);
    const frames = await page.evaluate(name => new Promise((resolve, reject) => {
      const frames = [];
      const deadline = performance.now() + 15000;
      function capture(now) {
        if (now > deadline) return reject(Error(name + ' did not finish'));
        const state = window.__greetingTest.snapshot();
        if (state.phase !== name) return resolve(frames);
        if (state.manual[name].weight > .9999) frames.push(state);
        requestAnimationFrame(capture);
      }
      requestAnimationFrame(capture);
    }), id);
    assert.ok(frames.length > 20);
    const startFrame = frames[0];
    const peakHeadAngle = Math.max(...frames.map(frame => angle(frame.head, startFrame.head)));
    const peakArmMm = Math.max(...frames.flatMap(frame =>
      ['wrists', 'elbows'].flatMap(field =>
        frame[field].map((point, i) => displacement(point, startFrame[field][i]) * 1000))));
    const peakLeftHandY = Math.max(...frames.map(frame => frame.wrists[0][1]));
    if (id === 'thinking') assert.ok(peakLeftHandY > 1.50);
    else {
      assert.ok(peakHeadAngle > 6);
      assert.ok(peakArmMm < .1, `${id} arm drift ${peakArmMm} mm`);
      assert.ok(peakLeftHandY < 1.11);
    }
    await idle();
    await pressed('idle');
    assert.equal((await snap()).count, 1);
    checks[id] = { frames: frames.length, peakHeadAngle, peakArmMm, peakLeftHandY };
  }
  await sampleFullMotion('nod', () => button('nod').click());
  await sampleFullMotion('shake', () => button('shake').press('Space'));
  await sampleFullMotion('thinking', () => button('thinking').click());

  await button('thinking').click();
  await waitFor(() => {
    const state = window.__greetingTest.snapshot();
    return state.manual.thinking.time >= 2.95 && state.handHeight > 1.50;
  });
  await page.screenshot({ path: join(output, 'actions-thinking.png') });
  // A second choice can interrupt an action in progress or an unfinished blend.
  await button('shake').click();
  await button('nod').click();
  await waitFor(() => {
    const state = window.__greetingTest.snapshot();
    return state.phase === 'nod' && state.manual.nod.weight > .999 &&
      state.manual.thinking.weight === 0 && state.manual.shake.weight === 0 && state.handHeight < 1.11;
  });
  await button('idle').click();
  await idle();
  assert.equal((await snap()).count, 1);
  await page.screenshot({ path: join(output, 'actions-panel.png') });
  checks.rapidSwitchAndReturn = true;

  await move('s', farther, 3.64);
  await waitFor(() => window.__greetingTest.snapshot().armed);
  checks.rearmed = (await snap()).distance;
  await move('ArrowUp', closer, 2.17);
  await waitFor(() => {
    const state = window.__greetingTest.snapshot();
    return state.phase === 'greeting' && state.count === 2 &&
      state.waveTime > 1.2 && state.handHeight < 1.11;
  });
  await idle();
  checks.proximityCount = (await snap()).count;
  assert.equal(checks.proximityCount, 2);
  await page.close();

  const mobile = await open({ width: 390, height: 740 }, true);
  const bounds = await mobile.getByRole('group', { name: '切换动作' }).locator('button').evaluateAll(buttons =>
    buttons.map(button => {
      const { x, right, bottom, width, height } = button.getBoundingClientRect();
      return { x, right, bottom, width, height };
    }));
  assert.equal(bounds.length, 4);
  assert.ok(bounds.every(box => box.x >= 0 && box.right <= 390 && box.bottom <= 740 &&
    box.width >= 40 && box.height >= 40));
  await mobile.getByRole('button', { name: names.nod, exact: true }).tap({ timeout: 5000 });
  await mobile.waitForFunction(() => window.__greetingTest.snapshot().phase === 'nod');
  await mobile.screenshot({ path: join(output, 'actions-mobile.png') });
  await mobile.close();
  checks.narrowLayout = { bounds, activated: 'nod' };
  assert.deepEqual(errors, []);
  assert.deepEqual(remoteRequests, []);
} finally {
  await browser.close();
}

const report = { checks, errors, remoteRequests };
await writeFile(join(output, 'actions-proof.json'), JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
