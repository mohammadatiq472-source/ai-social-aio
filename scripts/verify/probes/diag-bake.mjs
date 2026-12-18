/**
 * 查地形碰撞为什么没生效：直接读物理世界里的 collider 形状类型。
 *
 * 思路：出生点附近的地形片应该已经 bake。如果物理世界里没有 trimesh 形状，
 * 说明 bake 没被调用；如果有但玩家仍掉下去，说明坐标错了。
 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const consoleLines = [];
page.on('console', message => consoleLines.push(`[${message.type()}] ${message.text()}`));

await page.goto('http://127.0.0.1:5200/?scene=wutongshan', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(5000);

const report = await page.evaluate(() => {
  const debug = window.__worldDebug?.read?.() ?? {};
  // 找物理世界：从 three scene 拿不到，试几个可能的挂点
  const candidates = ['__cityPhysics', '__cityPhysicsWorld', '__physics', '__cityWorld'];
  const found = {};
  for (const name of candidates) found[name] = typeof window[name];
  return {
    collisionTiles: debug.collisionTiles,
    tilesLoaded: debug.tilesLoaded,
    lod0: debug.lod0,
    hero: window.__cityHeroPos?.(),
    physicsHooks: found,
  };
});
console.log(JSON.stringify(report, null, 1));

console.log('\n=== 控制台（含 terrain/碰撞相关）===');
const relevant = consoleLines.filter(line =>
  /terrain|collision|bake|瓦片|地形/i.test(line));
for (const line of relevant.slice(0, 15)) console.log(' ', line.slice(0, 200));
if (!relevant.length) {
  console.log(' （无相关日志）最后 10 条:');
  for (const line of consoleLines.slice(-10)) console.log('  ', line.slice(0, 160));
}

await browser.close();
