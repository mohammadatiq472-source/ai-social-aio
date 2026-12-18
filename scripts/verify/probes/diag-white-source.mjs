/** 找出山顶截图里那片白的真实来源：逐个 mesh 算屏幕投影，看哪个覆盖了画面下半部。 */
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

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto(`http://127.0.0.1:5200/?scene=${SCENE}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(4000);

for (let attempt = 0; attempt < 2; attempt++) {
  await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
  await page.waitForTimeout(attempt === 0 ? 10000 : 4000);
}

// 用"山腰看主峰"的相机
await page.evaluate(([x, y, z]) => {
  window.__cityFlyTo?.({ x, y: y * 0.35 + 40, z: z + 1600, yaw: 0, pitch: 0.06 });
}, [peak.x, peak.y, peak.z]);
await page.waitForTimeout(2500);

const report = await page.evaluate(() => {
  const scene = window.__cityThreeScene;
  const camera = window.__cityThreeCamera;
  const out = { camera: [Math.round(camera.position.x), Math.round(camera.position.y), Math.round(camera.position.z)], meshes: [] };

  scene?.traverse?.(object => {
    if (!object.isMesh || !object.visible || !object.geometry) return;
    object.geometry.computeBoundingSphere();
    const sphere = object.geometry.boundingSphere.clone();
    object.updateWorldMatrix(true, false);
    sphere.applyMatrix4(object.matrixWorld);
    // 相机到球心距离，减去半径 = 最近距离
    const dx = sphere.center.x - camera.position.x;
    const dy = sphere.center.y - camera.position.y;
    const dz = sphere.center.z - camera.position.z;
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz) - sphere.radius;
    const material = Array.isArray(object.material) ? object.material[0] : object.material;
    out.meshes.push({
      name: object.name || '(无名)',
      nearDistance: Math.round(distance),
      centerY: Math.round(sphere.center.y),
      radius: Math.round(sphere.radius),
      color: material?.color ? '#' + material.color.getHexString() : '—',
      vertexColors: material?.vertexColors ?? false,
    });
  });
  // 最近的 10 个
  out.meshes.sort((a, b) => a.nearDistance - b.nearDistance);
  out.meshes = out.meshes.slice(0, 10);
  return out;
});

console.log('相机:', JSON.stringify(report.camera));
console.log('\n最近的 mesh:');
for (const mesh of report.meshes) {
  console.log(`  ${mesh.name.slice(0, 28).padEnd(30)} 近距 ${String(mesh.nearDistance).padStart(6)}m` +
    ` 中心y ${String(mesh.centerY).padStart(5)} 半径 ${String(mesh.radius).padStart(5)}` +
    ` ${mesh.color} vc=${mesh.vertexColors}`);
}

await browser.close();
