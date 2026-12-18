/**
 * 验证：传送后，目标位置的瓦片有没有被 bake 碰撞。
 *
 * `collisionDistance` 默认 250m——只有玩家附近 250m 内的片才 bake。
 * 传送到主峰后，主峰那片应该在一个流式周期内被 bake。
 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto('http://127.0.0.1:5200/?scene=wutongshan', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(4000);

const before = await page.evaluate(() => ({
  collisionTiles: window.__worldDebug?.read?.().collisionTiles,
  lod0: window.__worldDebug?.read?.().lod0,
  hero: window.__cityHeroPos?.(),
}));
console.log('传送前:', JSON.stringify(before));

// 传送到主峰附近
await page.evaluate(() => window.__cityTeleport?.(16703.09, -4641.81));
for (const wait of [1000, 2000, 3000, 4000, 6000]) {
  await page.waitForTimeout(wait === 1000 ? 1000 : 1000);
  const state = await page.evaluate(() => ({
    collisionTiles: window.__worldDebug?.read?.().collisionTiles,
    lod0: window.__worldDebug?.read?.().lod0,
    hero: window.__cityHeroPos?.(),
  }));
  console.log(`${wait}ms:`, JSON.stringify(state));
}

await browser.close();
