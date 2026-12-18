// 世界尺度的收边层预算：直接调 buildHorizon 算，不需要浏览器。
//
// 为什么需要：合并世界的 bounds 是 128×78km，而 buildHorizon 的环带采样步长原本
// 写死 120m（5km 样区的取值）。世界尺度下会生成 7.3 万个远景盒子 / 88 万三角，
// 超 8 万预算 11 倍——浏览器实测停在加载画面。这个脚本把预算变成可复跑的断言。
import { buildHorizon, horizonFog } from '../src/render/horizon.ts';

const cases = [
  { name: 'futian', bounds: [-1029, -997, 1029, 997] },
  { name: 'nanshan', bounds: [-2764, -2764, 2764, 2764] },
  { name: 'nanshan-wide', bounds: [-4423, -4423, 4423, 4423] },
  { name: '15km 省域样区', bounds: [-7519, -7519, 7519, 7519] },
  { name: 'world 合并世界', bounds: [-79896, -72313, 48213, 5537] },
];

const TRIANGLE_BUDGET = 80_000;
let failed = 0;

for (const testCase of cases) {
  const layer = buildHorizon({
    bounds: testCase.bounds,
    buildings: [],
    water: undefined,
  }, 1, [24, 48, 80, 120]);
  const fog = horizonFog(testCase.bounds);
  const ok = layer.triangles <= TRIANGLE_BUDGET;
  if (!ok) failed += 1;
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${testCase.name.padEnd(18)}`
    + ` 三角=${String(layer.triangles).padStart(7)}`
    + ` drawCall=${layer.drawCalls}`
    + ` 块=${String(layer.blockCentroids.length).padStart(5)}`
    + ` fog near=${Math.round(fog.near)}m far=${Math.round(fog.far)}m`,
  );
  layer.dispose();
}

console.log(`\n预算 ${TRIANGLE_BUDGET} 三角；失败 ${failed} 个`);
process.exit(failed === 0 ? 0 : 1);
