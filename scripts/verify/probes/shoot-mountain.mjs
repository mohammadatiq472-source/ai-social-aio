/**
 * 山地景区截图：每座山从"山脚仰视 + 主峰俯视"两个机位拍，肉眼验收。
 *
 * 为什么必须截图：`verify-mountain-facilities.mjs` 能证明"几何存在且贴地"，
 * 但证明不了"看起来像登山道"。石阶密到糊成一片、护栏插进山体、
 * 亭子比例失真——这些都只有看图能发现。
 *
 * 机位：
 * - `foot`：出生点平视（看步道从脚下往上延伸）
 * - `peak`：主峰俯瞰（看整个步道网络 + 石阶分布）
 *
 * 用法：node scripts/verify/shoot-mountain.mjs [scene] [base]
 */
import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5200';
const OUT = 'tmp/world-shots';
mkdirSync(OUT, { recursive: true });

const SCENES = ['wutongshan', 'luofushan', 'baiyunshan', 'qiniangshan',
  'danxiashan', 'xiqueshan', 'fenghuangshan'];

/** 从瓦片里找主峰坐标（最高顶点）。 */
function peakOf(scene) {
  const index = JSON.parse(readFileSync(`world/assets/city/${scene}/index.json`, 'utf8'));
  let best = { h: -Infinity, x: index.spawn[0], z: index.spawn[2] };
  for (const tile of index.tiles) {
    const payload = JSON.parse(readFileSync(`world/assets/city/${scene}/${tile.file}`, 'utf8'));
    const terrain = payload.terrain;
    if (!terrain) continue;
    const { steps, gridM, originX, originZ, heights } = terrain;
    for (let row = 0; row < steps; row++) {
      for (let col = 0; col < steps; col++) {
        const value = heights[row * steps + col];
        if (value > best.h) best = { h: value, x: originX + col * gridM, z: originZ + row * gridM };
      }
    }
  }
  return best;
}

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const only = process.argv[2];
const scenes = only ? [only] : SCENES;

for (const scene of scenes) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.goto(`${BASE}/?scene=${scene}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const boot = document.querySelector('#boot-loading');
    return boot && boot.dataset.on === 'false';
  }, undefined, { timeout: 300000 });
  await page.waitForTimeout(5000);

  // 山脚：出生点，先拍
  await page.screenshot({ path: `${OUT}/${scene}-foot.png` });
  const foot = await page.evaluate(() => window.__cityHeroPos?.() ?? null);

  // 主峰：传送后拍。
  //
  // **必须传送两次**：第一次传送到主峰时，主峰那片还没加载，
  // `teleportHero` 里 `terrainHeightAt` 返回 null → 退回"出生点高度"（16.7m），
  // 角色被放进山体内部后往下掉（实测 y=4.1，相机在地形下面，截图全灰）。
  // 等 8 秒让流式加载把主峰片建好、碰撞烘焙完，再传一次就落在真实山顶。
  const peak = peakOf(scene);
  await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
  await page.waitForTimeout(8000);
  await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
  await page.waitForTimeout(8000);
  await page.screenshot({ path: `${OUT}/${scene}-peak.png` });
  const onPeak = await page.evaluate(() => window.__cityHeroPos?.() ?? null);
  // 落在山顶的判据：与 DEM 最高点相差 15m 内（相机抖动 + 角色胶囊半径）
  const landedOk = onPeak !== null && Math.abs(onPeak.y - peak.h) <= 15;

  console.log(
    `${scene.padEnd(14)} 山脚 y=${foot?.y?.toFixed(1) ?? '?'}  主峰 y=${onPeak?.y?.toFixed(1) ?? '?'}` +
    `（DEM ${peak.h.toFixed(0)}m）${landedOk ? ' 落在山顶' : ' !! 没落在山顶'}` +
    `  pageerror ${errors.length}`);
  await page.close();
}
await browser.close();
console.log(`\n截图目录: ${OUT}/<scene>-foot.png / <scene>-peak.png`);
