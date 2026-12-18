/** 抓 [terrain] 日志，确认 bake 是否被调用。 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const terrainLogs = [];
page.on('console', message => {
  const text = message.text();
  if (text.includes('[terrain]')) terrainLogs.push(text);
});

await page.goto('http://127.0.0.1:5200/?scene=wutongshan', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(3000);

console.log('初始 [terrain] 日志:', terrainLogs.length);
for (const line of terrainLogs) console.log(' ', line);

await page.evaluate(() => window.__cityTeleport?.(16703.09, -4641.81));
await page.waitForTimeout(6000);

console.log('\n传送后 [terrain] 日志:', terrainLogs.length);
for (const line of terrainLogs) console.log(' ', line);

const debug = await page.evaluate(() => window.__worldDebug?.read?.() ?? {});
console.log('\ncollisionTiles:', debug.collisionTiles, 'lod0:', debug.lod0);

await browser.close();
