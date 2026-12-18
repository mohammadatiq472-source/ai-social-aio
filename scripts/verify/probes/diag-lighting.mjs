/** 采样渲染像素，对比顶点色与最终像素，判断是否光照过曝。 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });

await page.goto('http://127.0.0.1:5200/?scene=luofushan', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(5000);

const report = await page.evaluate(() => {
  const renderer = window.__cityThreeRenderer;
  const scene = window.__cityThreeScene;
  const out = {};

  // 光照配置
  const lights = [];
  scene?.traverse?.(object => {
    if (!object.isLight) return;
    lights.push({
      type: object.type,
      intensity: object.intensity,
      color: object.color ? '#' + object.color.getHexString() : '—',
      position: [Math.round(object.position.x), Math.round(object.position.y), Math.round(object.position.z)],
    });
  });
  out.lights = lights;

  // 渲染器配置
  out.renderer = {
    toneMapping: renderer?.toneMapping,
    toneMappingExposure: renderer?.toneMappingExposure,
    outputColorSpace: renderer?.outputColorSpace,
  };

  // 地形材质的实际参数
  let terrainMaterial = null;
  scene?.traverse?.(object => {
    if (terrainMaterial || !object.name?.includes('terrain')) return;
    terrainMaterial = Array.isArray(object.material) ? object.material[0] : object.material;
  });
  if (terrainMaterial) {
    out.material = {
      type: terrainMaterial.type,
      roughness: terrainMaterial.roughness,
      metalness: terrainMaterial.metalness,
      emissiveIntensity: terrainMaterial.emissiveIntensity,
      color: '#' + terrainMaterial.color.getHexString(),
      vertexColors: terrainMaterial.vertexColors,
    };
  }
  return out;
});

console.log('光照:');
for (const light of report.lights) {
  console.log(`  ${light.type.padEnd(16)} 强度 ${String(light.intensity).padStart(6)}  ${light.color}  pos ${JSON.stringify(light.position)}`);
}
console.log('\n渲染器:', JSON.stringify(report.renderer));
console.log('地形材质:', JSON.stringify(report.material));

await browser.close();
