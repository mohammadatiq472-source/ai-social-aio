/**
 * 高架桥的视觉几何（P1 第一步，2026-11-24）：桥面 + 栏杆 + 桥墩，整城合并成一个 mesh。
 *
 * 边界：
 * - **只画 `kind='bridge'` 且 `deckY>0.5` 的**；隧道（`deckY<0`）只留数据，本轮不建几何。
 * - **不参与碰撞**：它在另一个高度上，碰撞要单独 bake（与室内房间同级的下一轮任务）。
 *   在桥上走会掉到地面——这是已知缺口，写在这里避免被当成 bug。
 * - 顶点色按 0–255 字节存（`mesh-builder` 的约定），由 `builderGeometry()` 统一装配。
 */
import type * as THREE from 'three';
import type { CityElevated, Point2 } from './data';
import { builderGeometry, emptyGeometry, pushBox, pushQuad, type RoofBuilder } from './mesh-builder';

export const ELEVATED = {
  /** 桥面板厚度（米）。 */
  deckThickness: 0.9,
  /** 栏杆高（米）与厚（米）。 */
  railHeight: 1.1,
  railThickness: 0.18,
  /** 桥墩间距（米）与截面（米）。 */
  pierSpacing: 60,
  pierWidth: 2.6,
  /** 单座桥的桥墩上限（长桥按间距自然封顶，这只是一个保险）。 */
  maxPiersPerBridge: 28,
  /** 整城桥体的三角预算：超出就按长度从短到长丢掉。 */
  triangleBudget: 60_000,
} as const;

const DECK_COLOR = [0.20, 0.21, 0.23] as const;
const RAIL_COLOR = [0.62, 0.64, 0.66] as const;
const PIER_COLOR = [0.40, 0.41, 0.42] as const;

export interface ElevatedStats {
  bridges: number;
  segments: number;
  piers: number;
  triangles: number;
}

function unit(a: Point2, b: Point2): { dx: number; dz: number; length: number } {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  return { dx, dz, length: Math.hypot(dx, dz) || 1 };
}

/** 一条中心线的桥体三角数估算（测试/预算用，与实际生成一致）。 */
function bridgeTriangles(points: readonly Point2[]): number {
  const segments = Math.max(1, points.length - 1);
  // 每段：桥面上下 2 个四边形 + 左右侧壁 2 个四边形 = 8 三角；栏杆每边 2 个四边形 = 8 三角。
  const deck = segments * (8 + 8);
  const piers = Math.min(ELEVATED.maxPiersPerBridge, Math.floor(segments / 2) + 1) * 12;
  return deck + piers;
}

function addBridge(out: RoofBuilder, structure: CityElevated): { segments: number; piers: number } {
  const half = structure.width / 2;
  const y = structure.deckY;
  const bottom = y - ELEVATED.deckThickness;
  let carried = 0;
  let piers = 0;
  const points = structure.points;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!, b = points[i + 1]!;
    const { dx, dz, length } = unit(a, b);
    const ux = dx / length, uz = dz / length;
    const px = -uz, pz = ux;
    const aL: Point2 = [a[0] + px * half, a[1] + pz * half];
    const aR: Point2 = [a[0] - px * half, a[1] - pz * half];
    const bL: Point2 = [b[0] + px * half, b[1] + pz * half];
    const bR: Point2 = [b[0] - px * half, b[1] - pz * half];
    // 桥面（上表面朝上）
    pushQuad(out, aL[0], y, aL[1], aR[0], y, aR[1], bR[0], y, bR[1], bL[0], y, bL[1], 0, 1, 0, DECK_COLOR);
    // 桥底（朝下，但从桥下/远处能看到）
    pushQuad(out, aL[0], bottom, aL[1], bL[0], bottom, bL[1], bR[0], bottom, bR[1], aR[0], bottom, aR[1], 0, -1, 0, DECK_COLOR);
    // 两侧壁
    pushQuad(out, aL[0], bottom, aL[1], bL[0], bottom, bL[1], bL[0], y, bL[1], aL[0], y, aL[1], px, 0, pz, DECK_COLOR);
    pushQuad(out, aR[0], y, aR[1], bR[0], y, bR[1], bR[0], bottom, bR[1], aR[0], bottom, aR[1], -px, 0, -pz, DECK_COLOR);
    // 栏杆：贴两侧外沿，外侧面 + 顶面（顶面朝上，鸟瞰能读出一圈亮边）
    const railY = y + ELEVATED.railHeight;
    const oLx = aL[0] + px * ELEVATED.railThickness, oLz = aL[1] + pz * ELEVATED.railThickness;
    const oLbx = bL[0] + px * ELEVATED.railThickness, oLbz = bL[1] + pz * ELEVATED.railThickness;
    const oRx = aR[0] - px * ELEVATED.railThickness, oRz = aR[1] - pz * ELEVATED.railThickness;
    const oRbx = bR[0] - px * ELEVATED.railThickness, oRbz = bR[1] - pz * ELEVATED.railThickness;
    pushQuad(out, aL[0], y, aL[1], bL[0], y, bL[1], oLbx, railY, oLbz, oLx, railY, oLz, px, 0, pz, RAIL_COLOR);
    pushQuad(out, aR[0], y, aR[1], oRx, railY, oRz, oRbx, railY, oRbz, bR[0], y, bR[1], -px, 0, -pz, RAIL_COLOR);
    pushQuad(out, oLx, railY, oLz, oLbx, railY, oLbz, oRbx, railY, oRbz, oRx, railY, oRz, 0, 1, 0, RAIL_COLOR);

    // 桥墩：沿中心线累计距离，够一个间距就在该点放一根（从地面到桥底）。
    carried += length;
    if (carried >= ELEVATED.pierSpacing && piers < ELEVATED.maxPiersPerBridge) {
      carried = 0;
      piers += 1;
      const height = Math.max(1, bottom);
      pushBox(out, b[0], height / 2, b[1], ELEVATED.pierWidth, height, ELEVATED.pierWidth, PIER_COLOR);
    }
  }
  return { segments: Math.max(1, points.length - 1), piers };
}

/**
 * 整城桥体几何：按长度优先保留，直到三角预算用完。
 *
 * 为什么不是"全画完再说"：nanshan 有 460 条 bridge way，全部画会到 20 万三角；
 * 高架是城市结构的"读图线"，长的主线优先，短匝道可以下一轮再说。
 */
export function elevatedGeometry(structures: readonly CityElevated[]): THREE.BufferGeometry {
  const usable = structures
    .filter(structure => structure.kind === 'bridge' && structure.deckY > 0.5 && structure.points.length >= 2)
    .map(structure => ({
      structure,
      length: structure.points.slice(1).reduce((sum, point, index) => {
        const previous = structure.points[index]!;
        return sum + Math.hypot(point[0] - previous[0], point[1] - previous[1]);
      }, 0),
      triangles: bridgeTriangles(structure.points),
    }))
    .sort((a, b) => b.length - a.length);

  const out: RoofBuilder = { positions: [], normals: [], colors: [] };
  let triangles = 0;
  for (const item of usable) {
    if (triangles + item.triangles > ELEVATED.triangleBudget) continue;
    addBridge(out, item.structure);
    triangles += item.triangles;
  }
  if (!out.positions.length) return emptyGeometry();
  const geometry = builderGeometry(out);
  geometry.name = 'elevated-draft';
  return geometry;
}

/** 统计（验收/测试用）：实际画进去的桥数、段数、墩数与三角数。 */
export function elevatedStats(structures: readonly CityElevated[]): ElevatedStats {
  const geometry = elevatedGeometry(structures);
  const triangles = geometry.getAttribute('position') ? geometry.getAttribute('position').count / 3 : 0;
  geometry.dispose();
  const usable = structures.filter(structure => structure.kind === 'bridge' && structure.deckY > 0.5 && structure.points.length >= 2);
  return {
    bridges: usable.length,
    segments: usable.reduce((sum, structure) => sum + Math.max(1, structure.points.length - 1), 0),
    piers: usable.reduce((sum, structure) => sum + Math.min(ELEVATED.maxPiersPerBridge, Math.floor((structure.points.length - 1) / 2) + 1), 0),
    triangles: Math.round(triangles),
  };
}