/**
 * 道路标线（T-017，2026-11-25）：中线（虚线 / 双黄实线）+ 斑马线 + 停止线，全部烘成一个几何。
 *
 * 为什么合成一个 geometry：整城标线是"一层薄漆"，一次 draw call 画完最省；颜色用顶点色区分白/黄。
 * 贴地在 `opts.y ?? 0.02`（比路面高 2cm 防 z-fighting），全是水平四边形，法线 +Y。
 *
 * 只画车行道（`road.walkway === false`）；人行道一条线都不画。
 * 口径（按任务书）：
 * - 中线：12 ≤ width < 20 画白色虚线（段 4m / 隔 6m / 宽 0.15m）；width ≥ 20 画双黄实线（两条 0.15m、间距 0.3m）；
 * - 斑马线：车行道中心线在路口相交处，每条道路**两侧各一组**；条纹 0.45m 宽、间隔 0.6m、长 = 路宽 − 1m；
 *   条数 = floor((width − 1) / 1.05)（与任务验收式一致）；
 * - 停止线：斑马线靠路口一侧再外 1.5m、宽 0.3m、只画行车方向右侧半幅。
 *
 * 说明：为了让单测能查"条数 / 半幅 / 虚线长度"，这里把四边形先生成成 `markingQuads()`（纯数据），
 * 再由 `roadMarkings()` 烘成 BufferGeometry。渲染与放置由 Lead 接入。
 */

import * as THREE from 'three';
import type { CityData, CityRoad, Point2 } from '../data';
import { civicEntrancePlazas } from './entrance';

export type MarkingRole = 'center' | 'crossing' | 'stop';
export type MarkingColor = 'white' | 'yellow';

export const MARKING_COLORS = { white: 0xf4f2ec, yellow: 0xe2b84a } as const;

/** 一个水平四边形（xz 平面，逆时针朝上）。 */
export interface MarkingQuad {
  role: MarkingRole;
  color: MarkingColor;
  corners: [Point2, Point2, Point2, Point2];
}

export interface MarkingCounts { center: number; crossing: number; stop: number }

/* ---------------- 小工具 ---------------- */

function len(a: Point2, b: Point2): number { return Math.hypot(b[0] - a[0], b[1] - a[1]); }

/** 沿折线取位置与单位方向。 */
function pointAlong(pts: readonly Point2[], at: number): { p: Point2; dir: Point2 } {
  let remain = Math.max(0, at);
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]!, b = pts[i + 1]!;
    const d = len(a, b);
    if (d < 1e-9) continue;
    if (remain <= d) {
      const t = remain / d;
      return { p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], dir: [(b[0] - a[0]) / d, (b[1] - a[1]) / d] };
    }
    remain -= d;
  }
  const lastA = pts[pts.length - 2] ?? pts[0] ?? [0, 0];
  const lastB = pts[pts.length - 1] ?? lastA;
  const d = len(lastA, lastB) || 1;
  return { p: lastB, dir: [(lastB[0] - lastA[0]) / d, (lastB[1] - lastA[1]) / d] };
}

/** 折线总长。 */
function polylineLength(pts: readonly Point2[]): number {
  let total = 0;
  for (let i = 0; i + 1 < pts.length; i++) total += len(pts[i]!, pts[i + 1]!);
  return total;
}

/**
 * 以中心 `p`、方向 `dir`、法向 `n` 生成矩形四角：
 * 沿 dir 半长 `halfAlong`，沿 n 半宽 `halfAcross`。
 */
function quadAt(p: Point2, dir: Point2, n: Point2, halfAlong: number, halfAcross: number): [Point2, Point2, Point2, Point2] {
  const ax = dir[0] * halfAlong, az = dir[1] * halfAlong;
  const bx = n[0] * halfAcross, bz = n[1] * halfAcross;
  return [
    [p[0] - ax - bx, p[1] - az - bz],
    [p[0] + ax - bx, p[1] + az - bz],
    [p[0] + ax + bx, p[1] + az + bz],
    [p[0] - ax + bx, p[1] - az + bz],
  ];
}

/** 左侧法向（与 placement.ts 同口径：x 东、z 南）。 */
function leftNormal(dir: Point2): Point2 { return [-dir[1], dir[0]]; }

/** 两条线段交点参数（返回 T 与 U）；不相交返回 null。 */
function segHit(a1: Point2, a2: Point2, b1: Point2, b2: Point2): { t: number; u: number; p: Point2 } | null {
  const d = (a2[0] - a1[0]) * (b2[1] - b1[1]) - (a2[1] - a1[1]) * (b2[0] - b1[0]);
  if (Math.abs(d) < 1e-9) return null;
  const t = ((b1[0] - a1[0]) * (b2[1] - b1[1]) - (b1[1] - a1[1]) * (b2[0] - b1[0])) / d;
  const u = ((b1[0] - a1[0]) * (a2[1] - a1[1]) - (b1[1] - a1[1]) * (a2[0] - a1[0])) / d;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return { t, u, p: [a1[0] + (a2[0] - a1[0]) * t, a1[1] + (a2[1] - a1[1]) * t] };
}

/** 路口：`at` 到道路起点弧长、两条道路的下标与交点、以及对方路宽的一半（决定中线让路距离）。 */
interface Junction { p: Point2; road: [number, number]; at: [number, number]; halfW: [number, number] }

function junctionsOf(roads: readonly CityRoad[]): Junction[] {
  const out: Junction[] = [];
  const seen = new Set<string>();
  const drive = roads.map((r, i) => ({ r, i })).filter(x => !x.r.walkway && x.r.points.length >= 2);
  for (let a = 0; a < drive.length; a++) {
    for (let b = a + 1; b < drive.length; b++) {
      const A = drive[a]!, B = drive[b]!;
      // 先算 A 的累计弧长，便于把命中点换成 at。
      for (let ia = 0; ia + 1 < A.r.points.length; ia++) {
        for (let ib = 0; ib + 1 < B.r.points.length; ib++) {
          const hit = segHit(A.r.points[ia]!, A.r.points[ia + 1]!, B.r.points[ib]!, B.r.points[ib + 1]!);
          if (!hit) continue;
          const key = `${Math.round(hit.p[0] / 0.5)},${Math.round(hit.p[1] / 0.5)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          let atA = 0;
          for (let k = 0; k < ia; k++) atA += len(A.r.points[k]!, A.r.points[k + 1]!);
          atA += len(A.r.points[ia]!, hit.p);
          let atB = 0;
          for (let k = 0; k < ib; k++) atB += len(B.r.points[k]!, B.r.points[k + 1]!);
          atB += len(B.r.points[ib]!, hit.p);
          out.push({
            p: hit.p,
            road: [A.i, B.i],
            at: [atA, atB],
            halfW: [A.r.width / 2, B.r.width / 2],
          });
        }
      }
    }
  }
  return out;
}

/* ---------------- 四边形生成 ---------------- */

const DASH_LEN = 4;
const DASH_GAP = 6;
const LINE_W = 0.15;
const CROSS_W = 0.45;
const CROSS_GAP = 0.6;
const CROSS_PITCH = CROSS_W + CROSS_GAP; // 1.05
const STOP_W = 0.3;
const CROSS_SETBACK = 2;   // 离路口中心 width/2 + 2
const STOP_SETBACK = 1.5;  // 斑马线外侧 1.5m

/** 斑马线沿行车方向的深度：条数 × 1.05（条数见任务式 floor((w−1)/1.05)）。 */
function bandDepthOf(width: number): number {
  return Math.floor((width - 1) / CROSS_PITCH) * CROSS_PITCH;
}

/** 中线必须让路的弧长区间（某路口在道路上占用的范围）。 */
interface Interval { from: number; to: number }

/** 某个路口在一条道路上需要空出来的范围：对方半宽 + 2 + 本路斑马线深度 + 停止线外 1.5 与线宽 0.3。 */
function centerGap(at: number, otherHalfW: number, width: number): Interval {
  const clear = otherHalfW + CROSS_SETBACK + bandDepthOf(width) + STOP_SETBACK + STOP_W;
  return { from: at - clear, to: at + clear };
}

/** 一段弧长区间扣掉若干禁区后的可用子区间。 */
function subtract(spans: Interval[], gaps: readonly Interval[]): Interval[] {
  let out = spans.slice();
  for (const gap of gaps) {
    const next: Interval[] = [];
    for (const s of out) {
      if (gap.to <= s.from || gap.from >= s.to) { next.push(s); continue; }
      if (gap.from > s.from) next.push({ from: s.from, to: gap.from });
      if (gap.to < s.to) next.push({ from: gap.to, to: s.to });
    }
    out = next;
  }
  return out;
}

/** 一条道路的中线（虚线或双黄实线）；`gaps` 是路口禁区（区间内的中线不画）。 */
function centerQuads(road: CityRoad, gaps: readonly Interval[]): MarkingQuad[] {
  const out: MarkingQuad[] = [];
  const pts = road.points;
  const total = polylineLength(pts);
  if (road.width >= 20) {
    // 双黄实线：按折线段切，再按路口禁区切段（一条段可被切开成多条）。
    const whole: Interval[] = [];
    let at = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      const segLen = len(pts[i]!, pts[i + 1]!);
      if (segLen < 1e-6) continue;
      whole.push({ from: at, to: at + segLen });
      at += segLen;
    }
    for (const offset of [-0.225, 0.225]) {
      for (const span of subtract(whole, gaps)) {
        const segLen = span.to - span.from;
        if (segLen < 1e-6) continue;
        const { p, dir } = pointAlong(pts, (span.from + span.to) / 2);
        const n = leftNormal(dir);
        const mid: Point2 = [p[0] + n[0] * offset, p[1] + n[1] * offset];
        out.push({ role: 'center', color: 'yellow', corners: quadAt(mid, dir, n, segLen / 2, LINE_W / 2) });
      }
    }
    return out;
  }
  // 白色虚线：段 4、隔 6；整段落在禁区里的直接跳过（任务批注要求"虚线跳过落在区间里的段"）。
  for (let at = 0; at < total; at += DASH_LEN + DASH_GAP) {
    const from = at, to = Math.min(at + DASH_LEN, total);
    if (to - from < 1e-6) continue;
    if (gaps.some(g => from < g.to && to > g.from)) continue;
    const { p, dir } = pointAlong(pts, (from + to) / 2);
    out.push({ role: 'center', color: 'white', corners: quadAt(p, dir, leftNormal(dir), (to - from) / 2, LINE_W / 2) });
  }
  return out;
}

/** 一个路口在一条道路上两侧的斑马线 + 停止线。 */
function crossingQuadsFor(road: CityRoad, at: number, total: number): MarkingQuad[] {
  const out: MarkingQuad[] = [];
  const halfW = road.width / 2;
  const bandDepth = Math.floor((road.width - 1) / CROSS_PITCH) * CROSS_PITCH;
  const stripes = Math.floor((road.width - 1) / CROSS_PITCH);
  if (stripes <= 0 || bandDepth <= 0) return out;
  const acrossHalf = (road.width - 1) / 2;
  for (const side of [1, -1] as const) {
    // 斑马线靠近路口的一条边：离路口中心 halfW + 2，向远离路口方向展开 bandDepth。
    const near = at + side * (halfW + CROSS_SETBACK);
    const outer = near + side * (bandDepth + STOP_SETBACK + STOP_W);
    // 路口离端点不够放整组（斑马线 + 停止线）时这一侧整组不画——不把几何夹到端点上叠一组。
    if (near < 0 || near > total || outer < 0 || outer > total) continue;
    const { p, dir } = pointAlong(road.points, near);
    const n = leftNormal(dir);
    for (let i = 0; i < stripes; i++) {
      const centerAlong = side * (CROSS_W / 2 + i * CROSS_PITCH);
      const c: Point2 = [p[0] + dir[0] * centerAlong, p[1] + dir[1] * centerAlong];
      out.push({ role: 'crossing', color: 'white', corners: quadAt(c, dir, n, CROSS_W / 2, acrossHalf) });
    }
    // 停止线：斑马线**外侧**（远离路口那侧）再 1.5m，宽 0.3，只画行车方向右侧半幅。
    const sp = pointAlong(road.points, near + side * (bandDepth + STOP_SETBACK + STOP_W / 2));
    const sn = leftNormal(sp.dir);
    const right: Point2 = [-sn[0], -sn[1]]; // 行车方向右侧
    const acrossFrom = 0.15;
    const acrossTo = halfW - 0.15;
    if (acrossTo > acrossFrom) {
      const mid: Point2 = [
        sp.p[0] + right[0] * (acrossFrom + acrossTo) / 2,
        sp.p[1] + right[1] * (acrossFrom + acrossTo) / 2,
      ];
      out.push({ role: 'stop', color: 'white', corners: quadAt(mid, sp.dir, sn, STOP_W / 2, (acrossTo - acrossFrom) / 2) });
    }
  }
  return out;
}

/**
 * 地标入口的过街斑马线（T-civic）：路口之外的**路段中段**过街。
 *
 * 为什么需要单独一组：现有斑马线只在两条车行道相交的路口画（`junctionsOf`），
 * 市民中心正门跨的是一条笔直服务道，没有路口 ⇒ 一条线都没有，行人过街没有任何标线。
 * 这里从 `civicEntrancePlazas()` 拿门法向与最近车行道，在门轴上补一组标准斑马线
 * （0.45m 条宽 / 0.6m 间隔，与路口斑马线同一套常数）。
 */
function entranceCrossingQuads(
  data: Pick<CityData, 'roads'> & Partial<Pick<CityData, 'interiors' | 'buildings'>>,
): MarkingQuad[] {
  const out: MarkingQuad[] = [];
  for (const plaza of civicEntrancePlazas(data)) {
    const { center, dir, halfAlong, halfAcross } = plaza.crossing;
    const n = leftNormal(dir);
    const stripes = Math.floor((halfAlong * 2) / CROSS_PITCH);
    if (stripes <= 0) continue;
    const span = stripes * CROSS_PITCH;
    for (let i = 0; i < stripes; i++) {
      const along = -span / 2 + CROSS_PITCH / 2 + i * CROSS_PITCH;
      const c: Point2 = [center[0] + dir[0] * along, center[1] + dir[1] * along];
      out.push({ role: 'crossing', color: 'white', corners: quadAt(c, dir, n, CROSS_W / 2, halfAcross) });
    }
  }
  return out;
}

/** 生成全部标线四边形（纯数据，给单测与 roadMarkings 共用）。 */
export function markingQuads(
  data: Pick<CityData, 'roads'> & Partial<Pick<CityData, 'interiors' | 'buildings'>>,
): MarkingQuad[] {
  const quads: MarkingQuad[] = [];
  const junctions = junctionsOf(data.roads);

  // 每条路在自己的每个路口前后留出中线禁区（对方半宽 + 斑马线 + 停止线），中线不许穿路口。
  const gaps: Interval[][] = data.roads.map(() => []);
  for (const j of junctions) {
    for (let k = 0; k < 2; k++) {
      const roadIndex = j.road[k]!;
      const road = data.roads[roadIndex];
      if (!road || road.walkway) continue;
      gaps[roadIndex]!.push(centerGap(j.at[k]!, j.halfW[1 - k]!, road.width));
    }
  }

  data.roads.forEach((road, index) => {
    if (road.walkway || road.points.length < 2) return;
    if (road.width >= 12) quads.push(...centerQuads(road, gaps[index]!));
  });

  for (const j of junctions) {
    for (let k = 0; k < 2; k++) {
      const road = data.roads[j.road[k]!];
      if (!road || road.walkway) continue;
      quads.push(...crossingQuadsFor(road, j.at[k]!, polylineLength(road.points)));
    }
  }
  quads.push(...entranceCrossingQuads(data));
  return quads;
}

/** 烘成一个 BufferGeometry（顶点色 + 法线 +Y）。 */
export function roadMarkings(
  data: Pick<CityData, 'roads'> & Partial<Pick<CityData, 'interiors' | 'buildings'>>,
  opts: { y?: number } = {},
): { geometry: THREE.BufferGeometry; triangles: number; counts: MarkingCounts } {
  const y = opts.y ?? 0.02;
  const quads = markingQuads(data);
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const counts: MarkingCounts = { center: 0, crossing: 0, stop: 0 };
  const rgb = (hex: number): [number, number, number] => [
    ((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255,
  ];
  for (const q of quads) {
    counts[q.role] += 1;
    // 逆时针朝上：c0,c2,c1 + c0,c3,c2（见文件头 quadAt 注释）。
    for (const idx of [0, 2, 1, 0, 3, 2]) {
      const p = q.corners[idx]!;
      positions.push(p[0], y, p[1]);
      normals.push(0, 1, 0);
      const [r, g, b] = rgb(MARKING_COLORS[q.color]);
      colors.push(r, g, b);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeBoundingBox();
  return { geometry, triangles: quads.length * 2, counts };
}