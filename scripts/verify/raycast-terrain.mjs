/**
 * 用 Rapier 射线直接问物理世界：主峰位置的碰撞面在哪。
 *
 * 这是最终裁决：如果射线打不到东西，说明 collider 不在物理世界里；
 * 如果打到了但高度不对，说明坐标错了。
 *
 * 做法：从页面里拿到 CityScene 的 physics.world（通过遍历内部引用不可行），
 * 改用 main.ts 暴露的调试钩子——如果没有，就临时加一个。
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

await page.evaluate(() => window.__cityTeleport?.(16703.09, -4641.81));
await page.waitForTimeout(6000);

// 从 three scene 的 userData 或全局找物理世界
const info = await page.evaluate(() => {
  const out = { keys: [], colliderInfo: null };
  for (const key of Object.keys(window)) {
    if (/phys|city|world|debug/i.test(key)) out.keys.push(key);
  }
  // 尝试通过 CityScene 的 debug 对象
  const debug = window.__worldDebug?.read?.() ?? {};
  out.debug = {
    collisionTiles: debug.collisionTiles,
    hero: window.__cityHeroPos?.(),
  };
  return out;
});
console.log(JSON.stringify(info, null, 1));

await browser.close();
