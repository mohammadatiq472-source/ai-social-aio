/** 缩小范围：先测最简单的 cuboid，确认 RAPIER 本身能用。 */
import RAPIER from '@dimforge/rapier3d-compat';

await RAPIER.init();
console.log('RAPIER 版本:', RAPIER.version?.() ?? '(无)');

// 1) cuboid 基线
try {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.createCollider(RAPIER.ColliderDesc.cuboid(10, 0.1, 10));
  world.step();
  console.log('OK   cuboid');
  world.free();
} catch (error) {
  console.log('FAIL cuboid →', String(error).slice(0, 150));
}

// 2) trimesh 基线
try {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  const vertices = new Float32Array([0, 0, 0, 10, 0, 0, 0, 0, 10]);
  const indices = new Uint32Array([0, 1, 2]);
  world.createCollider(RAPIER.ColliderDesc.trimesh(vertices, indices));
  world.step();
  console.log('OK   trimesh');
  world.free();
} catch (error) {
  console.log('FAIL trimesh →', String(error).slice(0, 150));
}

// 3) heightfield，换几种参数写法
const attempts = [
  ['Float32Array + Vector', () => {
    const heights = new Float32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    return RAPIER.ColliderDesc.heightfield(4, 4, heights, { x: 100, y: 1, z: 100 });
  }],
  ['scale 用 y=100', () => {
    const heights = new Float32Array(16).fill(0);
    return RAPIER.ColliderDesc.heightfield(4, 4, heights, { x: 100, y: 100, z: 100 });
  }],
  ['2x2 最小', () => {
    const heights = new Float32Array([0, 0, 0, 0]);
    return RAPIER.ColliderDesc.heightfield(2, 2, heights, { x: 10, y: 1, z: 10 });
  }],
];

for (const [label, make] of attempts) {
  try {
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    world.createCollider(make());
    world.step();
    console.log('OK   heightfield', label);
    world.free();
  } catch (error) {
    console.log('FAIL heightfield', label, '→', String(error).slice(0, 120));
  }
}
