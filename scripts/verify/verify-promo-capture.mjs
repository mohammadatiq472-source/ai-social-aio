import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { captureShot, ffmpeg, runFfmpeg } from '../../promo/capture/capture.mjs';

const root = fileURLToPath(new URL('../../tmp/promo-capture/', import.meta.url));
const fixture = `
  <style>body { margin: 0 } canvas { width: 100vw; height: 100vh }
  #world-scenes { position: absolute; inset: 0; background: red; pointer-events: none }</style>
  <canvas width="320" height="180"></canvas><div id="world-scenes"></div><button>Start</button>
  <script>
    const canvas = document.querySelector('canvas');
    const ctx = canvas.getContext('2d');
    let pc = 0;
    let ticks = 0;
    let key = false;
    let timeout = false;
    const interval = setInterval(() => { ticks++; }, 20);
    document.querySelector('button').addEventListener('click', () => {
      document.querySelector('button').remove();
      setTimeout(() => { timeout = true }, 40);
    });
    addEventListener('keydown', event => { key = event.key === 'ArrowRight' });
    requestAnimationFrame(function draw(time) {
      if (time !== performance.now() || Math.floor(time) !== Date.now() - performance.timeOrigin) {
        throw Error('Capture clocks disagree');
      }
      if (pc++ === 4 && (!key || !timeout || ticks < 4)) throw Error('An action or timer did not advance');
      if (pc === 5) clearInterval(interval);
      ctx.fillStyle = '#224466';
      ctx.fillRect(0, 0, 320, 180);
      ctx.fillStyle = '#ee9944';
      ctx.fillRect(Math.floor(time / 3) % 270, 50 + ticks, 50, 60);
      requestAnimationFrame(draw);
    });
  </script>`;

function verifyFrames(meta, { fps, frames, width, height }) {
  assert.equal(meta.fps, fps);
  assert.equal(meta.width, width);
  assert.equal(meta.height, height);
  assert.equal(meta.frames.length, frames);
  assert.deepEqual(meta.pageErrors, []);
  for (let i = 0; i < frames; i++) {
    const frame = meta.frames[i];
    assert(frame.hud.matched > 0);
    assert.equal(frame.hud.visible, 0);
    if (i > 0) {
      assert(Math.abs(frame.timeMs - meta.frames[i - 1].timeMs - 1000 / fps) < 1e-9);
      assert.notEqual(frame.sha256, meta.frames[i - 1].sha256, `Repeated frame ${i + 1}`);
    }
  }
}

async function pixelDifference(a, b) {
  const [left, right] = await Promise.all([sharp(a).raw().toBuffer(), sharp(b).raw().toBuffer()]);
  assert.equal(left.length, right.length);
  let total = 0;
  for (let i = 0; i < left.length; i++) total += Math.abs(left[i] - right[i]);
  return total / left.length / 255;
}

function verifyEncoded(clip, meta) {
  const info = spawnSync(ffmpeg, ['-v', 'error', '-xerror', '-i', clip, '-map', '0:v:0',
    '-c:v', 'rawvideo', '-f', 'framemd5', '-'], { encoding: 'utf8' });
  if (info.error) throw info.error;
  assert.equal(info.status, 0, info.stderr);
  assert.match(info.stdout, new RegExp(`#tb 0: 1/${meta.fps}\\b`));
  assert.match(info.stdout, new RegExp(`#dimensions 0: ${meta.width}x${meta.height}\\b`));
  assert.equal(info.stdout.split('\n').filter(line => /^0,/.test(line)).length, meta.frames.length);
}

await mkdir(root, { recursive: true });
const scratch = await mkdtemp(join(root, '.verify-'));
try {
  const shot = {
    name: 'determinism',
    url: 'data:text/html,' + encodeURIComponent(fixture),
    fps: 24, frames: 8, width: 320, height: 180, warmupSeconds: .125, hideHud: true,
    actions: [
      { type: 'click', selector: 'button' },
      { type: 'press', key: 'ArrowRight' },
      { type: 'evaluate', script: 'document.body.dataset.checked = "true"' },
    ],
  };
  const first = await captureShot(shot, { root: join(scratch, 'first') });
  const second = await captureShot(shot, { root: join(scratch, 'second') });
  verifyFrames(first.metadata, shot);
  verifyFrames(second.metadata, shot);
  const diffs = [];
  for (const name of ['frame-0001.png', 'frame-0008.png']) {
    const diff = await pixelDifference(join(first.dir, name), join(second.dir, name));
    assert(diff <= .001, `${name} pixel delta ${diff} exceeds 0.1%`);
    diffs.push(diff);
  }
  verifyEncoded(join(first.dir, shot.name + '.mp4'), first.metadata);
  const large = await captureShot({
    name: 'scale-4k', url: 'data:text/html,<body style="background:orange">',
    fps: 24, frames: 1, width: 3840, height: 2160, deviceScaleFactor: 2,
  }, { root: scratch });
  verifyEncoded(join(large.dir, 'scale-4k.mp4'), large.metadata);
  console.log(`PASS: 24 fps fixed clock, nonrepeating PNGs, zero pageerrors, HUD hidden, 4K DPR 2, start/end pixel deltas ${diffs.join('/')}`);
} finally {
  await rm(scratch, { recursive: true, force: true });
}

if (process.argv.includes('--samples')) {
  const repeatArg = process.argv.find(arg => arg.startsWith('--compare-dir='));
  const repeatRoot = repeatArg?.slice('--compare-dir='.length);
  for (const name of ['szbay-sunset', 'xiaoxi-street']) {
    const shot = JSON.parse(await readFile(new URL(`../../promo/capture/shots/${name}.json`, import.meta.url), 'utf8'));
    const dir = join(root, name);
    const meta = JSON.parse(await readFile(join(dir, 'capture.json'), 'utf8'));
    verifyFrames(meta, shot);
    if (repeatRoot) {
      const repeatDir = join(repeatRoot, name);
      const repeated = JSON.parse(await readFile(join(repeatDir, 'capture.json'), 'utf8'));
      verifyFrames(repeated, shot);
      for (const frame of [1, shot.frames]) {
        const png = `frame-${String(frame).padStart(4, '0')}.png`;
        const diff = await pixelDifference(join(dir, png), join(repeatDir, png));
        assert(diff <= .0025, `${name} ${png} pixel delta ${diff} exceeds 0.25%`);
        console.log(`PASS: ${name} ${png} mean pixel delta ${(diff * 100).toFixed(6)}%`);
      }
    }
    const clip = join(dir, name + '.mp4');
    verifyEncoded(clip, meta);
    const picks = Array.from({ length: 6 }, (_, i) => Math.round(i * (shot.frames - 1) / 5));
    const select = picks.map(index => `eq(n\\,${index})`).join('+');
    runFfmpeg(['-y', '-i', clip, '-vf', `select=${select},scale=960:540,tile=3x2:padding=8:margin=8`,
      '-frames:v', '1', '-update', '1', join(dir, 'contact-sheet.png')]);
    await writeFile(join(dir, 'contact-sheet-frames.json'), JSON.stringify(picks.map(i => i + 1)) + '\n');
    console.log(`PASS: ${name}, ${shot.frames} frames at ${shot.fps} fps, contact sheet frames ${picks.map(i => i + 1)}`);
  }
}
