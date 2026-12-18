/**
 * 立面 kit（组件化 2/2，2026-11-24）：给上部楼层加真实凹凸（层间线 + 竖向鳍 + 转角柱）。
 *
 * 现有立面的问题：整面墙只有一张 atlas（窗格贴图），没有几何起伏——摄影机一靠近就"贴纸感"。
 * 本层只在**临街边**加三类模块：
 *   - 层间线（每 4 层一道，0.25m 出挑、0.18m 厚）：读楼层的水平节奏；
 *   - 竖向鳍（每 ~6m 一根，0.18m 宽、0.35m 出挑）：读塔楼的竖向量；
 *   - 转角柱（边两端、0.5m 宽、0.3m 出挑、整高）：收住转角的"薄"。
 *
 * 与 streetfront 同一套原则：按 hash 变体、整城/整片合并 1 mesh、只在 LOD0、不碰撞。
 * 桌面档预算：整城 ≤ 4,000,000 三角（超出先丢最矮的楼）。
 */
import type * as THREE from 'three';
import type { CityBuilding, CityData, CityRoad, Point2 } from './data';
import { builderGeometry, emptyGeometry, pushOrientedBox, type RoofBuilder } from './mesh-builder';
import { buildMassingContext, facadeBay, type MassingContext } from './massing';
import { stableHash } from './materials';

export const FACADE_KIT = {
  /** 只给这个高度以上的楼做（低层楼的"层间线"会挤成一团）。 */
  minHeight: 12,
  /** 层间线间隔（层数）与尺寸。 */
  ledgeFloors: 4,
  floorHeight: 3.3,
  ledgeDepth: 0.25,
  ledgeHeight: 0.18,
  /** 竖向鳍间隔（米）与尺寸。 */
  finSpacing: 6.0,
  finWidth: 0.18,
  finDepth: 0.35,
  /** 鳍从离地多少米开始、离顶多少米结束。 */
  finBottom: 6.0,
  finTop: 6.0,
  /** 转角柱。 */
  cornerWidth: 0.5,
  cornerDepth: 0.3,
  edgeMargin: 1.0,
  /** 每条边最多几根鳍（长边封顶，别让一条 200m 的边变成 33 根）。 */
  maxFinsPerEdge: 18,
  /** 整城预算。 */
  triangleBudget: 9_000_000,
} as const;

const COLORS = {
  ledge: [0.52, 0.53, 0.54] as const,
  fin: [0.38, 0.40, 0.42] as const,
  corner: [0.45, 0.46, 0.47] as const,
};

export interface FacadeKitStats {
  buildings: number;
  /** 临街且 ≥24m 的楼（覆盖率分母）。 */
  frontage: number;
  edges: number;
  ledges: number;
  fins: number;
  triangles: number;
}

interface FacingEdge {
  a: Point2;
  b: Point2;
  length: number;
  nx: number;
  nz: number;
  roadDistance: number;
}

function signedArea(ring: readonly Point2[]): number {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x0, z0] = ring[i]!;
    const [x1, z1] = ring[(i + 1) % ring.length]!;
    area += x0 * z1 - x1 * z0;
  }
  return area / 2;
}

/** 道路 50m 网格（与 streetfront 同口径；两处都是"30m 内算临街"）。 */
class RoadGrid {
  private readonly cells = new Map<string, { a: Point2; b: Point2 }[]>();
  constructor(roads: readonly CityRoad[]) {
    for (const road of roads) {
      for (let i = 0; i < road.points.length - 1; i++) {
        const a = road.points[i]!, b = road.points[i + 1]!;
        const mx = (a[0] + b[0]) / 2, mz = (a[1] + b[1]) / 2;
        const cx = Math.floor(mx / 50), cz = Math.floor(mz / 50);
        const dx = Math.floor(Math.abs(b[0] - a[0]) / 50), dz = Math.floor(Math.abs(b[1] - a[1]) / 50);
        for (let ix = -dx; ix <= dx; ix++) {
          for (let iz = -dz; iz <= dz; iz++) {
            const key = `${cx + ix}|${cz + iz}`;
            const arr = this.cells.get(key) ?? [];
            arr.push({ a, b });
            this.cells.set(key, arr);
          }
        }
      }
    }
  }

  distance(x: number, z: number): number {
    const cx = Math.floor(x / 50), cz = Math.floor(z / 50);
    let best = Infinity;
    for (let ix = -1; ix <= 1; ix++) {
      for (let iz = -1; iz <= 1; iz++) {
        for (const { a, b } of this.cells.get(`${cx + ix}|${cz + iz}`) ?? []) {
          const dx = b[0] - a[0], dz = b[1] - a[1];
          const lengthSquared = dx * dx + dz * dz;
          const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / lengthSquared));
          const distance = Math.hypot(x - (a[0] + t * dx), z - (a[1] + t * dz));
          if (distance < best) best = distance;
        }
      }
    }
    return best;
  }
}

function facingEdges(building: CityBuilding, grid: RoadGrid): FacingEdge[] {
  const ring = building.rings[0];
  if (!ring || ring.length < 3) return [];
  const sign = signedArea(ring) > 0 ? -1 : 1;
  const cx = ring.reduce((sum, point) => sum + point[0], 0) / ring.length;
  const cz = ring.reduce((sum, point) => sum + point[1], 0) / ring.length;
  const edges: FacingEdge[] = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const length = Math.hypot(dx, dz);
    if (length < 8) continue;
    const mx = (a[0] + b[0]) / 2, mz = (a[1] + b[1]) / 2;
    const roadDistance = grid.distance(mx, mz);
    if (roadDistance > 30) continue;
    let nx = sign * dz / length, nz = -sign * dx / length;
    if ((mx - cx) * nx + (mz - cz) * nz < 0) { nx = -nx; nz = -nz; }
    edges.push({ a, b, length, nx, nz, roadDistance });
  }
  // 先保证"最临街"的边（玩家看的就是它），同距离再挑长边。
  return edges.sort((left, right) =>
    left.roadDistance - right.roadDistance || right.length - left.length).slice(0, 2);
}

function addEdge(out: RoofBuilder, building: CityBuilding, edge: FacingEdge, stats: FacadeKitStats, edgeIndex: number): void {
  const { a, b, length, nx, nz } = edge;
  const ux = (b[0] - a[0]) / length, uz = (b[1] - a[1]) / length;
  const height = building.height;
  const p = (t: number, d: number, y: number): [number, number, number] => [
    a[0] + ux * t + nx * d, y, a[1] + uz * t + nz * d,
  ];
  const start = FACADE_KIT.edgeMargin, usable = length - FACADE_KIT.edgeMargin * 2;
  // 层间线：从 2 层起，每 4 层一道（贴边整长）。
  const baseline = stableHash(`${building.id}#fk${edgeIndex}`) % 3;
  for (let floor = 2; floor * FACADE_KIT.floorHeight < height - 3; floor += FACADE_KIT.ledgeFloors) {
    const y = floor * FACADE_KIT.floorHeight + baseline * 0.1;
    const mid = start + usable / 2;
    const center = p(mid, FACADE_KIT.ledgeDepth / 2, y);
    pushOrientedBox(out, center[0], y, center[2], ux, uz,
      length - 2, FACADE_KIT.ledgeDepth + 0.08, FACADE_KIT.ledgeHeight, COLORS.ledge);
    stats.ledges += 1;
    stats.triangles += 12;
  }
  // 竖向鳍：等距、封顶；从 6m 到 height-6m。
  const fins = Math.max(1, Math.min(FACADE_KIT.maxFinsPerEdge, Math.floor(usable / FACADE_KIT.finSpacing)));
  const finHeight = height - FACADE_KIT.finBottom - FACADE_KIT.finTop;
  const bay = facadeBay(building);
  if (finHeight > 8) {
    for (let index = 0; index < fins; index++) {
      const t = start + (usable / fins) * (index + 0.5);
      const point = p(t, FACADE_KIT.finDepth / 2, FACADE_KIT.finBottom + finHeight / 2);
      pushOrientedBox(out, point[0], point[1], point[2], ux, uz,
        Math.max(FACADE_KIT.finWidth, bay * 0.06), FACADE_KIT.finDepth, finHeight, COLORS.fin);
      stats.fins += 1;
      stats.triangles += 12;
    }
  }
  // 转角柱：两端（整高，0.3m 出挑）。
  for (const t of [0, length]) {
    const point = p(t, FACADE_KIT.cornerDepth / 2, 0);
    pushOrientedBox(out, point[0], height / 2, point[2], ux, uz,
      FACADE_KIT.cornerWidth, FACADE_KIT.cornerDepth + 0.06, height, COLORS.corner);
    stats.triangles += 12;
  }
}

/** 整城立面 kit 几何：只做临街、≥24m 的楼；超预算先丢最矮的。 */
export function facadeKitGeometry(data: CityData, context?: MassingContext, exclude?: ReadonlySet<string>): THREE.BufferGeometry {
  const grid = new RoadGrid(data.roads);
  void (context ?? buildMassingContext(data.buildings, data.roads));
  const candidates = data.buildings
    .filter(building => building.height >= FACADE_KIT.minHeight)
    .filter(building => !exclude?.has(building.id))
    .sort((left, right) => right.height - left.height);
  const out: RoofBuilder = { positions: [], normals: [], colors: [] };
  const stats: FacadeKitStats = { buildings: 0, frontage: 0, edges: 0, ledges: 0, fins: 0, triangles: 0 };
  for (const building of candidates) {
    if (stats.triangles > FACADE_KIT.triangleBudget) break;
    const edges = facingEdges(building, grid);
    if (!edges.length) continue;
    stats.frontage += 1;
    const before = stats.triangles;
    edges.forEach((edge, index) => addEdge(out, building, edge, stats, index));
    if (stats.triangles > before) stats.buildings += 1;
    stats.edges += edges.length;
  }
  const geometry = out.positions.length ? builderGeometry(out) : emptyGeometry();
  (geometry.userData as { facadeKit?: FacadeKitStats }).facadeKit = stats;
  return geometry;
}

export function facadeKitStats(data: CityData, context?: MassingContext): FacadeKitStats {
  const geometry = facadeKitGeometry(data, context);
  const stats = (geometry.userData as { facadeKit?: FacadeKitStats }).facadeKit;
  geometry.dispose();
  return stats ?? { buildings: 0, frontage: 0, edges: 0, ledges: 0, fins: 0, triangles: 0 };
}