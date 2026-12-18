/**
 * 诊断梧桐山场景为什么卡在 boot。
 *
 * 不猜：直接抓 console、network、页面 DOM 和 JS 状态。
 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const BASE = 'http://127.0.0.1:5200';
const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

const consoleLines = [];
const failures = [];
page.on('console', message => consoleLines.push(`[${message.type()}] ${message.text()}`));
page.on('pageerror', error => consoleLines.push(`[pageerror] ${error.message}`));
page.on('requestfailed', request =>
  failures.push(`${request.url()} — ${request.failure()?.errorText || '?'}`));
page.on('response', response => {
  if (response.status() >= 400) failures.push(`HTTP ${response.status()} ${response.url()}`);
});

await page.goto(`${BASE}/?scene=wutongshan`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(20000);

const state = await page.evaluate(() => {
  const boot = document.querySelector('#boot-loading');
  return {
    bootOn: boot?.dataset.on ?? null,
    bootText: (boot?.innerText || '').slice(0, 300),
    bodyText: (document.body?.innerText || '').slice(0, 500),
    hasWorldDebug: typeof window.__worldDebug !== 'undefined',
    worldDebug: window.__worldDebug?.read?.() ?? null,
    heroPos: window.__cityHeroPos?.() ?? null,
  };
});

console.log('=== 页面状态 ===');
console.log(JSON.stringify(state, null, 1).slice(0, 1600));

console.log('\n=== 失败请求 ===');
for (const line of failures.slice(0, 20)) console.log(' ', line);

console.log('\n=== 控制台（最后 25 条）===');
for (const line of consoleLines.slice(-25)) console.log(' ', line.slice(0, 220));

await page.screenshot({ path: 'tmp/world-shots/wutong-diag.png' });
console.log('\n诊断截图: tmp/world-shots/wutong-diag.png');

await browser.close();
