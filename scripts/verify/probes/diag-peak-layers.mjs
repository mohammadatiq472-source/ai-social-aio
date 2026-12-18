/**
 * 山顶视野诊断 v2：列出场景里所有可见图层及其高度范围，找出"天上的绿线"是什么。
 *
 * v1 的结论：主峰时 18 片地形已加载（36 片里的 18 片，合理——视锥 + 流式半径），
 * 材质 side=0（FrontSide）。所以"看得穿"不是背面剔除。
 * 那截图里悬在天空的深绿色折线网就是别的图层，这个脚本把它揪出来。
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
await page.waitForTimeout(3000);
await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
await page.waitForTimeout(8000);
await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
await page.waitForTimeout(8000);

const layers = await page.evaluate(() => {
  const root = window.__cityThreeScene;
  const hero = window.__cityHeroPos?.() ?? null;
  const rows = [];
  // 只看直接挂在 scene 下的顶层组（city 的所有图层都在里面）
  root?.children?.forEach(child => {
    if (!child.name) return;
    let triangles = 0;
    let meshes = 0;
    let minY = Infinity;
    let maxY = -Infinity;
    child.traverse?.(object => {
      if (!object.isMesh || !object.geometry) return;
      const geometry = object.geometry;
      const position = geometry.getAttribute('position');
      if (!position) return;
      meshes++;
      // 索引几何：三角形数看 index；非索引：position.count/3
      const count = geometry.index ? geometry.index.count / 3 : position.count / 3;
      triangles += count;
      for (let i = 0; i < position.count; i += Math.max(1, Math.floor(position.count / 50))) {
        const y = position.getY(i) + (object.parent?.position?.y ?? 0);
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    });
    if (!meshes) return;
    rows.push({
      name: child.name, meshes, triangles: Math.round(triangles),
      minY: Number.isFinite(minY) ? Math.round(minY) : null,
      maxY: Number.isFinite(maxY) ? Math.round(maxY) : null,
    });
  });
  return { hero, rows };
});

console.log(`\n=== ${scene} 主峰视野图层 ===`);
console.log('hero:', JSON.stringify(layers.hero), ' DEM 峰:', peak.h.toFixed(0));
console.log('%-28s %5s %9s %9s %9s', '图层', 'mesh', '三角', 'minY', 'maxY');
for (const row of layers.rows) {
  console.log(
    row.name.padEnd(28) + String(row.meshes).padStart(5) +
    String(row.triangles).padStart(9) + String(row.minY).padStart(9) + String(row.maxY).padStart(9));
}

await browser.close();
