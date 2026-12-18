/** 最小验证：__cityFlyTo 到底有没有把角色搬走。 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto('http://127.0.0.1:5200/?scene=wutongshan', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(3000);

const before = await page.evaluate(() => window.__cityHeroPos?.());
console.log('传送前:', JSON.stringify(before));

// 传送到主峰上方 5m
await page.evaluate(() => window.__cityFlyTo?.({ x: 16703.09, y: 902, z: -4641.81 }));
await page.waitForTimeout(300);
const immediately = await page.evaluate(() => window.__cityHeroPos?.());
console.log('传送后 0.3s:', JSON.stringify(immediately));

await page.waitForTimeout(2000);
const after = await page.evaluate(() => window.__cityHeroPos?.());
console.log('传送后 2.3s:', JSON.stringify(after));

// 查 __cityFlyTo 的实现来源
const source = await page.evaluate(() => String(window.__cityFlyTo).slice(0, 300));
console.log('__cityFlyTo 实现:', source);

await browser.close();
