/**
 * 在**浏览器**里测 heightfield：Node 里 panic 不代表浏览器也 panic。
 *
 * 为什么必须分开测：rapier3d-compat 的 WASM 在 Node 与浏览器用不同的
 * 初始化路径（fetch vs fs 读 wasm）。Node 里的 "unreachable" 可能只是
 * 测试环境问题，真实运行在浏览器里是好的。
 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const BASE = 'http://127.0.0.1:5200';
const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage();
page.on('pageerror', error => console.log('[pageerror]', error.message.slice(0, 200)));

await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });

const result = await page.evaluate(async () => {
  // 用页面已经加载好的 rapier 模块（dev server 能解析裸模块名）
  const RAPIER = await import('/node_modules/.vite/deps/@dimforge_rapier3d-compat.js')
    .then(module => module.default ?? module)
    .catch(() => null);
  if (!RAPIER) return { error: 'import 失败' };
  await RAPIER.init();

  const report = {};
  try {
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    world.createCollider(RAPIER.ColliderDesc.cuboid(10, 0.1, 10));
    world.step();
    report.cuboid = 'OK';
    world.free();
  } catch (error) {
    report.cuboid = String(error).slice(0, 100);
  }

  try {
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const heights = new Float32Array(16).fill(0);
    world.createCollider(RAPIER.ColliderDesc.heightfield(4, 4, heights, { x: 100, y: 1, z: 100 }));
    world.step();
    report.heightfield = 'OK';
    world.free();
  } catch (error) {
    report.heightfield = String(error).slice(0, 100);
  }
  return report;
});

console.log('浏览器内结果:', JSON.stringify(result, null, 1));
await browser.close();
