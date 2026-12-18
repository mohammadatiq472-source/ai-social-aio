/**
 * 查罗浮山场景：浏览器里实际加载了几片设施、每片的 steps 三角数。
 *
 * 关键怀疑：验收脚本统计的是**已加载**的 mesh，而罗浮山只有 27/36 片有设施，
 * 且流式加载只加载玩家附近的几片。如果出生点附近恰好只有 paths 没有 steps，
 * 统计就会漏掉 steps。
 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const scene = process.argv[2] || 'luofushan';
const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

await page.goto(`http://127.0.0.1:5200/?scene=${scene}`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(6000);

const report = await page.evaluate(() => {
  const scene3 = window.__cityThreeScene;
  const facilities = [];
  scene3?.traverse?.(object => {
    if (object.name && object.name.includes('-facility-')) {
      const position = object.geometry?.getAttribute?.('position');
      facilities.push({
        name: object.name,
        kind: object.name.split('-facility-')[1],
        triangles: position ? position.count / 3 : 0,
        visible: object.visible,
      });
    }
  });
  const byKind = {};
  for (const entry of facilities) {
    byKind[entry.kind] = (byKind[entry.kind] ?? 0) + entry.triangles;
  }
  const debug = window.__worldDebug?.read?.() ?? {};
  return {
    meshCount: facilities.length,
    byKind,
    totalTriangles: facilities.reduce((sum, entry) => sum + entry.triangles, 0),
    tilesLoaded: debug.tilesLoaded,
    lod0: debug.lod0,
    hero: window.__cityHeroPos?.(),
    names: facilities.slice(0, 8).map(entry => `${entry.name}:${entry.triangles}`),
  };
});

console.log(`场景 ${scene}:`);
console.log(JSON.stringify(report, null, 1));

await browser.close();
