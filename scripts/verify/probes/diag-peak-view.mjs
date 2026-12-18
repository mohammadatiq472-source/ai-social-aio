/**
 * 山顶视野诊断：站在主峰时，地形到底加载了几片？
 *
 * 为什么需要：主峰截图看起来"山体半透明、能看到远处城市"。
 * 两个可能：(a) 材质/绕序错了导致背面剔除；(b) 地形片没加载完，
 * 视野里缺了一大块（流式加载的固有边界）。
 * 这个脚本把两者的判据分开：
 * - 数已加载 terrain mesh 的数量与覆盖范围 → 判断 (b)
 * - 数材质 side / 三角形绕序 → 判断 (a)
 */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5200';
const scene = process.argv[2] || 'wutongshan';

const index = JSON.parse(readFileSync(`world/assets/city/${scene}/index.json`, 'utf8'));
let peak = { h: -Infinity, x: index.spawn[0], z: index.spawn[2] };
for (const tile of index.tiles) {
  const payload = JSON.parse(readFileSync(`world/assets/city/${scene}/${tile.file}`, 'utf8'));
  const terrain = payload.terrain;
  if (!terrain) continue;
  const { steps, gridM, originX, originZ, heights } = terrain;
  for (let row = 0; row < steps; row++) {
    for (let col = 0; col < steps; col++) {
      const value = heights[row * steps + col];
      if (value > peak.h) peak = { h: value, x: originX + col * gridM, z: originZ + row * gridM };
    }
  }
}

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto(`${BASE}/?scene=${scene}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return boot && boot.dataset.on === 'false';
}, undefined, { timeout: 300000 });
await page.waitForTimeout(4000);

const atFoot = await page.evaluate(() => {
  const scene = window.__cityThreeScene;
  let count = 0;
  scene?.traverse?.(o => { if (o.name?.includes('terrain') && o.geometry) count++; });
  return { terrainMeshes: count, stats: window.__tileStats?.() ?? null };
});

await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
await page.waitForTimeout(8000);
await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
await page.waitForTimeout(8000);

const atPeak = await page.evaluate(() => {
  const scene = window.__cityThreeScene;
  const meshes = [];
  let totalTriangles = 0;
  const sides = {};
  scene?.traverse?.(o => {
    if (!o.name?.includes('terrain') || !o.geometry) return;
    const geometry = o.geometry;
    const position = geometry.getAttribute('position');
    const count = position ? position.count / 3 : 0;
    totalTriangles += count;
    const side = o.material?.side ?? -1;
    sides[side] = (sides[side] ?? 0) + 1;
    // 取包围盒看覆盖范围
    geometry.computeBoundingBox?.();
    const box = geometry.boundingBox;
    meshes.push({
      name: o.name, triangles: count,
      min: box ? [box.min.x, box.min.z] : null,
      max: box ? [box.max.x, box.max.z] : null,
      visible: o.visible,
    });
  });
  return {
    terrainMeshes: meshes.length, totalTriangles, sides,
    hero: window.__cityHeroPos?.() ?? null,
    stats: window.__tileStats?.() ?? null,
    // 视野里加载了多少片 vs 索引里总共多少片
    sample: meshes.slice(0, 4),
  };
});

console.log(`\n=== ${scene} ===`);
console.log('索引瓦片总数:', index.tiles.length);
console.log('山脚时 terrain mesh:', atFoot.terrainMeshes);
console.log('主峰时 terrain mesh:', atPeak.terrainMeshes, ' 三角:', atPeak.totalTriangles);
console.log('材质 side 分布（0=Front 1=Back 2=Double）:', JSON.stringify(atPeak.sides));
console.log('主峰 hero:', JSON.stringify(atPeak.hero), ' DEM 峰:', peak.h.toFixed(0), 'm');
console.log('瓦片统计:', JSON.stringify(atPeak.stats));
console.log('样例:', JSON.stringify(atPeak.sample, null, 1));

await browser.close();
