/**
 * 街道设施的三角预算合同（2026-11-25 初版；2026-11-26 T-034 起代码几何已迁到 Blender kit）。
 *
 * 几何现在来自注册表 `world/assets/city/kit/street/<id>/vN.glb`（`props/instances.ts` 经
 * `kit-gltf.ts` 加载），本文件不再生成任何几何，只保留**预算表**给门禁用：
 * `meshes.test.ts` 读 `registry.json`，校验每个 street 模块的 `triangles` 不超过这里的上限。
 *
 * 为什么保留：预算写在这里是"任务的硬指标"（120/160/120/100/80），不依赖某次导出的数字，
 * 换 Blender 脚本时这张表不变，测试会挡住"越导越粗"的回归。
 */

/** 街道设施种类（= registry 的 street 模块 id）。 */
export type PropMeshKind = 'lamp' | 'pole' | 'bin' | 'hydrant' | 'bench';

/** 每种设施三角数上限（任务给定，T-015 原值）。 */
export const PROP_TRIANGLE_BUDGET: Record<PropMeshKind, number> = {
  lamp: 120,
  pole: 160,
  bin: 120,
  hydrant: 100,
  bench: 80,
};