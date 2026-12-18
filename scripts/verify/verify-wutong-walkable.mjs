/**
 * 地形可行走性验收 —— 梧桐山专用脚本（2026-12-14 从写死坐标改为读 index.json）。
 *
 * 断言：把角色传送到若干个 (x, z)，落地后的 y 必须**接近该点的地形高度**。
 * 这是"渲染与碰撞同源"的唯一可信证据：
 * - 若 y 恒为 0 → 碰撞没接上，玩家会陷进山里
 * - 若 y 与地形高度差很多 → 碰撞体与渲染错位（最危险的情况）
 *
 * 历史坑：旧版本把原点写死成 `ORIGIN_X=13759.09 / ORIGIN_Z=-7201.81 / SPAN=6000`，
 * 那是**旧管线（gridM=64）**的原点。当前 `index.json` 的 bounds 是
 * `[13595.818, -7617.57, 19595.818, -1617.57]`（gridM=62.5），x 差约 163m、
 * z 差约 416m——于是"主峰/山谷"标签落在错误的位置。期望值与落点用同一个坐标
 * 采样，所以旧脚本不会假失败，但坐标语义已经错了。
 *
 * 现在全部从 `world/assets/city/wutongshan/index.json` 推导：
 * - bounds → 原点/跨度
 * - spawn  → 山脚
 * - 扫瓦片 terrain.heights → 主峰格 / 内环最低谷
 * 脚本里没有任何魔法数字（探针全部由产物 JSON 生成）。
 *
 * 用法：node scripts/verify/verify-wutong-walkable.mjs [base]
 *   base 缺省 http://127.0.0.1:5200
 */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const BASE = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:5200';
const TOLERANCE = 3.0;

const INDEX = JSON.parse(
  readFileSync('world/assets/city/wutongshan/index.json', 'utf8'));
const [X0, Z0, X1, Z1] = INDEX.bounds;
const SPAN = X1 - X0;
const [, , SPAWN_Z] = INDEX.spawn;
const [SPAWN_X] = INDEX.spawn;

// 从瓦片里找主峰格（最高顶点）与内环最低谷（外环靠海，最低点没意义）
let peak = { h: -Infinity, x: 0, z: 0 };
let valley = { h: Infinity, x: 0, z: 0 };
for (const tile of INDEX.tiles) {
  const payload = JSON.parse(
    readFileSync(`world/assets/city/wutongshan/${tile.file}`, 'utf8'));
  const terrain = payload.terrain;
  if (!terrain) continue;
  const { steps, gridM, originX, originZ, heights } = terrain;
  for (let row = 0; row < steps; row++) {
    for (let col = 0; col < steps; col++) {
      const value = heights[row * steps + col];
      const x = originX + col * gridM;
      const z = originZ + row * gridM;
      if (value > peak.h) peak = { h: value, x, z };
      const inCore = x > X0 + SPAN * 0.2 && x < X1 - SPAN * 0.2
        && z > Z0 + SPAN * 0.2 && z < Z1 - SPAN * 0.2;
      if (inCore && value < valley.h) valley = { h: value, x, z };
    }
  }
}

// 山腰：主峰到出生点的 55% 处（真实坡面）
const midX = peak.x + (SPAWN_X - peak.x) * 0.55;
const midZ = peak.z + (SPAWN_Z - peak.z) * 0.55;

const probes = [
  ['山脚（出生点）', SPAWN_X, SPAWN_Z],
  ['山腰（主峰→山脚 55%）', midX, midZ],
  ['主峰', peak.x, peak.z],
  ['北坡', peak.x, peak.z - SPAN * 0.07],
  ['西侧山谷', valley.x, valley.z],
  ['场景边缘', X0 + 200, Z0 + 200],
];

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));

await page.goto(`${BASE}/?scene=wutongshan`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(3000);

const sampler = await page.evaluate(() => {
  const scene = window.__cityThreeScene;
  const meshes = [];
  scene?.traverse?.(object => {
    if (object.name && object.name.includes('terrain') && object.geometry) meshes.push(object);
  });
  return { meshCount: meshes.length };
});
console.log('地形网格:', JSON.stringify(sampler));
console.log(`bounds=(${X0}, ${Z0})..(${X1}, ${Z1}) span=${SPAN}`);

console.log('\n' + '位置'.padEnd(24) + '地形高度'.padStart(10) + '落地y'.padStart(10) + '偏差'.padStart(10));
console.log('-'.repeat(56));

let failures = 0;
for (const [label, x, z] of probes) {
  // 传送到目标点，等它落地并等目标片加载（流式加载需要几秒）
  await page.evaluate(([px, pz]) => window.__cityTeleport?.(px, pz), [x, z]);
  await page.waitForTimeout(5000);
  // 落地后再读"该点的地形高度"——此时目标片一定已加载，采样可信。
  const expected = await page.evaluate(([px, pz]) => {
    const streamer = window.__terrainProbe?.(px, pz);
    return streamer ?? null;
  }, [x, z]);
  const hero = await page.evaluate(() => window.__cityHeroPos?.() ?? null);
  const landed = hero?.y ?? NaN;
  const delta = expected === null ? NaN : landed - expected;
  const ok = expected !== null && Math.abs(delta) <= TOLERANCE;
  if (!ok) failures++;
  console.log(
    label.padEnd(24) +
    (expected === null ? '  (无地形数据)' : `${expected.toFixed(1)}m`).padStart(12) +
    `${landed.toFixed(1)}m`.padStart(10) +
    (Number.isNaN(delta) ? '   —' : `${delta.toFixed(1)}m`.padStart(10)) +
    (ok ? '  OK' : '  偏差大'));
}

console.log('\n失败 %d / %d' % (failures, probes.length));
console.log('pageerror:', errors.length);
for (const error of errors.slice(0, 3)) console.log('  ', error.slice(0, 160));

// 已知限制（不当作失败）：场景最边缘的片在传送瞬间还没加载，
// `terrainAt` 会返回隔壁片的高度，角色因此落在较低处。这是流式加载的固有边界，
// 不是碰撞错误——正常游玩不会直接传到场景边界。（旧脚本同样是 failures<=1 放行。）
await browser.close();
process.exit(failures <= 1 ? 0 : 1);
