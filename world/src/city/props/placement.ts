/**
 * 街道设施摆放规则（T-014 地基 → T-022 稀疏化，2026-11-25）：路灯、电线杆、垃圾桶、消防栓、长椅、行道树、路边停车。
 *
 * 本模块只算"东西放在哪、朝哪"（纯函数），不画任何几何。几何与挂载由后续任务做。
 *
 * 为什么不用 Math.random：同一份城市数据要每次打开都摆在同一位置，验收和截图才能对得上。
 * 随机一律走 `mulberry32(seed)`。
 *
 * 坐标与单位：场景局部坐标，x 东、z 南，单位米（与 `world/assets/city/*.json` 一致）。
 * 道路折线 `roads[].points` 是 `[x, z]`；建筑外环 `buildings[].rings[0]` 同样。
 */

import type { CityBuilding, CityData, CityGreen, CityLandmark, CityRoad, Point2 } from '../data';
import { civicFrontageKeepClear, inRect } from './entrance';

export type PropKind = 'lamp' | 'pole' | 'bin' | 'hydrant' | 'bench' | 'tree' | 'parked';

export interface PropPlacement {
  kind: PropKind;
  x: number;
  z: number;
  /** 朝向（弧度）。路灯/树等无方向物件为 0；长椅面朝道路；路边停车与道路平行。 */
  yaw: number;
  /** 同一 kind 的外观变体编号（0 起）；由 seed 决定，渲染层按它选模型。 */
  variant: number;
}

export interface PlacementRules {
  /** 主路（车行道，width ≥ 12）路灯间距（米）。 */
  lampSpacingMain: number;
  /** 支路（6 ≤ width < 12）路灯间距（米）。 */
  lampSpacingSide: number;
  /** 路灯离路缘（米）。 */
  lampCurbOffset: number;
  /** 支路上电线杆间距（米）。 */
  poleSpacing: number;
  /** 电线杆离路缘（米）。 */
  poleCurbOffset: number;
  /** 电线杆与路灯同侧时最小错开距离（米）。 */
  poleLampClearance: number;
  /** 垃圾桶间距基准（米）；实际间距 = 基准 ± binJitter。 */
  binSpacing: number;
  binJitter: number;
  /** 垃圾桶离路缘（米）。 */
  binCurbOffset: number;
  /** 每个路口 binIntersectionReach 米内必有一个垃圾桶。 */
  binIntersectionReach: number;
  /**
   * 垃圾桶中心与任意长椅中心的最小距离（米）。W-042：bin 与 bench 同在人行道，
   * 旧规则互不避让 → 桶紧贴长椅右端压到坐着的角色（实测 0.6m）。bin 宽约 1.0m、
   * bench 长约 1.8m，中心距 2.0m ≈ 净空 0.6m。只约束 bin（bench 既有规则不动）。
   */
  binBenchClearance: number;
  /** 消防栓间距（米）。 */
  hydrantSpacing: number;
  /** 消防栓离路缘（米）。 */
  hydrantCurbOffset: number;
  /** 长椅间距（米）。T-022 起只在绿地/地标旁（≤ benchGreenRadius）才有，所以间距放宽到 30。 */
  benchSpacing: number;
  /** 长椅离绿地/地标底面的最大距离（米）；超出不放（真实街道的长椅都贴着公园/广场）。 */
  benchGreenRadius: number;
  /** 没有绿地且没有地标底面的场景：沿人行道每这么多米一张（兜底）。 */
  benchFallbackSpacing: number;
  /** 长椅离道路（沿法向）的距离（米）。 */
  benchCurbOffset: number;
  /** 主路（车行道，width ≥ 12）行道树间距（米）；实际间距 = 基准 ± treeJitter。T-022：旧统一 9m，全城 8971 棵吃预算。 */
  treeSpacingMain: number;
  /** 支路（6 ≤ width < 12）行道树间距（米）；支路只画行车方向右侧一侧。 */
  treeSpacingSide: number;
  treeJitter: number;
  /** 行道树离路缘（米）。 */
  treeCurbOffset: number;
  /** 行道树与路灯/电线杆的最小距离（米）。 */
  treeAvoidRadius: number;
  /** 路边停车间距（米）。 */
  parkedSpacing: number;
  /** 路边停车随机空缺比例。T-022：0.4 → 0.6（真实路边不会停满）。 */
  parkedGapChance: number;
  /** 路边停车路口净空半径（米）。T-022：单独 20（比 tree 的 12 更严，路口不停车）。 */
  parkedJunctionRadius: number;
  /**
   * 路边停车离路缘（米）；车中心在**车道内**：中心线偏移 = width/2 − 这个值。
   * T-026：1.4 → 1.2（车宽一半 0.9 + 离路缘 0.3）。旧口径把车中心放在路缘外 1.4m，整车压人行道。
   */
  parkedCurbOffset: number;
  /** 支路（停车所在道路）宽度下限与上限（米，含下限、不含上限）。 */
  parkedWidthMin: number;
  parkedWidthMax: number;
  /** 路口判定半径（米）：两条车行道中心线交点此距离内不放 tree / bench / parked。 */
  intersectionRadius: number;
  /** 楼外环到点的最小距离（米）。 */
  buildingClearance: number;
}

export const DEFAULT_RULES: PlacementRules = {
  lampSpacingMain: 32,
  lampSpacingSide: 25,
  lampCurbOffset: 0.6,
  poleSpacing: 40,
  poleCurbOffset: 0.4,
  poleLampClearance: 8,
  binSpacing: 60,
  binJitter: 10,
  binCurbOffset: 1.2,
  binIntersectionReach: 15,
  binBenchClearance: 2.0,
  hydrantSpacing: 120,
  hydrantCurbOffset: 0.5,
  benchSpacing: 30,
  benchGreenRadius: 30,
  benchFallbackSpacing: 80,
  benchCurbOffset: 1.0,
  treeSpacingMain: 12,
  treeSpacingSide: 16,
  treeJitter: 1.5,
  treeCurbOffset: 1.6,
  treeAvoidRadius: 3,
  parkedSpacing: 7,
  parkedGapChance: 0.6,
  parkedJunctionRadius: 20,
  parkedCurbOffset: 1.2,
  parkedWidthMin: 8,
  parkedWidthMax: 14,
  intersectionRadius: 12,
  buildingClearance: 0.8,
};

/** mulberry32：32 位种子的小型 PRNG，返回 [0, 1) 的浮点数。纯函数式闭包，不碰全局状态。 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---------------- 几何原语 ---------------- */

/** 点到线段的最短距离。 */
export function distToSegment(p: Point2, a: Point2, b: Point2): number {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len2 = dx * dx + dz * dz;
  let t = len2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dz * t));
}

/** 点到折线的最短距离。 */
export function distToPolyline(p: Point2, pts: readonly Point2[]): number {
  if (pts.length === 0) return Infinity;
  if (pts.length === 1) return Math.hypot(p[0] - pts[0]![0], p[1] - pts[0]![1]);
  let best = Infinity;
  for (let i = 0; i + 1 < pts.length; i++) best = Math.min(best, distToSegment(p, pts[i]!, pts[i + 1]!));
  return best;
}

/** 射线法判断点是否在多边形内（外环，不含洞）。 */
export function pointInRing(p: Point2, ring: readonly Point2[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i]![0], zi = ring[i]![1];
    const xj = ring[j]![0], zj = ring[j]![1];
    if ((zi > p[1]) !== (zj > p[1]) && p[0] < ((xj - xi) * (p[1] - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** 点到多边形外环的最短距离（只算边界，不管是否在内部）。 */
export function distToRing(p: Point2, ring: readonly Point2[]): number {
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    best = Math.min(best, distToSegment(p, ring[j]!, ring[i]!));
  }
  return best;
}

/** 点是否压在任一建筑上：在外环内，或离外环小于 clearance。 */
export function hitsBuilding(p: Point2, buildings: readonly Pick<CityBuilding, 'rings'>[], clearance: number): boolean {
  for (const b of buildings) {
    for (const ring of b.rings) {
      if (ring.length < 3) continue;
      if (pointInRing(p, ring)) return true;
      if (distToRing(p, ring) < clearance) return true;
    }
  }
  return false;
}

/** 均匀网格：按格子存点，查询只看邻近格子，避免全表线性扫描（放置器里要查很多次）。 */
export class PointGrid<T extends Point2 = Point2> {
  private readonly cells = new Map<string, T[]>();
  constructor(private readonly cell: number) {}
  private key(ix: number, iz: number): string { return `${ix},${iz}`; }
  add(p: T): void {
    const k = this.key(Math.floor(p[0] / this.cell), Math.floor(p[1] / this.cell));
    const list = this.cells.get(k);
    if (list) list.push(p); else this.cells.set(k, [p]);
  }
  /** 半径 r 内是否已有点（r ≤ cell 时只需看 3×3 格）。 */
  anyWithin(p: Point2, r: number): boolean {
    const ix = Math.floor(p[0] / this.cell), iz = Math.floor(p[1] / this.cell);
    const span = Math.max(1, Math.ceil(r / this.cell));
    for (let dx = -span; dx <= span; dx++) {
      for (let dz = -span; dz <= span; dz++) {
        const list = this.cells.get(this.key(ix + dx, iz + dz));
        if (!list) continue;
        for (const q of list) if (Math.hypot(p[0] - q[0], p[1] - q[1]) < r) return true;
      }
    }
    return false;
  }
}

/**
 * 车行道线段的空间索引：onDrivewayOf 原来对每个点线性扫 809 条路（福田全量一次要十几秒）。
 * 每个格子存下附近的车行道路段，查询只看邻近格子；语义与 distToPolyline < width/2 相同。
 */
export class RoadIndex {
  private readonly cells = new Map<string, { pts: Point2[]; half: number }[]>();
  constructor(roads: readonly CityRoad[], private readonly cell = 20) {
    for (const r of roads) {
      if (r.walkway || r.points.length < 2) continue;
      const half = r.width / 2;
      for (let i = 0; i + 1 < r.points.length; i++) {
        const a = r.points[i]!, b = r.points[i + 1]!;
        const seg = { pts: [a, b] as Point2[], half };
        const minX = Math.min(a[0], b[0]) - half, maxX = Math.max(a[0], b[0]) + half;
        const minZ = Math.min(a[1], b[1]) - half, maxZ = Math.max(a[1], b[1]) + half;
        for (let ix = Math.floor(minX / cell); ix <= Math.floor(maxX / cell); ix++) {
          for (let iz = Math.floor(minZ / cell); iz <= Math.floor(maxZ / cell); iz++) {
            const k = `${ix},${iz}`;
            const list = this.cells.get(k);
            if (list) list.push(seg); else this.cells.set(k, [seg]);
          }
        }
      }
    }
  }
  /** 点是否落进任一车行道（到中心线距离 < 半宽）。 */
  hits(p: Point2): boolean {
    const list = this.cells.get(`${Math.floor(p[0] / this.cell)},${Math.floor(p[1] / this.cell)}`);
    if (!list) return false;
    for (const seg of list) if (distToSegment(p, seg.pts[0]!, seg.pts[1]!) < seg.half) return true;
    return false;
  }
}

/** 建筑外环的空间索引：每个格子存下经过它的外环，查询时只测相关楼。 */
export class BuildingIndex {
  private readonly cells = new Map<string, Point2[][]>();
  constructor(buildings: readonly Pick<CityBuilding, 'rings'>[], private readonly cell = 50) {
    for (const b of buildings) {
      for (const ring of b.rings) {
        if (ring.length < 3) continue;
        let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
        for (const [x, z] of ring) {
          minX = Math.min(minX, x); minZ = Math.min(minZ, z);
          maxX = Math.max(maxX, x); maxZ = Math.max(maxZ, z);
        }
        for (let ix = Math.floor(minX / cell); ix <= Math.floor(maxX / cell); ix++) {
          for (let iz = Math.floor(minZ / cell); iz <= Math.floor(maxZ / cell); iz++) {
            const k = `${ix},${iz}`;
            const list = this.cells.get(k);
            if (list) list.push(ring); else this.cells.set(k, [ring]);
          }
        }
      }
    }
  }
  /** 点是否压楼：外环内，或离外环小于 clearance。只测点附近的格子里的外环。 */
  hits(p: Point2, clearance: number): boolean {
    const span = Math.max(1, Math.ceil(clearance / this.cell));
    const ix = Math.floor(p[0] / this.cell), iz = Math.floor(p[1] / this.cell);
    const seen = new Set<Point2[]>();
    for (let dx = -span; dx <= span; dx++) {
      for (let dz = -span; dz <= span; dz++) {
        for (const ring of this.cells.get(`${ix + dx},${iz + dz}`) ?? []) {
          if (seen.has(ring)) continue;
          seen.add(ring);
          if (pointInRing(p, ring) || distToRing(p, ring) < clearance) return true;
        }
      }
    }
    return false;
  }
}

/**
 * 沿折线按弧长取点。`at` 为沿线累计距离（米，超出按端点夹住）。
 * 返回位置与该段的单位方向（yaw 用 atan2(dz, dx) 得到）。
 */
export function pointAlong(pts: readonly Point2[], at: number): { p: Point2; dir: Point2 } {
  let remain = Math.max(0, at);
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]!, b = pts[i + 1]!;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-9) continue;
    if (remain <= len) {
      const t = remain / len;
      return { p: [a[0] + dx * t, a[1] + dz * t], dir: [dx / len, dz / len] };
    }
    remain -= len;
  }
  const first = pts[0] ?? [0, 0];
  const end: Point2 = pts[pts.length - 1] ?? first;
  const prev: Point2 = pts.length >= 2 ? (pts[pts.length - 2] ?? first) : first;
  const dx = end[0] - prev[0], dz = end[1] - prev[1];
  const len = Math.hypot(dx, dz) || 1;
  return { p: end, dir: [dx / len, dz / len] };
}

/** 折线总长（米）。 */
export function polylineLength(pts: readonly Point2[]): number {
  let total = 0;
  for (let i = 0; i + 1 < pts.length; i++) total += Math.hypot(pts[i + 1]![0] - pts[i]![0], pts[i + 1]![1] - pts[i]![1]);
  return total;
}

/**
 * 路缘侧法向：沿道路方向 (dx, dz) 的左侧法向 = (-dz, dx)。`side` = +1 取左侧，-1 取右侧。
 * 与俯视图一致（x 东、z 南）。
 */
export function normalOf(dir: Point2, side: 1 | -1): Point2 {
  return [-dir[1] * side, dir[0] * side];
}

/** 一个点是否位于某条车行道的路缘范围内（到中心线距离 < width/2）。 */
export function onDrivewayOf(p: Point2, roads: readonly CityRoad[]): boolean {
  for (const r of roads) {
    if (r.walkway) continue;
    if (distToPolyline(p, r.points) < r.width / 2) return true;
  }
  return false;
}

/** 两条车行道中心线的交点（仅端点/段内相交）。用于判定路口。 */
export function drivewayIntersections(roads: readonly CityRoad[]): Point2[] {
  const out: Point2[] = [];
  const drive = roads.filter(r => !r.walkway);
  for (let i = 0; i < drive.length; i++) {
    for (let j = i + 1; j < drive.length; j++) {
      const A = drive[i]!.points, B = drive[j]!.points;
      for (let a = 0; a + 1 < A.length; a++) {
        for (let b = 0; b + 1 < B.length; b++) {
          const hit = segIntersect(A[a]!, A[a + 1]!, B[b]!, B[b + 1]!);
          if (hit) out.push(hit);
        }
      }
    }
  }
  return out;
}

function segIntersect(p1: Point2, p2: Point2, q1: Point2, q2: Point2): Point2 | null {
  const d = (p2[0] - p1[0]) * (q2[1] - q1[1]) - (p2[1] - p1[1]) * (q2[0] - q1[0]);
  if (Math.abs(d) < 1e-9) return null;
  const t = ((q1[0] - p1[0]) * (q2[1] - q1[1]) - (q1[1] - p1[1]) * (q2[0] - q1[0])) / d;
  const u = ((q1[0] - p1[0]) * (p2[1] - p1[1]) - (q1[1] - p1[1]) * (p2[0] - p1[0])) / d;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return [p1[0] + (p2[0] - p1[0]) * t, p1[1] + (p2[1] - p1[1]) * t];
}

/* ---------------- 放置器 ---------------- */

interface Ctx {
  roads: CityRoad[];
  buildings: CityBuilding[];
  rules: PlacementRules;
  rnd: () => number;
  junctions: Point2[];
  out: PropPlacement[];
  /** 已放的同类点：用于两两距离检查（同 kind 距离 ≥ 间距 × 0.6）。 */
  placed: Record<PropKind, Point2[]>;
  /** 路灯/电线杆位置，给行道树避让用。 */
  street: Point2[];
  /** 建筑空间索引（hitsBuilding 的加速版，语义相同）。 */
  bld: BuildingIndex;
  /** 同类点空间索引：按 kind 各一个，farEnough 用它查。 */
  grid: Record<PropKind, PointGrid>;
  /** 路灯+电线杆的合并索引，行道树避让用（语义同原来的 [...lamp, ...pole]）。 */
  streetGrid: PointGrid;
  /** 车行道空间索引（onDrivewayOf 的加速版，语义相同）。 */
  drive: RoadIndex;
  /** 长椅的"贴绿地/地标"锚点外环（绿地环 + 地标底面环）；空 = 用兜底间距。 */
  benchAnchors: Point2[][];
}

function nearJunction(p: Point2, ctx: Ctx, reach: number): boolean {
  for (const j of ctx.junctions) if (Math.hypot(p[0] - j[0], p[1] - j[1]) < reach) return true;
  return false;
}

/** 与同类已放点的最小距离检查（用网格，语义同线性扫描）。 */
function farEnough(p: Point2, grid: PointGrid, minDist: number): boolean {
  return !grid.anyWithin(p, minDist);
}

/**
 * 剔除离任意长椅中心 < clearance 的 bin（W-042）。
 * 用 bench 网格查询（bench 已全部放完），只动 bin，其它 kind 原样保留、顺序不变。
 */
function removeBinsNearBenches(
  out: readonly PropPlacement[],
  benchGrid: PointGrid,
  clearance: number,
): PropPlacement[] {
  return out.filter(p => p.kind !== 'bin' || !benchGrid.anyWithin([p.x, p.z], clearance));
}

/**
 * 通用：沿一条路的弧长按间距步进，每一步在路缘一侧放一个点。
 * `accept` 返回 false 则跳过该点（但仍步进，避免堆叠）。
 */
function walkRoad(
  road: CityRoad,
  ctx: Ctx,
  opts: {
    kind: PropKind;
    spacing: (i: number) => number;
    curb: number;
    /** true = 偏移朝车道内侧（width/2 − curb）；缺省朝外（width/2 + curb）。路边停车用内侧。 */
    inward?: boolean;
    sides: (i: number) => (1 | -1)[];
    yawOf: (dir: Point2, side: 1 | -1) => number;
    accept: (p: Point2) => boolean;
  },
): void {
  const total = polylineLength(road.points);
  let at = opts.spacing(0) * ctx.rnd();
  let i = 0;
  while (at < total) {
    const { p, dir } = pointAlong(road.points, at);
    for (const side of opts.sides(i)) {
      const n = normalOf(dir, side);
      // 规则表的"离路缘"是离车道边缘：向外 = 半宽 + 规则值；向内（停车）= 半宽 − 规则值。
      // 早先直接用 curb 会落在车道中心附近，被 onDrivewayOf 全部拒掉（这是实测发现的 bug）。
      const off = opts.inward
        ? Math.max(0, road.width / 2 - opts.curb)
        : road.width / 2 + opts.curb;
      const q: Point2 = [p[0] + n[0] * off, p[1] + n[1] * off];
      if (!opts.accept(q)) continue;
      ctx.out.push({ kind: opts.kind, x: q[0], z: q[1], yaw: opts.yawOf(dir, side), variant: Math.floor(ctx.rnd() * 4) });
      ctx.placed[opts.kind].push(q);
      ctx.grid[opts.kind].add(q);
      if (opts.kind === 'lamp' || opts.kind === 'pole') ctx.streetGrid.add(q);
    }
    at += opts.spacing(i + 1);
    i++;
  }
}

/** 路灯与电线杆都在车行道旁；这里只检查"不压楼、不在车道上、不压路口"之外的通用约束。 */
function baseOk(p: Point2, ctx: Ctx): boolean {
  if (ctx.bld.hits(p, ctx.rules.buildingClearance)) return false;
  return !ctx.drive.hits(p);
}

/** 点是否在任一锚点外环 benchGreenRadius 之内（绿地/地标旁边才是长椅该在的地方）。 */
function nearAnchor(p: Point2, anchors: readonly Point2[][], radius: number): boolean {
  for (const ring of anchors) {
    if (pointInRing(p, ring)) return true;
    if (distToRing(p, ring) <= radius) return true;
  }
  return false;
}

/**
 * 地标底面外环：taper/shell/towers 的地标用 `id` 找建筑外环；roofWave 用屋顶矩形近似。
 * 找不到底面就跳过（只影响长椅的"贴地标"判定，不影响其它物件）。
 */
export function landmarkRings(
  landmarks: readonly CityLandmark[],
  buildings: readonly CityBuilding[],
): Point2[][] {
  const rings: Point2[][] = [];
  const byId = new Map(buildings.map(b => [b.id, b]));
  for (const lm of landmarks) {
    const b = byId.get(lm.id);
    if (b && b.rings.length > 0) { rings.push(...b.rings); continue; }
    const rw = lm.roofWave;
    if (rw) {
      const cx = rw.center[0], cz = rw.center[1];
      const cos = Math.cos(rw.yaw ?? 0), sin = Math.sin(rw.yaw ?? 0);
      const hl = rw.halfLength, hw = rw.halfWidth;
      const corner = (u: number, v: number): Point2 => [cx + u * cos - v * sin, cz + u * sin + v * cos];
      rings.push([corner(-hl, -hw), corner(hl, -hw), corner(hl, hw), corner(-hl, hw)]);
    }
  }
  return rings;
}

export function placeStreetProps(
  data: Pick<CityData, 'roads' | 'buildings'> & {
    /** 可选：没有绿地数据的场景走长椅兜底间距（T-022）。 */
    greens?: readonly CityGreen[];
    /** 可选：长椅"贴地标"判定用（与 landmarks 合并）。 */
    landmark?: CityLandmark;
    landmarks?: readonly CityLandmark[];
  },
  rules?: Partial<PlacementRules>,
  seed = 1,
): PropPlacement[] {
  const R: PlacementRules = { ...DEFAULT_RULES, ...rules };
  const ctx: Ctx = {
    roads: data.roads,
    buildings: data.buildings,
    rules: R,
    rnd: mulberry32(seed),
    junctions: drivewayIntersections(data.roads),
    out: [],
    placed: { lamp: [], pole: [], bin: [], hydrant: [], bench: [], tree: [], parked: [] },
    street: [],
    bld: new BuildingIndex(data.buildings, 50),
    grid: {
      lamp: new PointGrid(20), pole: new PointGrid(20), bin: new PointGrid(20), hydrant: new PointGrid(20),
      bench: new PointGrid(20), tree: new PointGrid(20), parked: new PointGrid(20),
    },
    streetGrid: new PointGrid(20),
    drive: new RoadIndex(data.roads, 20),    // 任务书原话："没有绿地数据的场景就沿人行道每 80m 一张"——所以有没有 greens 是分支开关；
    // 有 greens 时，地标底面也算锚点（公园/广场旁边的长椅逻辑）。
    benchAnchors: (data.greens?.length ?? 0) > 0
      ? [
        ...(data.greens ?? []).flatMap(g => g.rings),
        ...landmarkRings([...(data.landmark ? [data.landmark] : []), ...(data.landmarks ?? [])], data.buildings),
      ]
      : [],
  };
  // T-civic：政务地标（kind=civic 且楼高≥45m）正门 55m 前沿不停车，避免把入口挡死。
  const civicClear = civicFrontageKeepClear(data);

  for (const road of data.roads) {
    if (road.points.length < 2) continue;
    const isWalk = road.walkway;
    const w = road.width;

    // 长椅：只人行道（walkway）。T-022 起两分支：
    //   A 有绿地/地标底面：只在离它们 ≤ benchGreenRadius 的地方放，间距 30；
    //   B 都没有：沿人行道每 benchFallbackSpacing 一张（兜底）。
    if (isWalk) {
      const anchored = ctx.benchAnchors.length > 0;
      walkRoad(road, ctx, {
        kind: 'bench',
        spacing: () => (anchored ? R.benchSpacing : R.benchFallbackSpacing),
        curb: R.benchCurbOffset,
        sides: () => [1],
        yawOf: (dir, side) => Math.atan2(-normalOf(dir, side)[1], -normalOf(dir, side)[0]),
        accept: q => baseOk(q, ctx) && !nearJunction(q, ctx, R.intersectionRadius)
          && (!anchored || nearAnchor(q, ctx.benchAnchors, R.benchGreenRadius))
          && farEnough(q, ctx.grid.bench, (anchored ? R.benchSpacing : R.benchFallbackSpacing) * 0.6),
      });
      continue;
    }

    // 路灯：主路（w ≥ 12）两侧交错；支路（6 ≤ w < 12）单侧。
    if (w >= 12) {
      walkRoad(road, ctx, {
        kind: 'lamp',
        spacing: () => R.lampSpacingMain,
        curb: R.lampCurbOffset,
        sides: i => [i % 2 === 0 ? 1 : -1],
        yawOf: (dir, side) => Math.atan2(normalOf(dir, side)[1], normalOf(dir, side)[0]),
        accept: q => baseOk(q, ctx) && farEnough(q, ctx.grid.lamp, R.lampSpacingMain * 0.6),
      });
    } else if (w >= 6) {
      walkRoad(road, ctx, {
        kind: 'lamp',
        spacing: () => R.lampSpacingSide,
        curb: R.lampCurbOffset,
        sides: () => [1],
        yawOf: (dir, side) => Math.atan2(normalOf(dir, side)[1], normalOf(dir, side)[0]),
        accept: q => baseOk(q, ctx) && farEnough(q, ctx.grid.lamp, R.lampSpacingSide * 0.6),
      });
    }

    // 电线杆：只支路（w < 12）。与路灯同侧时错开 ≥ poleLampClearance。
    if (w < 12 && w >= 6) {
      walkRoad(road, ctx, {
        kind: 'pole',
        spacing: () => R.poleSpacing,
        curb: R.poleCurbOffset,
        sides: () => [-1],
        yawOf: (dir, side) => Math.atan2(normalOf(dir, side)[1], normalOf(dir, side)[0]),
        accept: q => baseOk(q, ctx) && farEnough(q, ctx.grid.pole, R.poleSpacing * 0.6)
          && farEnough(q, ctx.grid.lamp, R.poleLampClearance),
      });
    }

    // 垃圾桶：车行道两侧人行道，间距基准 ± 抖动。
    // W-042：bin 与 bench 同在人行道，需要"bin 中心离任意 bench 中心 ≥ binBenchClearance"。
    // 但 bench 在 isWalk 分支里放、bin 在非 walkway 分支里放，同一循环内顺序取决于道路顺序，
    // 不能在这里直接查 bench。所以这里**照旧生成 bin**（保持 rnd 序列不变，bench 位置不受影响），
    // 循环结束后再统一剔除离 bench 太近的 bin（见下方"bin 净距过滤"）。
    walkRoad(road, ctx, {
      kind: 'bin',
      spacing: () => R.binSpacing + (ctx.rnd() * 2 - 1) * R.binJitter,
      curb: R.binCurbOffset,
      sides: () => [1, -1],
      yawOf: () => 0,
      accept: q => baseOk(q, ctx) && farEnough(q, ctx.grid.bin, R.binSpacing * 0.6),
    });

    // 消防栓：车行道一侧。
    walkRoad(road, ctx, {
      kind: 'hydrant',
      spacing: () => R.hydrantSpacing,
      curb: R.hydrantCurbOffset,
      sides: () => [1],
      yawOf: () => 0,
      accept: q => baseOk(q, ctx) && farEnough(q, ctx.grid.hydrant, R.hydrantSpacing * 0.6),
    });

    // 路边停车：支路（8 ≤ w < 14）单侧，随机空缺。
    if (w >= R.parkedWidthMin && w < R.parkedWidthMax) {
      walkRoad(road, ctx, {
        kind: 'parked',
        spacing: () => R.parkedSpacing,
        curb: R.parkedCurbOffset,
        inward: true,
        sides: () => [1],
        yawOf: (dir) => Math.atan2(dir[1], dir[0]),
        accept: q => {
          if (ctx.rnd() < R.parkedGapChance) return false;
          return !ctx.bld.hits(q, R.buildingClearance)
            && !civicClear.some(area => inRect(q[0], q[1], area.rect))
            && !nearJunction(q, ctx, R.parkedJunctionRadius)
            && farEnough(q, ctx.grid.parked, R.parkedSpacing * 0.6);
        },
      });
    }
  }

  // bin 净距过滤（W-042）：所有长椅已放完，剔除离"任意 bench 中心" < binBenchClearance 的 bin。
  // 只约束 bin（bench 既有规则不动）。在树/路口兜底之前做，保证后续兜底也看不到被剔除的 bin。
  // 为什么不在生成时直接拒：那样会改变 rnd 消耗顺序 → 长椅位置整体漂移（实测 bench 位移 57m）。
  // 这里只做"事后剔除"，rnd 序列与旧实现逐字节一致，bench 位置不变。
  ctx.out = removeBinsNearBenches(ctx.out, ctx.grid.bench, R.binBenchClearance);
  ctx.placed.bin = ctx.out.filter(p => p.kind === 'bin').map(p => [p.x, p.z] as Point2);
  ctx.grid.bin = new PointGrid(20);
  for (const q of ctx.placed.bin) ctx.grid.bin.add(q);

  // 第二遍：行道树必须等所有路灯/电线杆都放完，才能正确避让（顺序依赖的缺口）。
  // T-022：主路（≥12）两侧间距 12；支路只画行车方向右侧（side=+1），间距 16；人行道不种。
  for (const road of data.roads) {
    if (road.walkway || road.points.length < 2) continue;
    // 规则表的「支路」= 6 ≤ width < 12；宽度 2–5 的是服务巷道，不种行道树（与路灯/电线杆同口径）。
    if (road.width < 6) continue;
    const main = road.width >= 12;
    const base = main ? R.treeSpacingMain : R.treeSpacingSide;
    walkRoad(road, ctx, {
      kind: 'tree',
      spacing: () => base + (ctx.rnd() * 2 - 1) * R.treeJitter,
      curb: R.treeCurbOffset,
      sides: () => (main ? [1, -1] : [1]),
      yawOf: () => 0,
      accept: q => baseOk(q, ctx) && !nearJunction(q, ctx, R.intersectionRadius)
        && farEnough(q, ctx.grid.tree, base * 0.6)
        && farEnough(q, ctx.streetGrid, R.treeAvoidRadius),
    });
  }

  // 第三遍：每个路口 binIntersectionReach 米内必有一个垃圾桶（规则表要求）。缺的补在最近的车行道路缘。
  for (const j of ctx.junctions) {
    if (ctx.placed.bin.some(q => Math.hypot(q[0] - j[0], q[1] - j[1]) < R.binIntersectionReach)) continue;
    const spot = nearestCurbSpot(j, ctx);
    if (spot && baseOk(spot.p, ctx)
      && farEnough(spot.p, ctx.grid.bin, R.binSpacing * 0.6)
      && farEnough(spot.p, ctx.grid.bench, R.binBenchClearance)) {
      ctx.out.push({ kind: 'bin', x: spot.p[0], z: spot.p[1], yaw: 0, variant: Math.floor(ctx.rnd() * 4) });
      ctx.placed.bin.push(spot.p);
      ctx.grid.bin.add(spot.p);
    }
  }

  return ctx.out;
}

/**
 * 离某点最近的车行道路缘点（中心线外偏 width/2 + binCurbOffset，与垃圾桶离缘一致）。
 * 按线段投影求最近段（O(段数)），不再每 2 米采样，避免路口兜底拖慢全城计算。
 */
function nearestCurbSpot(at: Point2, ctx: Ctx): { p: Point2 } | null {
  let best: { p: Point2; d: number } | null = null;
  for (const r of ctx.roads) {
    if (r.walkway || r.points.length < 2) continue;
    for (let i = 0; i + 1 < r.points.length; i++) {
      const a = r.points[i]!, b = r.points[i + 1]!;
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const len2 = dx * dx + dz * dz;
      if (len2 < 1e-9) continue;
      const t = Math.max(0, Math.min(1, ((at[0] - a[0]) * dx + (at[1] - a[1]) * dz) / len2));
      const q: Point2 = [a[0] + dx * t, a[1] + dz * t];
      const d = Math.hypot(q[0] - at[0], q[1] - at[1]);
      if (best === null || d < best.d) {
        const len = Math.sqrt(len2);
        const n = normalOf([dx / len, dz / len], 1);
        const off = r.width / 2 + ctx.rules.binCurbOffset;
        best = { p: [q[0] + n[0] * off, q[1] + n[1] * off], d };
      }
    }
  }
  return best ? { p: best.p } : null;
}
