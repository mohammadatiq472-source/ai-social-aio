/**
 * 逐步定位：把角色放在几个精确位置，看哪个位置有碰撞。
 *
 * 2_2 片：x 15743..16767, z -5217..-4193，y 498..920
 * 3_2 片：x 16767..17791, z -5217..-4129，y 252..855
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

const points = [
  ['2_2 中心', 16255, -4705],
  ['2_2 主峰', 16575, -4577],
  ['2_2 边缘', 16600, -4600],
  ['3_2 中心', 17279, -4673],
  ['出生点', 18239, -2721],
];

for (const [label, x, z] of points) {
  await page.evaluate(([px, pz]) => window.__cityTeleport?.(px, pz), [x, z]);
  await page.waitForTimeout(5000);
  const state = await page.evaluate(() => ({
    hero: window.__cityHeroPos?.(),
    collisionTiles: window.__worldDebug?.read?.().collisionTiles,
  }));
  const y = state.hero?.y ?? NaN;
  console.log(
    label.padEnd(12) +
    `(${x}, ${z})`.padEnd(22) +
    `落地 y=${y.toFixed(1)}`.padStart(16) +
    `  碰撞片=${state.collisionTiles}` +
    (y > 50 ? '  ✅ 站在山上' : '  ❌ 掉下去'));
}

await browser.close();
