/** 查地形顶点的实际颜色：确认色带归一化有没有生效。 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const SCENE = process.argv[2] || 'wutongshan';
const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

await page.goto(`http://127.0.0.1:5200/?scene=${SCENE}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(5000);

const report = await page.evaluate(() => {
  const scene = window.__cityThreeScene;
  const samples = [];
  let terrainCount = 0;
  scene?.traverse?.(object => {
    if (!object.name?.includes('terrain') || !object.geometry) return;
    terrainCount++;
    const position = object.geometry.getAttribute('position');
    const color = object.geometry.getAttribute('color');
    if (!position || !color) {
      samples.push({ name: object.name, error: '没有 color 属性' });
      return;
    }
    // 取最高点和最低点各一个，看颜色
    let hi = -1e9, hiIndex = 0, lo = 1e9, loIndex = 0;
    for (let i = 0; i < position.count; i++) {
      const y = position.getY(i);
      if (y > hi) { hi = y; hiIndex = i; }
      if (y < lo) { lo = y; loIndex = i; }
    }
    samples.push({
      name: object.name,
      vertexCount: position.count,
      hasColor: true,
      highest: { y: Math.round(hi), rgb: [color.getX(hiIndex), color.getY(hiIndex), color.getZ(hiIndex)].map(v => Math.round(v * 255)) },
      lowest: { y: Math.round(lo), rgb: [color.getX(loIndex), color.getY(loIndex), color.getZ(loIndex)].map(v => Math.round(v * 255)) },
    });
  });
  return { terrainCount, samples: samples.slice(0, 8) };
});

console.log(`地形 mesh: ${report.terrainCount} 个`);
for (const sample of report.samples) {
  if (sample.error) { console.log(`  ${sample.name}: ${sample.error}`); continue; }
  console.log(`  ${sample.name}: 顶点 ${sample.vertexCount}`);
  console.log(`    最高 ${sample.highest.y}m → RGB(${sample.highest.rgb.join(',')})`);
  console.log(`    最低 ${sample.lowest.y}m → RGB(${sample.lowest.rgb.join(',')})`);
}

await browser.close();
