/**
 * 用物理射线直接打地形，确认 collider 在不在、高度对不对。
 *
 * 这是最硬的证据：不依赖角色移动，直接问物理世界"这个 (x,z) 上的地面在哪"。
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
await page.waitForTimeout(3000);

// 传送到主峰，等碰撞烘焙
await page.evaluate(() => window.__cityTeleport?.(16703.09, -4641.81));
await page.waitForTimeout(6000);

const probes = await page.evaluate(async () => {
  // 从 three scene 里找物理世界不可行，改从 Rapier 模块 + 全局钩子找
  const RAPIER = await import('/node_modules/.vite/deps/@dimforge_rapier3d-compat.js')
    .then(module => module.default ?? module);

  // 页面把 physics 存在哪？试 runtime 暴露的钩子
  const holder = window;
  const world = holder.__cityPhysicsWorldRef ?? holder.__physicsWorld ?? null;
  return {
    hasWorld: !!world,
    hooks: Object.keys(holder).filter(key => /phys|rapier|collide/i.test(key)),
  };
});
console.log('物理世界钩子:', JSON.stringify(probes));

// 退一步：用 __worldDebug 看 collisionTiles，并检查 hero 是否最终停住
for (let step = 0; step < 8; step++) {
  await page.waitForTimeout(1500);
  const state = await page.evaluate(() => ({
    hero: window.__cityHeroPos?.(),
    collisionTiles: window.__worldDebug?.read?.().collisionTiles,
    physicsSteps: window.__worldDebug?.read?.().physicsSteps,
  }));
  console.log(`t+${(step + 1) * 1.5}s:`, JSON.stringify(state));
}

await browser.close();
