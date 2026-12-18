/**
 * 屋顶 kit（组件化 3/3，2026-11-24）：让**每一栋够大的楼**都有可读的屋顶设备。
 *
 * 现状：`roofGeometry` 只给 >60m 的楼加 1–3 个设备盒，低层楼顶是一块平盖。
 * 本层按 hash 从 5 类模块里挑 1–3 件：水箱、楼梯间、空调机组、广告牌、太阳能板。
 * 全部贴屋顶、沿建筑外轮廓的局部方向摆放（轴对齐即可，屋顶是水平的），
 * 整城或每片合并 1 个 mesh；只在 LOD0；不碰撞。预算 1,500,000。
 */
import type * as THREE from 'three';
import type { CityBuilding, CityData, Point2 } from './data';
import { builderGeometry, emptyGeometry, pushBox, type RoofBuilder } from './mesh-builder';
import { stableHash } from './materials';
import type { KitPlacement } from './kit-instances';

export const ROOF_KIT = {
  minHeight: 3,
  minArea: 40,
  /** 每栋最多几件（小楼顶放不下更多）。 */
  maxPerBuilding: 3,
  triangleBudget: 4_000_000,
} as const;

const COLORS = {
  tank: [0.62, 0.63, 0.62] as const,
  stair: [0.55, 0.56, 0.57] as const,
  ac: [0.42, 0.44, 0.46] as const,
  sign: [0.78, 0.58, 0.30] as const,
  solar: [0.22, 0.30, 0.38] as const,
};

export interface RoofKitStats {
  buildings: number;
  /** 满足高度/占地门槛的楼（覆盖率分母）。 */
  eligible: number;
  modules: number;
  triangles: number;
}

function area(rings: readonly Point2[][]): number {
  const ringArea = (ring: readonly Point2[]): number => {
    let sum = 0;
    for (let i = 0; i < ring.length; i++) {
      const [x0, z0] = ring[i]!;
      const [x1, z1] = ring[(i + 1) % ring.length]!;
      sum += x0 * z1 - x1 * z0;
    }
    return Math.abs(sum) / 2;
  };
  return ringArea(rings[0] ?? []) - rings.slice(1).reduce((sum, ring) => sum + ringArea(ring), 0);
}

function boxOf(rings: readonly Point2[][]): { cx: number; cz: number; width: number; depth: number } {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, z] of rings[0] ?? []) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
  }
  return { cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2, width: maxX - minX, depth: maxZ - minZ };
}

function addRoofModules(out: RoofBuilder, building: CityBuilding, stats: RoofKitStats): void {
  const box = boxOf(building.rings);
  const usableWidth = Math.max(2, box.width - 3);
  const usableDepth = Math.max(2, box.depth - 3);
  const hash = stableHash(`${building.id}#roofkit`);
  const count = 1 + (hash % ROOF_KIT.maxPerBuilding);
  const top = building.height;
  for (let index = 0; index < count; index++) {
    const seed = stableHash(`${building.id}#rk${index}`);
    const variant = seed % 5;
    // 在屋顶可用范围里放（靠边一点，避免全挤中心）。
    const fx = ((seed >> 6) & 0xff) / 0xff, fz = ((seed >> 14) & 0xff) / 0xff;
    const x = box.cx - usableWidth / 2 + fx * usableWidth;
    const z = box.cz - usableDepth / 2 + fz * usableDepth;
    if (variant === 0) {
      // 水箱：1.8×1.8×1.2，四角支腿由 0.15m 的底座近似
      pushBox(out, x, top + 0.15, z, 2.0, 0.3, 2.0, COLORS.tank);
      pushBox(out, x, top + 0.9, z, 1.8, 1.2, 1.8, COLORS.tank);
    } else if (variant === 1) {
      // 楼梯间：3×2.6×2.8，带一圈门檐线
      pushBox(out, x, top + 1.4, z, 3.0, 2.8, 2.6, COLORS.stair);
      pushBox(out, x, top + 2.9, z, 3.3, 0.22, 2.9, COLORS.ac);
    } else if (variant === 2) {
      // 空调机组：三台并排
      for (let unit = 0; unit < 3; unit++) {
        const offset = (unit - 1) * 1.4;
        pushBox(out, x + offset, top + 0.45, z, 1.2, 0.9, 1.6, COLORS.ac);
      }
    } else if (variant === 3) {
      // 广告牌/楼名框：面向最近的边（简化为沿 X 的板 + 两根支撑）
      const plateWidth = Math.min(6, usableWidth);
      pushBox(out, x, top + 2.4, z, plateWidth, 1.6, 0.18, COLORS.sign);
      pushBox(out, x - plateWidth / 2 + 0.3, top + 0.8, z, 0.14, 1.6, 0.14, COLORS.ac);
      pushBox(out, x + plateWidth / 2 - 0.3, top + 0.8, z, 0.14, 1.6, 0.14, COLORS.ac);
    } else {
      // 太阳能板：两排倾斜板（用三块薄盒近似倾角）
      for (let row = 0; row < 2; row++) {
        const zz = z + (row - 0.5) * 2.2;
        pushBox(out, x, top + 0.35 + row * 0.25, zz, 3.2, 0.12, 1.6, COLORS.solar);
      }
    }
    stats.modules += 1;
    stats.triangles += variant === 2 ? 36 : variant === 3 ? 24 : variant === 4 ? 24 : 36;
  }
}

/** 屋顶件 → GLB 模块 id（与 `assets/city/kit/registry.json` 的键一致）。 */
export const ROOF_KIT_MODULES = ['roof_tank', 'roof_stair', 'roof_ac', 'roof_sign', 'roof_solar'] as const;

/**
 * 屋顶件摆放表（GLB kit 通道用）：与 `addRoofModules()` 同一套 hash/位置算法。
 * 模块 id 由 variant 决定；每件模块只有一个变体（v1），形状差异由模块本身承担。
 */
export function roofKitPlacements(data: CityData): KitPlacement[] {
  const placements: KitPlacement[] = [];
  const candidates = data.buildings
    .filter(building => building.height >= ROOF_KIT.minHeight && area(building.rings) >= ROOF_KIT.minArea)
    .sort((left, right) => area(right.rings) - area(left.rings));
  for (const building of candidates) {
    const box = boxOf(building.rings);
    const usableWidth = Math.max(2, box.width - 3);
    const usableDepth = Math.max(2, box.depth - 3);
    const hash = stableHash(`${building.id}#roofkit`);
    const count = 1 + (hash % ROOF_KIT.maxPerBuilding);
    for (let index = 0; index < count; index++) {
      const seed = stableHash(`${building.id}#rk${index}`);
      const variant = seed % 5;
      const fx = ((seed >> 6) & 0xff) / 0xff, fz = ((seed >> 14) & 0xff) / 0xff;
      placements.push({
        moduleId: ROOF_KIT_MODULES[variant]!,
        x: box.cx - usableWidth / 2 + fx * usableWidth,
        y: building.height,
        z: box.cz - usableDepth / 2 + fz * usableDepth,
        yaw: 0,
        hash: seed,
      });
    }
  }
  return placements;
}

/** 整城屋顶 kit：≥12m 且占地 ≥80m² 的楼；超预算先丢最小的楼。 */
export function roofKitGeometry(data: CityData): THREE.BufferGeometry {
  const candidates = data.buildings
    .filter(building => building.height >= ROOF_KIT.minHeight && area(building.rings) >= ROOF_KIT.minArea)
    .map(building => ({ building, area: area(building.rings) }))
    .sort((left, right) => right.area - left.area);
  const out: RoofBuilder = { positions: [], normals: [], colors: [] };
  const stats: RoofKitStats = { buildings: 0, eligible: candidates.length, modules: 0, triangles: 0 };
  for (const { building } of candidates) {
    if (stats.triangles > ROOF_KIT.triangleBudget) break;
    const before = stats.triangles;
    addRoofModules(out, building, stats);
    if (stats.triangles > before) stats.buildings += 1;
  }
  const geometry = out.positions.length ? builderGeometry(out) : emptyGeometry();
  (geometry.userData as { roofKit?: RoofKitStats }).roofKit = stats;
  return geometry;
}

export function roofKitStats(data: CityData): RoofKitStats {
  const geometry = roofKitGeometry(data);
  const stats = (geometry.userData as { roofKit?: RoofKitStats }).roofKit;
  geometry.dispose();
  return stats ?? { buildings: 0, eligible: 0, modules: 0, triangles: 0 };
}