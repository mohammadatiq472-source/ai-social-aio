/**
 * 山顶视野截图（正确版）：必须先开 isOverview 再 flyTo。
 *
 * 坑（2026-12-08 实测）：`__cityFlyTo` 只设一次飞行状态，
 * 下一帧如果 `city.isOverview` 是 false 就退出飞行、相机被拉回角色身边。
 * 这就是"传 y=363 实际到 890"的原因——我的坐标从没生效过。
 */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const SCENE = process.argv[2] || 'wutongshan';
const sceneDir = `world/assets/city/${SCENE}`;
const index = JSON.parse(readFileSync(`${sceneDir}/index.json`, 'utf8'));

let peak = { y: -1e9 };
for (const tile of index.tiles) {
  const payload = JSON.parse(readFileSync(`${sceneDir}/${tile.file}`, 'utf8'));
  const terrain = payload.terrain;
  if (!terrain) continue;
  const { steps, gridM, originX, originZ, heights } = terrain;
  for (let i = 0; i < heights.length; i++) {
    if (heights[i] > peak.y) {
      peak = { x: originX + (i % steps) * gridM, z: originZ + Math.floor(i / steps) * gridM, y: heights[i] };
    }
  }
}
console.log(`主峰: ${peak.y.toFixed(1)}m at (${peak.x.toFixed(0)}, ${peak.z.toFixed(0)})`);

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto(`http://127.0.0.1:5200/?scene=${SCENE}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(4000);

// 角色站到峰顶，触发周边瓦片加载
for (let attempt = 0; attempt < 2; attempt++) {
  await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
  await page.waitForTimeout(attempt === 0 ? 12000 : 6000);
}
console.log(`角色落地: ${(await page.evaluate(() => window.__cityHeroPos?.()))?.y?.toFixed(1)}m`);

async function shoot(label, pose) {
  // 关键：先开鸟瞰（否则 flyTo 下一帧被退出）
  await page.evaluate(() => {
    // 导航面板的「鸟瞰」按钮：用 keydown 模拟更可靠（内部逻辑走同一条路）
    const buttons = [...document.querySelectorAll('button')];
    const overview = buttons.find(b => /鸟瞰|返回步行/.test(b.textContent || ''));
    if (overview && /鸟瞰/.test(overview.textContent || '')) overview.click();
  });
  await page.waitForTimeout(600);

  await page.evaluate((p) => window.__cityFlyTo?.(p), pose);
  await page.waitForTimeout(2000);

  const actual = await page.evaluate(() => {
    const camera = window.__cityThreeCamera;
    return camera ? [Math.round(camera.position.x), Math.round(camera.position.y), Math.round(camera.position.z)] : null;
  });
  await page.screenshot({ path: `tmp/world-shots/${SCENE}-${label}.png` });
  console.log(`${label}: 目标 ${JSON.stringify([pose.x, pose.y, pose.z].map(Math.round))} → 实际 ${JSON.stringify(actual)}`);
}

// A：3km 外、略高于峰顶看主峰
await shoot('v-far', { x: peak.x, y: peak.y + 150, z: peak.z + 3000, yaw: 0, pitch: -0.06 });
// B：峰顶上方 700m 俯瞰
await shoot('v-top', { x: peak.x, y: peak.y + 700, z: peak.z + 300, yaw: 0, pitch: -0.55 });
// C：山脚 1.5km 外仰视
await shoot('v-foot', { x: peak.x, y: 80, z: peak.z + 1500, yaw: 0, pitch: 0.12 });

await browser.close();
