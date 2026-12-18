/** 查山顶视野里那片白：按 mesh 名称统计，不依赖 THREE 全局。 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

await page.goto('http://127.0.0.1:5200/?scene=wutongshan', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(4000);

const peak = await page.evaluate(() => {
  let highest = -1e9; let at = null;
  window.__cityThreeScene?.traverse?.(object => {
    if (!object.name?.includes('terrain')) return;
    const position = object.geometry.getAttribute('position');
    for (let index = 0; index < position.count; index++) {
      const y = position.getY(index);
      if (y > highest) { highest = y; at = [position.getX(index), position.getZ(index)]; }
    }
  });
  return at ? { x: at[0], z: at[1], y: highest } : null;
});
console.log('主峰:', JSON.stringify(peak));
if (peak) {
  await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
  await page.waitForTimeout(8000);
  await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
  await page.waitForTimeout(3000);
}

const report = await page.evaluate(() => {
  const scene = window.__cityThreeScene;
  const camera = window.__cityThreeCamera;
  const meshes = [];
  scene?.traverse?.(object => {
    if (!object.isMesh || !object.geometry) return;
    object.geometry.computeBoundingBox();
    const box = object.geometry.boundingBox.clone();
    object.updateWorldMatrix(true, false);
    box.applyMatrix4(object.matrixWorld);
    const material = Array.isArray(object.material) ? object.material[0] : object.material;
    meshes.push({
      name: object.name || '(无名)',
      visible: object.visible,
      minY: Math.round(box.min.y), maxY: Math.round(box.max.y),
      spanX: Math.round(box.max.x - box.min.x),
      color: material?.color ? '#' + material.color.getHexString() : '—',
      fog: material?.fog ?? null,
      vertexColors: material?.vertexColors ?? false,
    });
  });
  return {
    camera: camera ? [Math.round(camera.position.x), Math.round(camera.position.y), Math.round(camera.position.z)] : null,
    // 只看跨度 >1km 或 y 范围跨越大的（说明是地面/远景）
    big: meshes.filter(entry => entry.spanX > 900 || (entry.maxY - entry.minY) > 100),
  };
});

console.log('相机:', JSON.stringify(report.camera));
console.log('\n大件 mesh（跨度 >900m 或高差 >100m）:');
for (const mesh of report.big) {
  console.log(`  ${mesh.name.slice(0, 30).padEnd(32)} y ${String(mesh.minY).padStart(5)}..${String(mesh.maxY).padStart(5)}` +
    ` 跨度 ${String(mesh.spanX).padStart(6)}  ${mesh.color}  fog=${mesh.fog}  可见=${mesh.visible}`);
}

await browser.close();
