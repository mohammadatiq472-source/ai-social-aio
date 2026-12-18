/**
 * 梧桐山地形截图：打开 ?scene=wutongshan，等加载完成，从多个角度拍。
 *
 * 为什么要多角度：单一视角无法判断山形对不对。至少要拍到
 * 山脚仰视（看坡度）、山腰平视（看山脊线）、高处俯视（看整体轮廓）。
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const BASE = process.argv[2] || 'http://127.0.0.1:5200';
const OUT = 'tmp/world-shots';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', error => errors.push(String(error)));

await page.goto(`${BASE}/?scene=wutongshan`, { waitUntil: 'domcontentloaded' });

// 等 boot 结束（地形片加载 + 碰撞烘焙）
// 注意：waitForFunction 的第二个参数是 `arg`，`options` 在第三个——写错会静默用默认 30s。
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return boot && boot.dataset.on === 'false';
}, undefined, { timeout: 300000 });

await page.waitForTimeout(4000);

const stats = await page.evaluate(() => {
  const debug = window.__worldDebug?.read?.() || {};
  const hero = window.__cityHeroPos?.() || null;
  return { debug, hero };
});
console.log('状态:', JSON.stringify(stats));

await page.screenshot({ path: `${OUT}/wutong-day.png` });
console.log('已截图 day');

// 飞到高处俯视：直接改 hero 位置不可行，改用 debug 钩子（如果有）
const hasFly = await page.evaluate(() => typeof window.__cityFlyTo === 'function');
console.log('有飞行钩子:', hasFly);

await browser.close();
console.log('pageerror:', errors.length);
for (const error of errors.slice(0, 5)) console.log('  ', error.slice(0, 200));
