import { chromium } from 'playwright';
import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const url = process.argv[2] ?? 'http://127.0.0.1:5200/?scene=world';
const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const logs = [];
page.on('pageerror', e => logs.push('pageerror: ' + String(e)));
page.on('console', m => {
  if (m.type() === 'error') logs.push(`console.error: ${m.text().slice(0, 400)}`);
});
page.on('requestfailed', r => logs.push(`requestfailed: ${r.url().slice(-90)} ${r.failure()?.errorText}`));
page.on('response', r => {
  if (r.status() >= 400) logs.push(`HTTP ${r.status()}: ${r.url().slice(-100)}`);
});

await page.goto(url, { waitUntil: 'load', timeout: 120_000 });

for (const wait of [10, 20, 30, 30]) {
  await page.waitForTimeout(wait * 1000);
  const snapshot = await page.evaluate(() => {
    const pick = name => {
      const debug = window[name];
      if (!debug || typeof debug.read !== 'function') return null;
      try { return debug.read(); } catch (error) { return { error: String(error) }; }
    };
    const tile = pick('__tileDebug');
    const world = pick('__worldDebug');
    return {
      boot: (document.getElementById('boot')?.textContent ?? '').trim().slice(0, 60),
      hasCanvas: Boolean(document.querySelector('canvas')),
      tile: tile ? {
        tilesLoaded: tile.tilesLoaded, lod0: tile.lod0, lod1: tile.lod1,
        collisionTiles: tile.collisionTiles, loadsLastFrame: tile.loadsLastFrame,
        msLastFrame: tile.msLastFrame, error: tile.error,
      } : null,
      world: world ? {
        fps: world.fps, drawCalls: world.drawCalls, triangles: world.triangles,
        player: world.player ?? world.hero ?? null,
      } : null,
    };
  });
  console.log(JSON.stringify(snapshot));
}

console.log('=== 日志 ===');
console.log(logs.slice(0, 25).join('\n') || '（无错误）');
await page.screenshot({ path: 'tmp/world-verify/debug-boot.png' });
await browser.close();
