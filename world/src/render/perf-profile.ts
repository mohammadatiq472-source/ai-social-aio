/**
 * 性能档位（2026-11-24）：把「桌面高配 / 移动」两套预算写成单一事实源。
 *
 * 为什么单独一份：旧预算（一栋楼几百三角、全场 10 万级）是移动端安全值，
 * 会把桌面显卡（RTX 30 系 / ≥8GB 显存）浪费掉；kit 资产、街区编译器与验收脚本
 * 都读这里，避免"文档写一套、测试写另一套"。
 *
 * 判据不是"理论峰值"，而是**本项目实测的瓶颈**：drawCall 与阴影贴图比裸三角更贵。
 */
export interface PerfBudget {
  /** 单栋普通楼 LOD0 三角上限。 */
  buildingTriangles: number;
  /** 地标 / bespoke 单件三角上限。 */
  heroTriangles: number;
  /** 一个 1km 街块 LOD0 三角上限。 */
  blockTriangles: number;
  /** 单场景 LOD0 三角上限（不含 LOD1 / 远景层）。 */
  sceneTriangles: number;
  /** 单场景 drawCall 上限（合并后）。 */
  drawCalls: number;
  /** 阴影贴图边长。 */
  shadowMapSize: number;
  /** 纹理显存上限（MB，估算）。 */
  textureMb: number;
}

export const DESKTOP_BUDGET: PerfBudget = {
  // RTX 3060（12GB）/ 3060 Ti（8GB）实测口径：几何不是瓶颈，drawCall 与带宽是。
  buildingTriangles: 12_000,
  heroTriangles: 400_000,
  blockTriangles: 250_000,
  sceneTriangles: 12_000_000,
  drawCalls: 600,
  shadowMapSize: 4096,
  textureMb: 4_096,
} as const;

export const MOBILE_BUDGET: PerfBudget = {
  buildingTriangles: 300,
  heroTriangles: 8_000,
  blockTriangles: 6_000,
  sceneTriangles: 180_000,
  drawCalls: 90,
  shadowMapSize: 512,
  textureMb: 384,
} as const;

export type PerfTier = 'desktop' | 'mobile';

export function budgetFor(tier: PerfTier): PerfBudget {
  return tier === 'desktop' ? DESKTOP_BUDGET : MOBILE_BUDGET;
}