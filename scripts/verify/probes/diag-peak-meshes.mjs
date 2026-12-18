/** 查山顶视野里残留的深蓝色板和浅灰平面是什么。 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const scene = process.argv[2] || 'qiniangshan';
const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

await page.goto(`http://127.0.0.1:5200/?scene=${scene}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(4000);

// 传送到主峰两次
const peak = await page.evaluate(() => {
  let highest = -1e9;
  let at = null;
  window.__cityThreeScene?.traverse?.(object => {
    if (!object.name?.includes('terrain')) return;
    const position = object.geometry.getAttribute('position');
    for (let index = 0; index < position.count; index++) {
      const y = position.getY(index);
      if (y > highest) { highest = y; at = [position.getX(index), position.getZ(index)]; }
    }
  });
  return at ? { x: at[0], y: highest, z: at[1] } : null;
});
if (peak) {
  await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
  await page.waitForTimeout(8000);
  await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
  await page.waitForTimeout(3000);
}

// 列出所有 mesh 的 y 范围与颜色，找"低于玩家 100m 以上、跨度很大"的
const report = await page.evaluate(() => {
  const hero = window.__cityHeroPos?.();
  const out = [];
  window.__cityThreeScene?.traverse?.(object => {
    if (!object.isMesh || !object.geometry) return;
    const position = object.geometry.getAttribute('position');
    if (!position) return;
    const index = object.geometry.getIndex();
    const triangles = index ? index.count / 3 : position.count / 3;
    if (triangles < 2) return;
    // 世界包围盒
    object.geometry.computeBoundingBox();
    const box = object.geometry.boundingBox.clone();
    object.updateWorldMatrix(true, false);
    box.applyMatrix4(object.matrixWorld);
    const material = Array.isArray(object.material) ? object.material[0] : object.material;
    out.push({
      name: object.name || '(无名)',
      triangles: Math.round(triangles),
      minY: Math.round(box.min.y),
      maxY: Math.round(box.max.y),
      spanX: Math.round(box.max.x - box.min.x),
      spanZ: Math.round(box.max.z - box.min.z),
      color: material?.color ? `#${material.color.getHexString()}` : '—',
      visible: object.visible,
    });
  });
  return { hero, meshes: out.sort((a, b) => b.spanX - a.spanX).slice(0, 14) };
});

console.log('玩家:', JSON.stringify(report.hero));
console.log('\n按 X 跨度排序的 mesh:');
for (const mesh of report.meshes) {
  console.log(
    `  ${mesh.name.slice(0, 28).padEnd(30)} 三角${String(mesh.triangles).padStart(6)}` +
    ` y ${String(mesh.minY).padStart(5)}..${String(mesh.maxY).padStart(5)}` +
    ` 跨度 ${String(mesh.spanX).padStart(6)}×${String(mesh.spanZ).padStart(6)}` +
    ` ${mesh.color}`);
}

await browser.close();
