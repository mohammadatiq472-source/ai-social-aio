/**
 * 山顶视野：用 __cityFlyTo 调相机俯角，看真实的整座山。
 *
 * 为什么不用 __cityTeleport：它只移动角色，相机跟随角色但俯角是默认的（略仰），
 * 站在峰顶会看到"天空 + 悬浮的步道底面"，看不出山。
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
      const row = Math.floor(i / steps);
      const col = i % steps;
      peak = { x: originX + col * gridM, z: originZ + row * gridM, y: heights[i] };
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

// 先让角色站到峰顶（这样地形片加载、碰撞就位）
for (let attempt = 0; attempt < 2; attempt++) {
  await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
  await page.waitForTimeout(attempt === 0 ? 10000 : 4000);
}
const landed = await page.evaluate(() => window.__cityHeroPos?.());
console.log(`角色落地: ${landed?.y?.toFixed(1)}m`);

// 视角 A：站在峰顶，俯角 -0.45（往下看山坡）
await page.evaluate(([x, y, z]) => {
  window.__cityFlyTo?.({ x, y: y + 8, z, yaw: 0.8, pitch: -0.45 });
}, [peak.x, peak.y, peak.z]);
await page.waitForTimeout(2500);
await page.screenshot({ path: `tmp/world-shots/${SCENE}-peak-down.png` });
console.log('已拍 峰顶俯视');

// 视角 B：峰顶上方 300m，俯角 -0.6（看整座山轮廓）
await page.evaluate(([x, y, z]) => {
  window.__cityFlyTo?.({ x, y: y + 300, z: z + 900, yaw: 0, pitch: -0.6 });
}, [peak.x, peak.y, peak.z]);
await page.waitForTimeout(2500);
await page.screenshot({ path: `tmp/world-shots/${SCENE}-peak-wide.png` });
console.log('已拍 高空俯瞰');

// 视角 C：山腰看主峰（最能看出"这是座山"）
await page.evaluate(([x, y, z]) => {
  window.__cityFlyTo?.({ x, y: y * 0.35 + 40, z: z + 1600, yaw: 0, pitch: 0.06 });
}, [peak.x, peak.y, peak.z]);
await page.waitForTimeout(2500);
await page.screenshot({ path: `tmp/world-shots/${SCENE}-peak-fromfoot.png` });
console.log('已拍 山腰看主峰');

const debug = await page.evaluate(() => window.__worldDebug?.read?.());
console.log(`渲染: 三角 ${debug?.triangles} drawCall ${debug?.drawCalls}`);

await browser.close();
