/**
 * 在浏览器里直接测：用页面里的地形顶点建 trimesh，看能否挡住一个球。
 *
 * 隔离问题：如果这个测试能挡住，说明 bake 路径有问题；
 * 如果挡不住，说明 trimesh 本身对这种几何无效。
 */
import { chromium } from 'playwright';

import { chromiumLaunchOptions } from '../../world/tools/chromium.mjs';

const browser = await chromium.launch(chromiumLaunchOptions({ headless: true }));
const page = await browser.newPage();
await page.goto('http://127.0.0.1:5200/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(4000);

const result = await page.evaluate(async () => {
  const RAPIER = await import('/node_modules/.vite/deps/@dimforge_rapier3d-compat.js')
    .then(module => module.default ?? module);
  await RAPIER.init();

  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });

  // 一个 100x100 的倾斜平面（两点高度不同），4 顶点 2 三角
  const vertices = new Float32Array([
    -50, 10, -50,
    50, 20, -50,
    -50, 30, 50,
    50, 40, 50,
  ]);
  const indices = new Uint32Array([0, 2, 1, 1, 2, 3]);
  world.createCollider(RAPIER.ColliderDesc.trimesh(vertices, indices));

  // 在中心上方丢一个球
  const body = world.createRigidBody(
    RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 100, 0));
  world.createCollider(RAPIER.ColliderDesc.ball(1), body);

  const trail = [];
  for (let step = 0; step < 200; step++) {
    world.step();
    if (step % 40 === 0) trail.push(Math.round(body.translation().y));
  }
  return { trail, finalY: Math.round(body.translation().y * 10) / 10 };
});

console.log('trimesh 落地测试:', JSON.stringify(result));

await browser.close();
