/**
 * 住宅拼楼器（T-064）：把 `category === 'residential'` 的楼外皮换成 `rs_` 组件。
 *
 * 结构照 `tower-kit.ts` / `village-kit.ts`：这里只产出**摆放表**，不挂场景、不加载资产；
 * 同一 module#variant 由调用方合成一个 InstancedMesh。组件实测：3.3m 开间 × 3.0m 层高、
 * 底中心锚点、外挑在本地 +Z（与 tw_/uv_ 同向）。
 *
 * 口径（任务书 T-064 + 与已有拼楼器保持一致）：
 * - 只处理 `categoryOf() === 'residential'`；
 * - 首层：每个开间一个 `rs_base`，**每栋至少 1 个 `rs_entry`**（放在最主入口边——最长边的中间开间）；
 * - 标准层：按 stableHash 在 `rs_window / rs_bay / rs_balcony / rs_ac_louver` 里选；
 *   **整栋一种外墙色**：颜色索引由 `stableHash(id#wall)` 定，映射集中在 `detailVariant()`；
 * - 每个楼层在轮廓重心放一列 `rs_core`（没有单元数据时的确定性近似，README 里写明）；
 * - 楼顶 `rs_roof_frame` + `rs_lift_room`（重心）；
 * - 预算：福田全部住宅 ≤ 120 万三角、≤ 30 drawCall；先做出生点 1.2km 内、按距离由近到远，
 *   超预算的楼保持体块并计入 `skippedBudget`；
 * - 只在 `?style=b` 桌面档挂（由 runtime 传 kits 决定，本模块不判断风格）。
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

export const RESIDENTIAL_KIT = {
  bay: 3.3,
  floor: 3.0,
  /** 住宅轮廓大多是正交矩形；与城中村同口径 20°。 */
  angleTolerance: 20,
  nearSpawn: 1200,
  triangleBudget: 1_200_000,
  drawCallBudget: 30,
  wallVariants: 3,
  /** 内芯缩放：与城中村一致，避免与原体块 z-fight。 */
  coreScale: 0.72,
  minRemainder: 0.05,
  /** 标准层四种立面件的占比（stableHash % 100）。 */
  windowPercent: 60,
  bayPercent: 75,
  balconyPercent: 90,
} as const;

export interface ResidentialKitPlacement {
  moduleId: string;
  variant: string;
  matrix: THREE.Matrix4;
}

export interface ResidentialKitStats {
  /** data 里 categoryOf() === 'residential' 的楼（福田 260 栋）。 */
  eligible: number;
  /** 实际生成组件的楼（出生点 1.2km 内且放得下预算）。 */
  processed: number;
  /** 非直角轮廓（>20°），保持原体块。 */
  skipped: number;
  /** 预算放不下的楼。 */
  skippedBudget: number;
  /** 出生点 1.2km 外的楼（不处理，正常不计入 skipped）。 */
  outOfRange: number;
  placements: number;
  triangles: number;
  /** 不同 moduleId#variant 组数（挂载后每组恰好一个 InstancedMesh）。 */
  drawCalls: number;
  buildingIds: string[];
}

export interface ResidentialKitLayout {
  placements: ResidentialKitPlacement[];
  stats: ResidentialKitStats;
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

/** 与 tower-kit / village-kit 同一套：去掉重复点与共线中间点（OSM 常见，不是转角）。 */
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

function bays(edge: Edge): Bay[] {
  const count = Math.max(1, Math.round(edge.length / RESIDENTIAL_KIT.bay));
  const width = edge.length / count;
  const dx = (edge.b[0] - edge.a[0]) / edge.length;
  const dz = (edge.b[1] - edge.a[1]) / edge.length;
  return Array.from({ length: count }, (_, index): Bay => {
    const along = width * (index + 0.5);
    return { center: [edge.a[0] + dx * along, edge.a[1] + dz * along], width };
  });
}

function panel(
  moduleId: string,
  variant: string,
  edge: Edge,
  bay: Bay,
  y: number,
  height: number,
): ResidentialKitPlacement {
  const dx = (edge.b[0] - edge.a[0]) / edge.length;
  const dz = (edge.b[1] - edge.a[1]) / edge.length;
  const xAxis = new THREE.Vector3(-edge.sign * dx, 0, -edge.sign * dz);
  const yAxis = Y_AXIS.clone();
  const zAxis = new THREE.Vector3().crossVectors(xAxis, yAxis).normalize();
  const matrix = new THREE.Matrix4().makeBasis(
    xAxis.multiplyScalar(bay.width / RESIDENTIAL_KIT.bay),
    yAxis.multiplyScalar(height / RESIDENTIAL_KIT.floor),
    zAxis,
  );
  matrix.setPosition(bay.center[0], y, bay.center[1]);
  return { moduleId, variant, matrix };
}

/** 整栋一种外墙色：1..3（window 有 v1/v2/v3，其它件按 1 对 v1、2/3 对 v2 收敛）。 */
function wallColor(buildingId: string): number {
  return 1 + stableHash(`${buildingId}#wall`) % RESIDENTIAL_KIT.wallVariants;
}

/** 变体号与颜色顺序不一致：映射只在这里，别在调用点散写。 */
function detailVariant(moduleId: string, color: number): string {
  if (moduleId === 'rs_window') return `v${Math.min(3, color)}`;
  return color === 1 ? 'v1' : 'v2';
}

function upperUnit(buildingId: string, floor: number, edge: number, bay: number): { moduleId: string; variant: string } {
  const color = wallColor(buildingId);
  const roll = stableHash(`${buildingId}#f${floor}#e${edge}#b${bay}`) % 100;
  if (roll < RESIDENTIAL_KIT.windowPercent) return { moduleId: 'rs_window', variant: detailVariant('rs_window', color) };
  if (roll < RESIDENTIAL_KIT.bayPercent) return { moduleId: 'rs_bay', variant: detailVariant('rs_bay', color) };
  if (roll < RESIDENTIAL_KIT.balconyPercent) return { moduleId: 'rs_balcony', variant: detailVariant('rs_balcony', color) };
  return { moduleId: 'rs_ac_louver', variant: detailVariant('rs_ac_louver', color) };
}

function centroid(ring: readonly Point2[]): Point2 {
  const sum = ring.reduce((acc, point) => [acc[0] + point[0], acc[1] + point[1]] as Point2, [0, 0] as Point2);
  return [sum[0] / ring.length, sum[1] / ring.length];
}

function vertical(moduleId: string, variant: string, x: number, y: number, z: number): ResidentialKitPlacement {
  const matrix = new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion(),
    new THREE.Vector3(1, 1, 1),
  );
  return { moduleId, variant, matrix };
}

function buildingPlacements(building: CityBuilding): ResidentialKitPlacement[] {
  const out: ResidentialKitPlacement[] = [];
  const source = cleanRing(building.rings[0]!);
  const sign = signedArea(source) > 0 ? 1 : -1;
  const edges = ringEdges(source, sign);
  const bayLists = edges.map(edge => bays(edge));
  const height = building.height;
  const floorCount = Math.max(1, Math.floor(height / RESIDENTIAL_KIT.floor + 1e-9));
  const color = wallColor(building.id);

  // 首层：全部 rs_base；主入口边（最长边）中间开间换 rs_entry，保证每栋 ≥1 个入口。
  const mainEdge = edges.reduce((best, edge, index) => edge.length > edges[best]!.length ? index : best, 0);
  const entryBay = Math.floor(bayLists[mainEdge]!.length / 2);
  const entryVariant = stableHash(`${building.id}#entry`) % 2 ? 'v1' : 'v2';
  const groundHeight = Math.min(RESIDENTIAL_KIT.floor, height);
  for (let e = 0; e < edges.length; e++) {
    for (let b = 0; b < bayLists[e]!.length; b++) {
      const isEntry = e === mainEdge && b === entryBay;
      out.push(panel(
        isEntry ? 'rs_entry' : 'rs_base',
        isEntry ? entryVariant : `v${Math.min(2, color === 1 ? 1 : 2)}`,
        edges[e]!, bayLists[e]![b]!, 0, groundHeight,
      ));
    }
  }

  // 标准层 + 每层一列内芯（轮廓重心）。
  const center = centroid(source);
  for (let floor = 1; floor < floorCount; floor++) {
    const y = floor * RESIDENTIAL_KIT.floor;
    const band = Math.min(RESIDENTIAL_KIT.floor, height - y);
    for (let e = 0; e < edges.length; e++) {
      for (let b = 0; b < bayLists[e]!.length; b++) {
        const unit = upperUnit(building.id, floor, e, b);
        out.push(panel(unit.moduleId, unit.variant, edges[e]!, bayLists[e]![b]!, y, band));
      }
    }
    out.push(vertical('rs_core', 'v1', center[0], y, center[1]));
  }
  if (floorCount === 1) out.push(vertical('rs_core', 'v1', center[0], 0, center[1]));

  // 顶部余量用同色墙板（不把窗竖向压扁）。
  const remainder = height - floorCount * RESIDENTIAL_KIT.floor;
  if (remainder > RESIDENTIAL_KIT.minRemainder) {
    for (let e = 0; e < edges.length; e++) {
      for (const bay of bayLists[e]!) out.push(panel('rs_bay', detailVariant('rs_bay', color), edges[e]!, bay,
        floorCount * RESIDENTIAL_KIT.floor, remainder));
    }
  }

  // 楼顶：屋面框 + 电梯间（重心）。
  out.push(vertical('rs_roof_frame', stableHash(`${building.id}#frame`) % 2 ? 'v2' : 'v1', center[0], height, center[1]));
  out.push(vertical('rs_lift_room', 'v1', center[0], height, center[1]));
  return out;
}

function trianglesOf(placements: readonly ResidentialKitPlacement[], registry: KitRegistry): number {
  let triangles = 0;
  for (const placement of placements) triangles += registry.modules[placement.moduleId]?.triangles ?? 0;
  return triangles;
}

function layout(data: CityData, registry: KitRegistry): ResidentialKitLayout {
  const spawn = data.spawn;
  const candidates = data.buildings
    .filter(building => categoryOf(building) === 'residential')
    .map(building => ({ building, distance: Math.hypot(buildingBounds(building).x - spawn[0], buildingBounds(building).z - spawn[2]) }))
    .sort((a, b) => a.distance - b.distance || (a.building.id < b.building.id ? -1 : 1));

  const placements: ResidentialKitPlacement[] = [];
  const groups = new Set<string>();
  const stats: ResidentialKitStats = {
    eligible: candidates.length,
    processed: 0,
    skipped: 0,
    skippedBudget: 0,
    outOfRange: 0,
    placements: 0,
    triangles: 0,
    drawCalls: 0,
    buildingIds: [],
  };
  for (const { building, distance } of candidates) {
    if (distance > RESIDENTIAL_KIT.nearSpawn) { stats.outOfRange++; continue; }
    const ring = building.rings[0] ? cleanRing(building.rings[0]) : [];
    if (ring.length < 3 || angleDeviation(ring) > RESIDENTIAL_KIT.angleTolerance) {
      stats.skipped++;
      continue;
    }
    // 注册表缺件的楼不贴组件（资产完整性由调用方再做一次全量检查）。
    const local = buildingPlacements(building).filter(placement =>
      registry.modules[placement.moduleId]?.file[placement.variant] !== undefined);
    if (!local.length) continue;
    const triangles = trianglesOf(local, registry);
    const localGroups = new Set(local.map(placement => `${placement.moduleId}#${placement.variant}`));
    const merged = new Set([...groups, ...localGroups]);
    if (stats.triangles + triangles > RESIDENTIAL_KIT.triangleBudget || merged.size > RESIDENTIAL_KIT.drawCallBudget) {
      stats.skippedBudget++;
      continue;
    }
    placements.push(...local);
    for (const group of localGroups) groups.add(group);
    stats.processed++;
    stats.triangles += triangles;
    stats.buildingIds.push(building.id);
  }
  stats.placements = placements.length;
  stats.drawCalls = groups.size;
  return { placements, stats };
}

export function residentialKitPlacements(data: CityData, registry: KitRegistry): ResidentialKitPlacement[] {
  return layout(data, registry).placements;
}

export function residentialKitStats(data: CityData, registry: KitRegistry): ResidentialKitStats {
  return layout(data, registry).stats;
}

export function residentialKitLayout(data: CityData, registry: KitRegistry): ResidentialKitLayout {
  return layout(data, registry);
}

/** 挂载用视觉内芯：已处理楼缩到 coreScale，避免原体块与组件面 z-fight。 */
export function residentialKitCoreGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry {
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
    geometry.scale(RESIDENTIAL_KIT.coreScale, 1, RESIDENTIAL_KIT.coreScale);
    geometry.translate(center.x, 0, center.z);
    parts.push(geometry);
  }
  if (!parts.length) return new THREE.BufferGeometry();
  const merged = parts.length === 1 ? parts[0]! : mergeGeometries(parts, false)!;
  if (parts.length > 1) for (const part of parts) part.dispose();
  merged.computeBoundingSphere();
  return merged;
}

/** 已处理楼的完整外皮碰撞；视觉换内芯后玩家仍撞原来的墙。 */
export function residentialKitCollisionGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry {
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
