/**
 * 梧桐山关键视角：山脚 / 山腰 / 主峰 / 高空俯瞰。
 *
 * 用 `__cityFlyTo` 把角色搬到真实坐标，验证：
 * - 主峰高度（应 920m 左右）
 * - 山脊走向
 * - 从高处看整体轮廓
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const BASE = process.argv[2] || 'http://127.0.0.1:5200';
const OUT = 'tmp/world-shots';
mkdirSync(OUT, { recursive: true });

// 地形世界坐标（来自 index.json）：origin (13759, -7202)，跨度 6000m
const ORIGIN_X = 13759.09;
const ORIGIN_Z = -7201.81;
const SPAN = 6000;
const CENTER_X = ORIGIN_X + SPAN / 2;
const CENTER_Z = ORIGIN_Z + SPAN / 2;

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

// 采样地形高度（用页面里的地形数据算，不猜）
const probes = await page.evaluate(({ centerX, centerZ, originX, originZ }) => {
  const scene = window.__cityThreeScene;
  let terrainMesh = null;
  scene?.traverse?.(object => {
    if (object.name && object.name.includes('terrain')) terrainMesh = object;
  });
  const result = { found: !!terrainMesh, name: terrainMesh?.name ?? null };
  if (terrainMesh) {
    const position = terrainMesh.geometry.getAttribute('position');
    let highest = -1e9;
    let highestAt = null;
    for (let index = 0; index < position.count; index++) {
      const y = position.getY(index);
      if (y > highest) {
        highest = y;
        highestAt = [position.getX(index), position.getZ(index)];
      }
    }
    result.highest = Math.round(highest * 10) / 10;
    result.highestAt = highestAt;
    result.vertexCount = position.count;
  }
  return result;
}, { centerX: CENTER_X, centerZ: CENTER_Z, originX: ORIGIN_X, originZ: ORIGIN_Z });

console.log('地形网格:', JSON.stringify(probes));

const peakX = probes.highestAt ? probes.highestAt[0] : CENTER_X;
const peakZ = probes.highestAt ? probes.highestAt[1] : CENTER_Z;

// 视角 1：主峰顶（站在峰顶往下看）
await page.evaluate(({ x, y, z }) => window.__cityFlyTo?.({ x, y, z, yaw: 0, pitch: -0.35 }),
  { x: peakX, y: (probes.highest ?? 920) + 3, z: peakZ });
await page.waitForTimeout(2500);
await page.screenshot({ path: `${OUT}/wutong-peak.png` });
console.log('已拍 主峰顶');

// 视角 2：山腰（峰顶往南 800m，高度取一半）
await page.evaluate(({ x, y, z }) => window.__cityFlyTo?.({ x, y, z, yaw: 0, pitch: 0.15 }),
  { x: peakX, y: (probes.highest ?? 920) * 0.5 + 3, z: peakZ + 800 });
await page.waitForTimeout(2500);
await page.screenshot({ path: `${OUT}/wutong-mid.png` });
console.log('已拍 山腰');

// 视角 3：高空俯瞰（峰顶上方 600m，俯角大）
await page.evaluate(({ x, y, z }) => window.__cityFlyTo?.({ x, y, z, yaw: 0.6, pitch: -0.75 }),
  { x: peakX, y: (probes.highest ?? 920) + 600, z: peakZ + 1200 });
await page.waitForTimeout(2500);
await page.screenshot({ path: `${OUT}/wutong-aerial.png` });
console.log('已拍 高空');

const debug = await page.evaluate(() => window.__worldDebug?.read?.() ?? null);
console.log('渲染:', JSON.stringify({
  triangles: debug?.triangles, drawCalls: debug?.drawCalls, physicsSteps: debug?.physicsSteps,
}));
console.log('pageerror:', errors.length);

await browser.close();
