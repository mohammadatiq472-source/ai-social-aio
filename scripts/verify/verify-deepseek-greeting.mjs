import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { ENTER_DISTANCE, RESET_DISTANCE } from '../../world/rooms/deepseek-greeting/greeting.mjs';

const require = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = require('@playwright/test');
const output = resolve(process.argv[2] ?? 'world/tmp/deepseek-greeting');
const ffmpeg = process.argv[3] ?? 'D:/CodexTools/ffmpeg-full/package/ffmpeg.exe';
const checks = {};
const frames = [];
const errors = [];
const remoteRequests = [];
await mkdir(output, { recursive: true });
const browser = await chromium.launch({channel: 'chrome', args: ['--enable-unsafe-swiftshader']});
try {
  const page = await browser.newPage({viewport:{width:1280,height:720},deviceScaleFactor:1});
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('request', request => {
    if (/^https?:/.test(request.url())) remoteRequests.push(request.url());
  });
  await page.route(/^https?:/, route => route.abort());
  await page.goto(pathToFileURL(join(output, 'index.html')).href, {waitUntil:'domcontentloaded'});
  try {
    await page.waitForFunction(() => window.__greetingTest?.snapshot().grounded, null, {timeout:60_000});
  } catch (error) {
    throw new Error(`${error.message}\n${errors.join('\n')}`);
  }
  const snapshot = () => page.evaluate(() => window.__greetingTest.snapshot());
  const waitFor = (predicate, value) => page.waitForFunction(predicate, value, {timeout:30_000});
  checks.initial = await snapshot();
  assert.equal(checks.initial.count, 0);
  assert.ok(checks.initial.armed && checks.initial.distance > RESET_DISTANCE && checks.initial.trackCount === 56);

  const cdp = await page.context().newCDPSession(page);
  cdp.on('Page.screencastFrame', ({data,metadata,sessionId}) => {
    frames.push({timestamp:metadata.timestamp, bytes:Buffer.from(data,'base64')});
    void cdp.send('Page.screencastFrameAck',{sessionId}).catch(() => {});
  });
  await cdp.send('Page.startScreencast',{format:'jpeg',quality:87,maxWidth:1280,maxHeight:720,everyNthFrame:1});
  await page.waitForTimeout(600);

  async function move(key, stop, meters) {
    await page.keyboard.down(key);
    try {
      await waitFor(stop, meters);
    } finally {
      await page.keyboard.up(key);
    }
  }
  const closer = meters => window.__greetingTest.snapshot().distance <= meters;
  const farther = meters => window.__greetingTest.snapshot().distance >= meters;
  const handRaised = count => {
    const s = window.__greetingTest.snapshot();
    return s.count === count && s.phase === 'greeting' && s.handHeight > 1.31 && s.waveWeight > .98;
  };
  const backToIdle = count => {
    const s = window.__greetingTest.snapshot();
    return s.count === count && s.phase === 'idle' && s.idleWeight > .99 && s.waveWeight < .01;
  };

  await move('w', closer, 2.03);
  await waitFor(handRaised, 1);
  checks.firstWave = await snapshot();
  await page.screenshot({path:join(output,'wave.png')});
  await waitFor(backToIdle, 1);
  checks.firstIdle = await snapshot();
  await waitFor(seconds => window.__greetingTest.snapshot().seconds >= seconds, checks.firstIdle.seconds + 2.1);
  checks.stayedNear = await snapshot();
  assert.ok(checks.stayedNear.distance <= ENTER_DISTANCE && !checks.stayedNear.armed);
  assert.equal(checks.stayedNear.count, 1);
  assert.equal(checks.stayedNear.phase, 'idle');
  assert.ok(Math.abs(checks.stayedNear.idleTime - checks.firstIdle.idleTime) > 1);
  assert.ok(Math.hypot(...checks.stayedNear.position.map((n,i) => n - checks.firstIdle.position[i])) < .005);

  await move('s', farther, 2.91);
  checks.betweenLines = await snapshot();
  assert.equal(checks.betweenLines.armed, false);
  await move('s', farther, 3.62);
  checks.left = await snapshot();
  assert.ok(checks.left.armed && checks.left.count === 1);
  await page.waitForTimeout(550);
  await move('ArrowUp', closer, 2.03);
  await waitFor(handRaised, 2);
  checks.secondWave = await snapshot();
  await waitFor(backToIdle, 2);
  checks.secondIdle = await snapshot();
  await page.waitForTimeout(800);
  await cdp.send('Page.stopScreencast');
  await cdp.detach();
  assert.deepEqual(errors, []);
  assert.deepEqual(remoteRequests, []);
} finally {
  await browser.close();
}

// Re-sample the real browser recording at 30 fps while preserving elapsed time.
const recorded = frames.filter(frame => Number.isFinite(frame.timestamp)).sort((a,b) => a.timestamp - b.timestamp);
assert.ok(recorded.length > 90, `Screencast only yielded ${recorded.length} frames`);
const fps = 30;
const start = recorded[0].timestamp;
const duration = recorded.at(-1).timestamp - start;
assert.ok(duration > 18 && duration < 37, `Unexpected recording duration: ${duration}s`);
const count = Math.floor(duration * fps) + 1;
function* videoFrames() {
  let source = 0;
  for (let frame = 0; frame < count; frame++) {
    const timestamp = start + frame / fps;
    while (recorded[source + 1]?.timestamp <= timestamp) source++;
    yield recorded[source].bytes;
  }
}
const video = join(output, 'DeepSeek-greeting-gameplay.mp4');
const encoder = spawn(ffmpeg, ['-hide_banner','-loglevel','error','-nostdin','-y','-f','image2pipe',
  '-framerate',String(fps),'-vcodec','mjpeg','-i','pipe:0','-an','-c:v','libx264','-crf','17',
  '-pix_fmt','yuv420p','-movflags','+faststart',video], {stdio:['pipe','ignore','inherit'],windowsHide:true});
const finished = once(encoder,'exit');
await pipeline(Readable.from(videoFrames()),encoder.stdin);
const [code] = await finished;
assert.equal(code,0);
const decoded = execFileSync(ffmpeg, ['-hide_banner','-loglevel','error','-xerror','-i',video,'-an','-f','framemd5','-'],
  {encoding:'utf8',windowsHide:true}).split(/\r?\n/).filter(line => /^0,/.test(line)).length;
assert.equal(decoded,count);
const report = {checks,errors,remoteRequests,video:{browserFrames:recorded.length,decodedFrames:decoded,fps,seconds:decoded/fps}};
await writeFile(join(output,'greeting-gameplay-proof.json'),JSON.stringify(report,null,2),'utf8');
console.log(JSON.stringify(report,null,2));
