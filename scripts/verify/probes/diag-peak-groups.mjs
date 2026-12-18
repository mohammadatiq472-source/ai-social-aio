/** 查山顶视野里的白色方块是什么：horizon 远景体块还是别的东西。 */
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

// 传送到主峰（两次：第一次那片刻还没加载）
const peak = await page.evaluate(() => {
  const scene3 = window.__cityThreeScene;
  let highest = -1e9;
  let at = null;
  scene3?.traverse?.(object => {
    if (!object.name?.includes('terrain')) return;
    const position = object.geometry.getAttribute('position');
    for (let index = 0; index < position.count; index++) {
      const y = position.getY(index);
      if (y > highest) { highest = y; at = [position.getX(index), position.getZ(index)]; }
    }
  });
  return at ? { x: at[0], y: highest, z: at[1] } : null;
});
console.log('主峰:', JSON.stringify(peak));
if (peak) {
  await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
  await page.waitForTimeout(8000);
  await page.evaluate(([x, z]) => window.__cityTeleport?.(x, z), [peak.x, peak.z]);
  await page.waitForTimeout(3000);
}

// 列出所有 group，看哪个是 horizon
const groups = await page.evaluate(() => {
  const out = [];
  window.__cityThreeScene?.traverse?.(object => {
    if (object.isGroup && object.name) {
      let meshes = 0;
      object.traverse?.(child => { if (child.isMesh) meshes++; });
      out.push({ name: object.name, meshes, visible: object.visible });
    }
  });
  return out;
});
console.log('groups:');
for (const group of groups) {
  console.log(`  ${group.name.padEnd(24)} mesh=${String(group.meshes).padStart(3)} visible=${group.visible}`);
}

await browser.close();
