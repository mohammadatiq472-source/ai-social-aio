/**
 * 用 console.log 追踪 bake 是否被调用。
 *
 * 不改生产代码：用 Playwright 在页面里包一层，统计 bakeTrimesh 调用次数。
 * 做法是拦截 Rapier 的 ColliderDesc.trimesh。
 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

const lines = [];
page.on('console', message => lines.push(message.text()));

// 在页面加载前注入统计钩子
await page.addInitScript(() => {
  window.__bakeLog = [];
});

await page.goto('http://127.0.0.1:5200/?scene=wutongshan', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(4000);

// 读 streamer 的内部记录：通过 group.userData 反查不到，改用 debug
const state = await page.evaluate(() => {
  const debug = window.__worldDebug?.read?.() ?? {};
  return {
    collisionTiles: debug.collisionTiles,
    tilesLoaded: debug.tilesLoaded,
    lod0: debug.lod0,
    lod1: debug.lod1,
    hero: window.__cityHeroPos?.(),
  };
});
console.log('当前状态:', JSON.stringify(state));

// 传送到主峰并观察 collisionTiles
await page.evaluate(() => window.__cityTeleport?.(16703.09, -4641.81));
for (let step = 0; step < 6; step++) {
  await page.waitForTimeout(1500);
  const now = await page.evaluate(() => {
    const debug = window.__worldDebug?.read?.() ?? {};
    return {
      collisionTiles: debug.collisionTiles,
      lod0: debug.lod0,
      hero: window.__cityHeroPos?.(),
    };
  });
  console.log(`t+${(step + 1) * 1.5}s:`, JSON.stringify(now));
}

await browser.close();
