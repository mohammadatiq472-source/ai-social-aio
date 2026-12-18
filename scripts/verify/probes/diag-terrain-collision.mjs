/**
 * 查地形碰撞到底有没有 bake。
 *
 * 直接读 streamer 内部状态，不猜。
 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const BASE = 'http://127.0.0.1:5200';
const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

await page.goto(`${BASE}/?scene=wutongshan`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const boot = document.querySelector('#boot-loading');
  return !boot || boot.dataset.on === 'false';
}, undefined, { timeout: 240000 });
await page.waitForTimeout(4000);

const report = await page.evaluate(() => {
  const scene = window.__cityThreeScene;
  const terrainMeshes = [];
  scene?.traverse?.(object => {
    if (object.name && object.name.includes('terrain')) terrainMeshes.push(object.name);
  });

  // 找 city runtime（通过 group 的 userData）
  let cityGroup = null;
  scene?.traverse?.(object => {
    if (object.userData?.mode === 'tiles') cityGroup = object;
  });

  const debug = window.__worldDebug?.read?.() ?? {};
  return {
    terrainMeshCount: terrainMeshes.length,
    terrainNames: terrainMeshes.slice(0, 6),
    cityGroupFound: !!cityGroup,
    collisionTiles: debug.collisionTiles ?? null,
    tilesLoaded: debug.tilesLoaded ?? null,
    lod0: debug.lod0 ?? null,
    hero: window.__cityHeroPos?.() ?? null,
  };
});

console.log(JSON.stringify(report, null, 1));

// 直接查物理世界里的 collider 数量
const physics = await page.evaluate(() => {
  const holder = window;
  const world = holder.__cityPhysicsWorld ?? null;
  if (!world) return { error: '没有暴露物理世界' };
  return { colliders: world.colliders?.len?.() ?? null };
});
console.log('物理:', JSON.stringify(physics));

await browser.close();
