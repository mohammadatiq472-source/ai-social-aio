/**
 * 决定性实验：trimesh 在"离原点 16km"的坐标下还能不能挡住球？
 *
 * 背景：建筑碰撞用**片本地坐标**（±500m）+ collider translation；
 * 地形碰撞直接用**世界坐标**（x≈16703）。如果 Rapier 的 trimesh
 * 在大坐标下 BVH 退化，就会表现为"collider 存在但挡不住"。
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

  function dropTest(offsetX, offsetZ, label) {
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    // 4x4 网格地形，64m 间距，高度 800m 左右（模拟真实地形）
    const steps = 4;
    const grid = 64;
    const vertices = [];
    for (let row = 0; row < steps; row++) {
      for (let col = 0; col < steps; col++) {
        vertices.push(
          offsetX + col * grid,
          800 + (row + col) * 5,
          offsetZ + row * grid);
      }
    }
    const indices = [];
    for (let row = 0; row < steps - 1; row++) {
      for (let col = 0; col < steps - 1; col++) {
        const a = row * steps + col;
        indices.push(a, a + steps, a + 1, a + 1, a + steps, a + steps + 1);
      }
    }
    world.createCollider(RAPIER.ColliderDesc.trimesh(
      new Float32Array(vertices), new Uint32Array(indices)));

    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(offsetX + 96, 900, offsetZ + 96));
    world.createCollider(RAPIER.ColliderDesc.ball(1), body);

    for (let step = 0; step < 300; step++) world.step();
    const finalY = body.translation().y;
    world.free();
    return { label, finalY: Math.round(finalY * 10) / 10, landed: finalY > 700 };
  }

  return [
    dropTest(0, 0, '原点附近'),
    dropTest(16703, -4641, '真实地形坐标（16km 外）'),
    dropTest(100000, -100000, '100km 外'),
  ];
});

console.log('结果:');
for (const line of result) {
  console.log(` ${line.label.padEnd(26)} 落地 y=${String(line.finalY).padStart(8)}  ${line.landed ? '挡住了' : '穿下去了'}`);
}

await browser.close();
