/**
 * 城中村拼楼器（T-048）：把 `category === 'urban_village'` 的楼外皮换成 `uv_` 组件（岗厦村 63 栋）。
 *
 * 只产出**摆放表**，不挂场景、不加载资产；同一 module#variant 由调用方合成一个 InstancedMesh。
 *
 * 三条已拍板口径（Lead 2026-11-27，见任务文件「Lead 批注」）：
 * - **不打退台**：视觉体＝原始外轮廓 × 高度直棱柱。`massing` 的退台是塔楼语法，城中村这边没有
 *   水平收边件，用退台会在台阶面开口；碰撞/内芯仍由 `buildingGeometry` 外皮提供。
 * - **无角件**：每条边按 round(边长/3.0) 铺满宽面板（sx = width/3），转角两个墙盒自然交叠，
 *   不留缝，也不把 3.0m 开间拉宽。
 * - **电线**（拍板 B：走街道层预算，不进 90 万组件预算）：只连两栋都已处理的楼；两墙最近点的
 *   中点、本地 X 沿巷、`sx = gap/3`、每隔 2 层（y=6/12/18…）一根。
 * - **屋顶件只落在内芯屋顶面**（0.72 轮廓）上：铁皮棚/水塔要四角都在屋顶板内、离板边 ≥0.1m，
 *   且两件互不重叠；小屋顶放不下就不放——宁可少一件，也不让棚子/水塔悬在墙与内芯之间的空环上。
 *   这两条是城中村视觉返工（T-148）加的：旧口径只检查锚点在轮廓内、两件偏移固定，实测福田
 *   8/79 件悬空、31/48 栋棚与水塔穿模。
 *
 * 组件约定（`world/tools/blender/kit/build_village.py`）：3.0m 开间 × 3.0m 层高、底中心锚点、
 * 外挑在本地 +Z（与 tw_ 同向）。颜色：uv_window v1=TILE `0xE9E6DE` / v2=CEMENT `0xB9B5AC` /
 * v3=PALE `0xE7DDB8`；**ac、blank 的 v1=CEMENT，balcony 的 v1=TILE** —— 变体号与颜色的对应
 * 顺序不是一个，映射集中在 `detailVariant()`，否则同一栋楼会混进错色块。
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { CityBuilding, CityData, Point2 } from './data';
import { categoryOf } from './facade-grammar';
import type { KitRegistry } from './kit-registry';
import { buildingBounds } from './landmark';
import { buildingGeometry, landmarkProfiles } from './geometry';
import { buildMassingContext } from './massing';
import { stableHash } from './materials';

export const VILLAGE_KIT = {
  bay: 3.0,
  floor: 3.0,
  /** OSM 偏转 17° 的平行四边形仍是方盒子；T-037 的 15° 对城中村太严（Lead 拍板 20°）。 */
  angleTolerance: 20,
  /** 只算组件 + 屋顶；电线按街道件单独报（拍板 B）。 */
  triangleBudget: 900_000,
  drawCallBudget: 30,
  shopPercent: 70,
  shedPercent: 60,
  /** 两栋楼间距 < 4m 才拉电线。 */
  wireGap: 4.0,
  wireFloorStep: 2,
  wallVariants: 3,
  /** 顶部余量小于这个高度就不补实墙条（省一层退化几何）。 */
  minRemainder: 0.05,
  coreScale: 0.72,
} as const;

export interface VillageKitPlacement {
  moduleId: string;
  variant: string;
  matrix: THREE.Matrix4;
}

export interface VillageKitStats {
  /** categoryOf() 判定为 urban_village 的楼（福田 63 栋）。 */
  eligible: number;
  /** 实际生成组件的楼。 */
  processed: number;
  /** 非直角轮廓（>20°），保持原体块。 */
  skipped: number;
  /** 组件预算放不下的楼（正常为 0：拍板 B 后 48 栋合计 895,128 ≤ 90 万）。 */
  skippedBudget: number;
  /** 含电线的摆放数（挂载后按 module#variant 合成 InstancedMesh）。 */
  placements: number;
  /** 组件 + 屋顶三角（不含电线）。 */
  triangles: number;
  /** 不同 moduleId#variant 组数（含电线组）。 */
  drawCalls: number;
  wires: number;
  /** 电线三角（街道层预算，单独报）。 */
  wireTriangles: number;
  buildingIds: string[];
}

export interface VillageKitLayout {
  placements: VillageKitPlacement[];
  stats: VillageKitStats;
}

interface Edge {
  a: Point2;
  b: Point2;
  length: number;
  nx: number;
  nz: number;
  sign: number;
}

interface Bay {
  center: Point2;
  width: number;
}

interface Closest {
  distance: number;
  dx: number;
  dz: number;
  midX: number;
  midZ: number;
}

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const DEG = Math.PI / 180;

function signedArea(ring: readonly Point2[]): number {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area / 2;
}

/** 去重闭合点/共线中间点；与 tower-kit 同一套口径（OSM 常见重复点，不是转角）。 */
function cleanRing(ring: readonly Point2[]): Point2[] {
  const points: Point2[] = [];
  for (const point of ring) {
    const previous = points[points.length - 1];
    if (previous && Math.hypot(point[0] - previous[0], point[1] - previous[1]) < 1e-6) continue;
    points.push([point[0], point[1]]);
  }
  if (points.length > 1) {
    const first = points[0]!, last = points[points.length - 1]!;
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-6) points.pop();
  }
  let changed = true;
  while (changed && points.length > 3) {
    changed = false;
    for (let i = 0; i < points.length; i++) {
      const a = points[(i - 1 + points.length) % points.length]!;
      const b = points[i]!, c = points[(i + 1) % points.length]!;
      const abx = b[0] - a[0], abz = b[1] - a[1], bcx = c[0] - b[0], bcz = c[1] - b[1];
      const cross = abx * bcz - abz * bcx;
      const dot = abx * bcx + abz * bcz;
      if (dot > 0 && Math.abs(cross) <= 1e-7 * Math.hypot(abx, abz) * Math.hypot(bcx, bcz)) {
        points.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return points;
}

/** 相邻边方向与 90° 的最大偏差（度）。 */
function angleDeviation(ring: readonly Point2[]): number {
  let worst = 0;
  for (let i = 0; i < ring.length; i++) {
    const previous = ring[(i - 1 + ring.length) % ring.length]!;
    const point = ring[i]!, next = ring[(i + 1) % ring.length]!;
    const ax = point[0] - previous[0], az = point[1] - previous[1];
    const bx = next[0] - point[0], bz = next[1] - point[1];
    const la = Math.hypot(ax, az), lb = Math.hypot(bx, bz);
    if (la < 1e-6 || lb < 1e-6) return 180;
    const cosine = Math.max(-1, Math.min(1, (ax * bx + az * bz) / (la * lb)));
    worst = Math.max(worst, Math.abs(Math.acos(cosine) / DEG - 90));
  }
  return worst;
}

function ringEdges(ring: readonly Point2[], sign: number): Edge[] {
  return ring.map((a, index) => {
    const b = ring[(index + 1) % ring.length]!;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const length = Math.hypot(dx, dz) || 1;
    return { a, b, length, nx: sign * dz / length, nz: -sign * dx / length, sign };
  });
}

/** 满宽面板：开间按 round(长度/3.0) 均分，余量摊到每个面板（不拉宽单个到 6m）。 */
function bays(edge: Edge): Bay[] {
  const count = Math.max(1, Math.round(edge.length / VILLAGE_KIT.bay));
  const width = edge.length / count;
  const dx = (edge.b[0] - edge.a[0]) / edge.length;
  const dz = (edge.b[1] - edge.a[1]) / edge.length;
  return Array.from({ length: count }, (_, index): Bay => {
    const along = width * (index + 0.5);
    return { center: [edge.a[0] + dx * along, edge.a[1] + dz * along], width };
  });
}

/** 面板：底边中点在墙线上，本地 +Z 对外法线，Y 按层高/余量缩放。 */
function panel(
  moduleId: string,
  variant: string,
  edge: Edge,
  bay: Bay,
  y: number,
  height: number,
  nativeHeight: number = VILLAGE_KIT.floor,
): VillageKitPlacement {
  const dx = (edge.b[0] - edge.a[0]) / edge.length;
  const dz = (edge.b[1] - edge.a[1]) / edge.length;
  const xAxis = new THREE.Vector3(-edge.sign * dx, 0, -edge.sign * dz);
  const yAxis = Y_AXIS.clone();
  const zAxis = new THREE.Vector3().crossVectors(xAxis, yAxis).normalize();
  const matrix = new THREE.Matrix4().makeBasis(
    xAxis.multiplyScalar(bay.width / VILLAGE_KIT.bay),
    yAxis.multiplyScalar(height / nativeHeight),
    zAxis,
  );
  matrix.setPosition(bay.center[0], y, bay.center[1]);
  return { moduleId, variant, matrix };
}

/** 整栋一种外墙颜色：1=TILE 2=CEMENT 3=PALE。 */
function wallColor(buildingId: string): number {
  return 1 + stableHash(`${buildingId}#wall`) % VILLAGE_KIT.wallVariants;
}

/** ac / blank / balcony 的变体号与颜色顺序不同（见 build_village.py）；PALE 没有对应件，退回 TILE。 */
function detailVariant(moduleId: string, color: number): string {
  const tile = color === 1 || color === 3;
  if (moduleId === 'uv_balcony') return tile ? 'v1' : 'v2';
  return tile ? 'v2' : 'v1';
}

function upperUnit(buildingId: string, floor: number, edge: number, bay: number): { moduleId: string; variant: string } {
  const color = wallColor(buildingId);
  const roll = stableHash(`${buildingId}#f${floor}#e${edge}#b${bay}`) % 20;
  if (roll < 10) return { moduleId: 'uv_window', variant: `v${color}` };
  if (roll < 15) return { moduleId: 'uv_window_ac', variant: detailVariant('uv_window_ac', color) };
  if (roll < 18) return { moduleId: 'uv_balcony', variant: detailVariant('uv_balcony', color) };
  return { moduleId: 'uv_blank', variant: detailVariant('uv_blank', color) };
}

function groundUnit(buildingId: string, edge: number, bay: number): { moduleId: string; variant: string } {
  if (stableHash(`${buildingId}#g#e${edge}#b${bay}`) % 100 < VILLAGE_KIT.shopPercent) {
    const sign = 1 + stableHash(`${buildingId}#shop#e${edge}#b${bay}`) % 3;
    return { moduleId: 'uv_shop', variant: `v${sign}` };
  }
  return { moduleId: 'uv_stair_door', variant: 'v1' };
}

function evenOdd(x: number, z: number, ring: readonly Point2[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i]![0], zi = ring[i]![1], xj = ring[j]![0], zj = ring[j]![1];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** 屋顶件足迹（与 registry bounds 同口径：X ±x、Z 进深 -zBack..zFront；锚点在底中心）。 */
const ROOF_PROP_FOOTPRINT = {
  uv_roof_shed: { x: 1.575, zBack: 1.275, zFront: 1.075 },
  uv_roof_tank: { x: 0.75, zBack: 0.75, zFront: 0.75 },
} as const;

/** 屋顶件四角离屋顶板边的最小距离；小于它就当作会悬挑。 */
const ROOF_PROP_MARGIN = 0.1;

/** 点到轮廓边界的最短距离（只在点位于轮廓内时有意义）。 */
function distanceToRing(ring: readonly Point2[], x: number, z: number): number {
  let best = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const lengthSquared = dx * dx + dz * dz;
    const t = lengthSquared > 0
      ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / lengthSquared))
      : 0;
    best = Math.min(best, Math.hypot(x - (a[0] + dx * t), z - (a[1] + dz * t)));
  }
  return best;
}

/**
 * 屋顶板：内芯（0.72）顶面——挂载时屋顶件坐的是这块面，不是原始外轮廓。
 * 放到外轮廓上就会悬在「墙皮—内芯」之间的空环上（T-089 视觉返工，实测福田有 8/79 件悬空）。
 * 缩放中心与 `villageKitCoreGeometry` 一致（buildingBounds 中心）。
 */
function roofPlate(building: CityBuilding, ring: readonly Point2[]): Point2[] {
  const center = buildingBounds(building);
  const scale = VILLAGE_KIT.coreScale;
  return ring.map(point => [
    center.x + (point[0] - center.x) * scale,
    center.z + (point[1] - center.z) * scale,
  ] as Point2);
}

/** 四个脚印角都在屋顶板内，且离板边 ≥ ROOF_PROP_MARGIN。 */
function fitsOnPlate(
  plate: readonly Point2[],
  x: number,
  z: number,
  yaw: number,
  footprint: { x: number; zBack: number; zFront: number },
): boolean {
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  const corners: [number, number][] = [
    [-footprint.x, -footprint.zBack], [footprint.x, -footprint.zBack],
    [-footprint.x, footprint.zFront], [footprint.x, footprint.zFront],
  ];
  for (const [lx, lz] of corners) {
    const wx = x + cos * lx + sin * lz;
    const wz = z - sin * lx + cos * lz;
    if (!evenOdd(wx, wz, plate) || distanceToRing(plate, wx, wz) < ROOF_PROP_MARGIN) return false;
  }
  return true;
}

/**
 * 屋顶两件：60% 铁皮加建棚 + 每栋 1 个水塔。
 * 位置在「沿最长边 / 外法线」本地系里按 1m 网格找：铁皮棚取离形心最近的合法位，
 * 水塔取离棚最远（没棚时取离形心最近）的合法位；两件足迹不重叠，放不下就不放。
 */
function roofPlacements(building: CityBuilding, ring: readonly Point2[], edges: readonly Edge[]): VillageKitPlacement[] {
  const id = building.id;
  const out: VillageKitPlacement[] = [];
  const y = building.height;
  const plate = roofPlate(building, ring);
  const cx = ring.reduce((sum, point) => sum + point[0], 0) / ring.length;
  const cz = ring.reduce((sum, point) => sum + point[1], 0) / ring.length;
  const anchor = edges.reduce((best, edge) => edge.length > best.length ? edge : best, edges[0]!);
  const tx = (anchor.b[0] - anchor.a[0]) / anchor.length;
  const tz = (anchor.b[1] - anchor.a[1]) / anchor.length;
  const nx = anchor.nx, nz = anchor.nz;
  const yaw = Math.atan2(nx, nz);

  // 候选偏移：屋顶板投影到本地系后的 1m 网格，按离形心由近到远排序（确定性）。
  const offsets: [number, number][] = [];
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const point of plate) {
    const dx = point[0] - cx, dz = point[1] - cz;
    const ox = dx * tx + dz * tz;
    const oz = dx * nx + dz * nz;
    minX = Math.min(minX, ox); maxX = Math.max(maxX, ox);
    minZ = Math.min(minZ, oz); maxZ = Math.max(maxZ, oz);
  }
  for (let ox = Math.ceil(minX); ox <= Math.floor(maxX); ox++) {
    for (let oz = Math.ceil(minZ); oz <= Math.floor(maxZ); oz++) offsets.push([ox, oz]);
  }
  if (!offsets.length) offsets.push([0, 0]);
  offsets.sort((a, b) => (Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1])) || (a[0] - b[0]) || (a[1] - b[1]));

  const world = (ox: number, oz: number): Point2 => [cx + tx * ox + nx * oz, cz + tz * ox + nz * oz];
  const place = (moduleId: string, variant: string, ox: number, oz: number): VillageKitPlacement => {
    const [x, z] = world(ox, oz);
    return {
      moduleId,
      variant,
      matrix: new THREE.Matrix4().compose(
        new THREE.Vector3(x, y, z),
        new THREE.Quaternion().setFromAxisAngle(Y_AXIS, yaw),
        new THREE.Vector3(1, 1, 1),
      ),
    };
  };

  const shedFootprint = ROOF_PROP_FOOTPRINT.uv_roof_shed;
  let shedAt: [number, number] | null = null;
  if (stableHash(`${id}#shed`) % 100 < VILLAGE_KIT.shedPercent) {
    for (const [ox, oz] of offsets) {
      const [x, z] = world(ox, oz);
      if (!fitsOnPlate(plate, x, z, yaw, shedFootprint)) continue;
      shedAt = [ox, oz];
      out.push(place('uv_roof_shed', stableHash(`${id}#shed-v`) % 2 ? 'v1' : 'v2', ox, oz));
      break;
    }
  }

  // 水塔：棚存在时取离棚最远；否则取离形心最近（offsets 已按距离排序，首个合法位即可）。
  const tankFootprint = ROOF_PROP_FOOTPRINT.uv_roof_tank;
  let tankAt: [number, number] | null = null;
  let tankAway = -Infinity;
  for (const [ox, oz] of offsets) {
    const [x, z] = world(ox, oz);
    if (!fitsOnPlate(plate, x, z, yaw, tankFootprint)) continue;
    if (shedAt) {
      const [sx, sz] = shedAt;
      const apartX = Math.abs(ox - sx) >= shedFootprint.x + tankFootprint.x + ROOF_PROP_MARGIN;
      const apartZ = (oz + tankFootprint.zBack <= sz - shedFootprint.zBack - ROOF_PROP_MARGIN)
        || (oz - tankFootprint.zBack >= sz + shedFootprint.zFront + ROOF_PROP_MARGIN);
      if (!apartX && !apartZ) continue;
      const away = Math.hypot(ox - sx, oz - sz);
      if (away <= tankAway + 1e-9) continue;
      tankAway = away;
      tankAt = [ox, oz];
      continue;
    }
    tankAt = [ox, oz];
    break;
  }
  if (tankAt) out.push(place('uv_roof_tank', 'v1', tankAt[0], tankAt[1]));
  return out;
}

function buildingPlacements(building: CityBuilding): VillageKitPlacement[] {
  const out: VillageKitPlacement[] = [];
  const source = cleanRing(building.rings[0]!);
  const sign = signedArea(source) > 0 ? 1 : -1;
  const edges = ringEdges(source, sign);
  const bayLists = edges.map(edge => bays(edge));
  const height = building.height;
  const floorCount = Math.max(1, Math.floor(height / VILLAGE_KIT.floor + 1e-9));

  // 首层：70% 卷帘门小店 / 30% 铁门，每栋至少 1 个楼梯门。
  const ground: { edge: number; bay: number; unit: { moduleId: string; variant: string } }[] = [];
  for (let e = 0; e < edges.length; e++) {
    for (let b = 0; b < bayLists[e]!.length; b++) ground.push({ edge: e, bay: b, unit: groundUnit(building.id, e, b) });
  }
  if (!ground.some(item => item.unit.moduleId === 'uv_stair_door')) {
    const pick = stableHash(`${building.id}#stair`) % ground.length;
    ground[pick]!.unit = { moduleId: 'uv_stair_door', variant: 'v1' };
  }
  for (const item of ground) {
    const bay = bayLists[item.edge]![item.bay]!;
    out.push(panel(item.unit.moduleId, item.unit.variant, edges[item.edge]!, bay, 0, Math.min(VILLAGE_KIT.floor, height)));
  }

  // 标准层：3.0m 模数；顶部余量用实墙条（不把窗户竖向压扁）。
  for (let floor = 1; floor < floorCount; floor++) {
    const y = floor * VILLAGE_KIT.floor;
    const band = Math.min(VILLAGE_KIT.floor, height - y);
    for (let e = 0; e < edges.length; e++) {
      for (let b = 0; b < bayLists[e]!.length; b++) {
        const unit = upperUnit(building.id, floor, e, b);
        out.push(panel(unit.moduleId, unit.variant, edges[e]!, bayLists[e]![b]!, y, band));
      }
    }
  }
  const remainder = height - floorCount * VILLAGE_KIT.floor;
  if (remainder > VILLAGE_KIT.minRemainder) {
    const color = wallColor(building.id);
    const variant = detailVariant('uv_blank', color);
    const y = floorCount * VILLAGE_KIT.floor;
    for (let e = 0; e < edges.length; e++) {
      for (const bay of bayLists[e]!) out.push(panel('uv_blank', variant, edges[e]!, bay, y, remainder));
    }
  }
  out.push(...roofPlacements(building, source, edges));
  return out;
}

function pointSegment(point: Point2, a: Point2, b: Point2): { distance: number; at: Point2 } {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const lengthSquared = dx * dx + dz * dz;
  const t = lengthSquared > 0
    ? Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / lengthSquared))
    : 0;
  const at: Point2 = [a[0] + dx * t, a[1] + dz * t];
  return { distance: Math.hypot(point[0] - at[0], point[1] - at[1]), at };
}

/** 两条轮廓的最近距离与最近点（端点投影取最小；楼与楼不相交，够用且比解方程稳）。 */
function closestBetween(first: readonly Point2[], second: readonly Point2[]): Closest | null {
  let best = Infinity;
  let pa: Point2 | null = null, pb: Point2 | null = null;
  for (let i = 0; i < first.length; i++) {
    const a1 = first[i]!, a2 = first[(i + 1) % first.length]!;
    for (let j = 0; j < second.length; j++) {
      const b1 = second[j]!, b2 = second[(j + 1) % second.length]!;
      for (const [point, from, to, flip] of [[a1, b1, b2, false], [a2, b1, b2, false],
        [b1, a1, a2, true], [b2, a1, a2, true]] as const) {
        const hit = pointSegment(point as Point2, from as Point2, to as Point2);
        if (hit.distance < best) {
          best = hit.distance;
          pa = flip ? hit.at : (point as Point2);
          pb = flip ? (point as Point2) : hit.at;
        }
      }
    }
  }
  if (!pa || !pb || !Number.isFinite(best)) return null;
  const dx = pb[0] - pa[0], dz = pb[1] - pa[1];
  const length = Math.hypot(dx, dz) || 1;
  return { distance: best, dx: dx / length, dz: dz / length, midX: (pa[0] + pb[0]) / 2, midZ: (pa[1] + pb[1]) / 2 };
}

/** 窄巷电线：两栋都已处理的楼之间，间距 < 4m 时每 2 层一根。返回根数。 */
function addWires(out: VillageKitPlacement[], processed: readonly { building: CityBuilding; ring: Point2[] }[]): number {
  let wires = 0;
  for (let i = 0; i < processed.length; i++) {
    for (let j = i + 1; j < processed.length; j++) {
      const first = processed[i]!, second = processed[j]!;
      const gap = closestBetween(first.ring, second.ring);
      if (!gap || gap.distance >= VILLAGE_KIT.wireGap || gap.distance < 0.15) continue;
      const shortest = Math.min(first.building.height, second.building.height);
      // 本地 X 沿巷：rotation.y 把 (1,0,0) 映到 (cos, 0, -sin)，所以 yaw = atan2(-dz, dx)。
      const yaw = Math.atan2(-gap.dz, gap.dx);
      for (let floor = VILLAGE_KIT.wireFloorStep; floor * VILLAGE_KIT.floor < shortest - 1.0; floor += VILLAGE_KIT.wireFloorStep) {
        const matrix = new THREE.Matrix4().compose(
          new THREE.Vector3(gap.midX, floor * VILLAGE_KIT.floor, gap.midZ),
          new THREE.Quaternion().setFromAxisAngle(Y_AXIS, yaw),
          new THREE.Vector3(Math.max(0.25, gap.distance / 3.0), 1, 1),
        );
        out.push({ moduleId: 'uv_wire', variant: 'v1', matrix });
        wires++;
      }
    }
  }
  return wires;
}

function trianglesOf(placements: readonly VillageKitPlacement[], registry: KitRegistry, includeWires: boolean): number {
  let triangles = 0;
  for (const placement of placements) {
    if (!includeWires && placement.moduleId === 'uv_wire') continue;
    triangles += registry.modules[placement.moduleId]?.triangles ?? 0;
  }
  return triangles;
}

function layout(data: CityData, registry: KitRegistry): VillageKitLayout {
  const candidates = data.buildings.filter(building => categoryOf(building) === 'urban_village');
  const placements: VillageKitPlacement[] = [];
  const groups = new Set<string>();
  const processed: { building: CityBuilding; ring: Point2[] }[] = [];
  const stats: VillageKitStats = {
    eligible: candidates.length,
    processed: 0,
    skipped: 0,
    skippedBudget: 0,
    placements: 0,
    triangles: 0,
    drawCalls: 0,
    wires: 0,
    wireTriangles: 0,
    buildingIds: [],
  };
  for (const building of candidates) {
    const ring = building.rings[0] ? cleanRing(building.rings[0]) : [];
    if (ring.length < 3 || angleDeviation(ring) > VILLAGE_KIT.angleTolerance) {
      stats.skipped++;
      continue;
    }
    // 注册表缺件的楼不贴组件（资产完整性由调用方再做一次全量检查）。
    const local = buildingPlacements(building).filter(placement =>
      registry.modules[placement.moduleId]?.file[placement.variant] !== undefined);
    if (!local.length) continue;
    const triangles = trianglesOf(local, registry, false);
    const localGroups = new Set(local.map(placement => `${placement.moduleId}#${placement.variant}`));
    const merged = new Set([...groups, ...localGroups]);
    if (stats.triangles + triangles > VILLAGE_KIT.triangleBudget || merged.size > VILLAGE_KIT.drawCallBudget) {
      stats.skippedBudget++;
      continue;
    }
    placements.push(...local);
    for (const group of localGroups) groups.add(group);
    stats.processed++;
    stats.triangles += triangles;
    stats.buildingIds.push(building.id);
    processed.push({ building, ring });
  }
  stats.wires = addWires(placements, processed);
  stats.wireTriangles = stats.wires * (registry.modules.uv_wire?.triangles ?? 0);
  stats.placements = placements.length;
  // drawCall 组数含电线组（挂载后每组恰好一个 InstancedMesh）。
  stats.drawCalls = groups.size + (stats.wires > 0 && registry.modules.uv_wire ? 1 : 0);
  return { placements, stats };
}

/** 岗厦全部 `urban_village` 楼的组件摆放表；确定性只依赖 id 与输入数据。 */
export function villageKitPlacements(data: CityData, registry: KitRegistry): VillageKitPlacement[] {
  return layout(data, registry).placements;
}

/** 与摆放表共用同一条预算路径，避免验收数字与实际挂载口径漂移。 */
export function villageKitStats(data: CityData, registry: KitRegistry): VillageKitStats {
  return layout(data, registry).stats;
}

export function villageKitLayout(data: CityData, registry: KitRegistry): VillageKitLayout {
  return layout(data, registry);
}

/**
 * 挂载用视觉内芯：已处理楼的屋顶 + 72% 内芯，避免原体块和组件面 z-fight。
 * 碰撞另走 villageKitCollisionGeometry()；这份几何只进视觉层。
 */
export function villageKitCoreGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry {
  const byId = new Map(data.buildings.map(building => [building.id, building]));
  const context = buildMassingContext(data.buildings, data.roads);
  const profiles = landmarkProfiles(data);
  const parts: THREE.BufferGeometry[] = [];
  for (const id of buildingIds) {
    const building = byId.get(id);
    if (!building) continue;
    const geometry = buildingGeometry(building, profiles.get(id), context);
    const center = buildingBounds(building);
    geometry.translate(-center.x, 0, -center.z);
    geometry.scale(VILLAGE_KIT.coreScale, 1, VILLAGE_KIT.coreScale);
    geometry.translate(center.x, 0, center.z);
    parts.push(geometry);
  }
  if (!parts.length) return new THREE.BufferGeometry();
  const merged = parts.length === 1 ? parts[0]! : mergeGeometries(parts, false)!;
  if (parts.length > 1) for (const part of parts) part.dispose();
  merged.computeBoundingSphere();
  return merged;
}

/** 已处理楼的完整外皮碰撞；视觉换成内芯后玩家仍撞原来的墙。 */
export function villageKitCollisionGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry {
  const byId = new Map(data.buildings.map(building => [building.id, building]));
  const context = buildMassingContext(data.buildings, data.roads);
  const profiles = landmarkProfiles(data);
  const parts: THREE.BufferGeometry[] = [];
  for (const id of buildingIds) {
    const building = byId.get(id);
    if (!building) continue;
    parts.push(buildingGeometry(building, profiles.get(id), context));
  }
  if (!parts.length) return new THREE.BufferGeometry();
  const merged = parts.length === 1 ? parts[0]! : mergeGeometries(parts, false)!;
  if (parts.length > 1) for (const part of parts) part.dispose();
  merged.computeBoundingSphere();
  return merged;
}