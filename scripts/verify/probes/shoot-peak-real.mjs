/**
 * 用真实主峰坐标（从地形数据算，不依赖已加载的 mesh）验证山顶视野。
 *
 * 之前诊断脚本遍历已加载 mesh 找最高点，结果找到 453m——
 * 因为主峰那片还没加载。必须从数据算。
 */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const SCENE = process.argv[2] || 'wutongshan';

// 从数据算真实主峰世界坐标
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
console.log(`主峰（数据）: ${peak.y.toFixed(1)}m at (${peak.x.toFixed(0)}, ${peak.z.toFixed(0)})`);

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto(`http://127.0.0.1:5200/?scene=${SCENE}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(4000);

// 传送两次：第一次那片刻还没加载
for (let attempt = 0; attempt < 2; attempt++) {
  await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
  await page.waitForTimeout(attempt === 0 ? 10000 : 5000);
}

const state = await page.evaluate(() => ({
  hero: window.__cityHeroPos?.(),
  debug: window.__worldDebug?.read?.(),
}));
console.log(`角色落地: y=${state.hero?.y?.toFixed(1)}（主峰 ${peak.y.toFixed(1)}，偏差 ${(state.hero?.y - peak.y).toFixed(1)}m）`);
console.log(`渲染: 三角 ${state.debug?.triangles} drawCall ${state.debug?.drawCalls} lod0 ${state.debug?.lod0}`);

await page.screenshot({ path: `tmp/world-shots/${SCENE}-peak-real.png` });
console.log(`截图: tmp/world-shots/${SCENE}-peak-real.png`);

await browser.close();
