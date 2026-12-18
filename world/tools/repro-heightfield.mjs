/**
 * 最小复现：Rapier heightfield 在什么参数下会 panic。
 *
 * 逐个变体试，找出触发 "RuntimeError: unreachable" 的那个。
 */
import RAPIER from '@dimforge/rapier3d-compat';

await RAPIER.init();

const variants = [
  {
    label: '17x17, scale(1024,1,1024), 高度 0-920',
    steps: 17, scale: { x: 1024, y: 1, z: 1024 }, maxHeight: 920,
  },
  {
    label: '17x17, scale(1024,920,1024), 高度归一化 0-1',
    steps: 17, scale: { x: 1024, y: 920, z: 1024 }, maxHeight: 1,
  },
  {
    label: '17x17, scale(1024,1,1024), 全 0',
    steps: 17, scale: { x: 1024, y: 1, z: 1024 }, maxHeight: 0,
  },
  {
    label: '4x4, scale(192,1,192), 高度 0-920',
    steps: 4, scale: { x: 192, y: 1, z: 192 }, maxHeight: 920,
  },
];

for (const variant of variants) {
  const { steps, scale, maxHeight } = variant;
  const heights = new Float32Array(steps * steps);
  for (let index = 0; index < heights.length; index++) {
    heights[index] = (index / (heights.length - 1)) * maxHeight;
  }
  try {
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const desc = RAPIER.ColliderDesc.heightfield(steps, steps, heights, scale);
    world.createCollider(desc);
    // 跑一步，确认真的能算
    world.step();
    console.log('OK  ', variant.label);
    world.free();
  } catch (error) {
    console.log('FAIL', variant.label, '→', String(error).slice(0, 120));
  }
}
