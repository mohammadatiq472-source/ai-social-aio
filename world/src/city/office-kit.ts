/**
 * 办公拼楼器（T-065）：把 `category === 'office'` 的楼外皮换成 `of_` 组件。
 *
 * 结构照 `tower-kit.ts` / `village-kit.ts` / `residential-kit.ts`：只产出**摆放表**，
 * 不挂场景、不加载资产；同一 module#variant 由调用方合成一个 InstancedMesh。
 * 组件实测：3.6m 开间 × 3.8m 层高、底中心锚点、外挑在本地 +Z。
 *
 * 口径（任务书 T-065 + 与 T-064 一致的部分）：
 * - 只处理 `categoryOf() === 'office'`（福田 434 栋，数量最多）；
 * - 首层：每开间 `of_shop`（70%）/ 其余 `of_punch`；**每 10 栋 1 个 `of_bank`**（替换最长边中间开间）；
 * - 标准层：**整栋只用一种** `of_ribbon / of_punch / of_glass_mid`（stableHash 定）；
 * - 楼顶：`of_parapet`，20% 的楼在最长边顶部加 `of_billboard`；
 * - 预算：120 万三角 / 30 drawCall，先出生点 1.2km 内、按距离由近到远；
 * - 内芯 0.72、碰撞保留完整外皮（同 T-064）。
 *
 * 注册表里的 `of_desk/of_chair/of_meeting/of_pantry/of_elevator/of_window/of_bed` 是**室内家具**，
 * 不属于外皮拼楼器，这里不使用（它们由室内任务消费）。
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

export const OFFICE_KIT = {
  bay: 3.6,
  floor: 3.8,
  angleTolerance: 20,
  nearSpawn: 1200,
  triangleBudget: 1_200_000,
  drawCallBudget: 30,
  shopPercent: 70,
  billboardPercent: 20,
  /** 每 N 栋一个 of_bank。 */
  bankEvery: 10,
  minRemainder: 0.05,
  coreScale: 0.72,
  facadeVariants: ['of_ribbon', 'of_punch', 'of_glass_mid'] as const,
} as const;

export interface OfficeKitPlacement {
  moduleId: string;
  variant: string;
  matrix: THREE.Matrix4;
}

export interface OfficeKitStats {
  eligible: number;
  processed: number;
  skipped: number;
  skippedBudget: number;
  outOfRange: number;
  placements: number;
  triangles: number;
  drawCalls: number;
  buildingIds: string[];
}

export interface OfficeKitLayout {
  placements: OfficeKitPlacement[];
  stats: OfficeKitStats;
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
  const count = Math.max(1, Math.round(edge.length / OFFICE_KIT.bay));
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
): OfficeKitPlacement {
  const dx = (edge.b[0] - edge.a[0]) / edge.length;
  const dz = (edge.b[1] - edge.a[1]) / edge.length;
  const xAxis = new THREE.Vector3(-edge.sign * dx, 0, -edge.sign * dz);
  const yAxis = Y_AXIS.clone();
  const zAxis = new THREE.Vector3().crossVectors(xAxis, yAxis).normalize();
  const matrix = new THREE.Matrix4().makeBasis(
    xAxis.multiplyScalar(bay.width / OFFICE_KIT.bay),
    yAxis.multiplyScalar(height / OFFICE_KIT.floor),
    zAxis,
  );
  matrix.setPosition(bay.center[0], y, bay.center[1]);
  return { moduleId, variant, matrix };
}

/** 整栋一种幕墙：ribbon / punch / glass_mid 三选一。 */
function facadeModule(buildingId: string): string {
  const index = stableHash(`${buildingId}#facade`) % OFFICE_KIT.facadeVariants.length;
  return OFFICE_KIT.facadeVariants[index]!;
}

function facadeVariant(moduleId: string, buildingId: string): string {
  const count = moduleId === 'of_ribbon' ? 3 : 2;
  return `v${1 + stableHash(`${buildingId}#wall`) % count}`;
}

function shopVariant(buildingId: string, edge: number, bay: number): string {
  return `v${1 + stableHash(`${buildingId}#shop#e${edge}#b${bay}`) % 3}`;
}

function groundUnit(buildingId: string, edge: number, bay: number): { moduleId: string; variant: string } {
  if (stableHash(`${buildingId}#g#e${edge}#b${bay}`) % 100 < OFFICE_KIT.shopPercent) {
    return { moduleId: 'of_shop', variant: shopVariant(buildingId, edge, bay) };
  }
  return { moduleId: 'of_punch', variant: facadeVariant('of_punch', buildingId) };
}

function centroid(ring: readonly Point2[]): Point2 {
  const sum = ring.reduce((acc, point) => [acc[0] + point[0], acc[1] + point[1]] as Point2, [0, 0] as Point2);
  return [sum[0] / ring.length, sum[1] / ring.length];
}

function vertical(moduleId: string, variant: string, x: number, y: number, z: number): OfficeKitPlacement {
  const matrix = new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion(),
    new THREE.Vector3(1, 1, 1),
  );
  return { moduleId, variant, matrix };
}

function buildingPlacements(building: CityBuilding, ordinal: number): OfficeKitPlacement[] {
  const out: OfficeKitPlacement[] = [];
  const source = cleanRing(building.rings[0]!);
  const sign = signedArea(source) > 0 ? 1 : -1;
  const edges = ringEdges(source, sign);
  const bayLists = edges.map(edge => bays(edge));
  const height = building.height;
  const floorCount = Math.max(1, Math.floor(height / OFFICE_KIT.floor + 1e-9));
  const groundHeight = Math.min(OFFICE_KIT.floor, height);
  const facade = facadeModule(building.id);
  const facadeVar = facadeVariant(facade, building.id);
  const main = edges.reduce((best, edge, index) => edge.length > edges[best]!.length ? index : best, 0);
  const bankBay = { edge: main, bay: Math.floor(bayLists[main]!.length / 2) };
  const hasBank = ordinal % OFFICE_KIT.bankEvery === 0;

  for (let e = 0; e < edges.length; e++) {
    for (let b = 0; b < bayLists[e]!.length; b++) {
      const isBank = hasBank && e === bankBay.edge && b === bankBay.bay;
      const unit = isBank ? { moduleId: 'of_bank', variant: 'v1' } : groundUnit(building.id, e, b);
      out.push(panel(unit.moduleId, unit.variant, edges[e]!, bayLists[e]![b]!, 0, groundHeight));
    }
  }

  for (let floor = 1; floor < floorCount; floor++) {
    const y = floor * OFFICE_KIT.floor;
    const band = Math.min(OFFICE_KIT.floor, height - y);
    for (let e = 0; e < edges.length; e++) {
      for (let b = 0; b < bayLists[e]!.length; b++) {
        out.push(panel(facade, facadeVar, edges[e]!, bayLists[e]![b]!, y, band));
      }
    }
  }
  const remainder = height - floorCount * OFFICE_KIT.floor;
  if (remainder > OFFICE_KIT.minRemainder) {
    for (let e = 0; e < edges.length; e++) {
      for (const bay of bayLists[e]!) out.push(panel(facade, facadeVar, edges[e]!, bay,
        floorCount * OFFICE_KIT.floor, remainder));
    }
  }

  // 楼顶：女儿墙；20% 的楼在最长边顶部加广告牌（本地 +Z 外挑）。
  out.push(vertical('of_parapet', 'v1', centroid(source)[0], height, centroid(source)[1]));
  if (stableHash(`${building.id}#billboard`) % 100 < OFFICE_KIT.billboardPercent) {
    const edge = edges[main]!;
    const mid: Point2 = [(edge.a[0] + edge.b[0]) / 2, (edge.a[1] + edge.b[1]) / 2];
    const yaw = Math.atan2(edge.nx, edge.nz);
    const matrix = new THREE.Matrix4().compose(
      new THREE.Vector3(mid[0] + edge.nx * 0.3, height, mid[1] + edge.nz * 0.3),
      new THREE.Quaternion().setFromAxisAngle(Y_AXIS, yaw),
      new THREE.Vector3(1, 1, 1),
    );
    out.push({ moduleId: 'of_billboard', variant: stableHash(`${building.id}#billboard-v`) % 2 ? 'v2' : 'v1', matrix });
  }
  return out;
}

function trianglesOf(placements: readonly OfficeKitPlacement[], registry: KitRegistry): number {
  let triangles = 0;
  for (const placement of placements) triangles += registry.modules[placement.moduleId]?.triangles ?? 0;
  return triangles;
}

function layout(data: CityData, registry: KitRegistry): OfficeKitLayout {
  const spawn = data.spawn;
  const candidates = data.buildings
    .filter(building => categoryOf(building) === 'office')
    .map(building => ({ building, distance: Math.hypot(buildingBounds(building).x - spawn[0], buildingBounds(building).z - spawn[2]) }))
    .sort((a, b) => a.distance - b.distance || (a.building.id < b.building.id ? -1 : 1));

  const placements: OfficeKitPlacement[] = [];
  const groups = new Set<string>();
  const stats: OfficeKitStats = {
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
  candidates.forEach(({ building, distance }, ordinal) => {
    if (distance > OFFICE_KIT.nearSpawn) { stats.outOfRange++; return; }
    const ring = building.rings[0] ? cleanRing(building.rings[0]) : [];
    if (ring.length < 3 || angleDeviation(ring) > OFFICE_KIT.angleTolerance) {
      stats.skipped++;
      return;
    }
    const local = buildingPlacements(building, ordinal).filter(placement =>
      registry.modules[placement.moduleId]?.file[placement.variant] !== undefined);
    if (!local.length) return;
    const triangles = trianglesOf(local, registry);
    const localGroups = new Set(local.map(placement => `${placement.moduleId}#${placement.variant}`));
    const merged = new Set([...groups, ...localGroups]);
    if (stats.triangles + triangles > OFFICE_KIT.triangleBudget || merged.size > OFFICE_KIT.drawCallBudget) {
      stats.skippedBudget++;
      return;
    }
    placements.push(...local);
    for (const group of localGroups) groups.add(group);
    stats.processed++;
    stats.triangles += triangles;
    stats.buildingIds.push(building.id);
  });
  stats.placements = placements.length;
  stats.drawCalls = groups.size;
  return { placements, stats };
}

export function officeKitPlacements(data: CityData, registry: KitRegistry): OfficeKitPlacement[] {
  return layout(data, registry).placements;
}

export function officeKitStats(data: CityData, registry: KitRegistry): OfficeKitStats {
  return layout(data, registry).stats;
}

export function officeKitLayout(data: CityData, registry: KitRegistry): OfficeKitLayout {
  return layout(data, registry);
}

export function officeKitCoreGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry {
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
    geometry.scale(OFFICE_KIT.coreScale, 1, OFFICE_KIT.coreScale);
    geometry.translate(center.x, 0, center.z);
    parts.push(geometry);
  }
  if (!parts.length) return new THREE.BufferGeometry();
  const merged = parts.length === 1 ? parts[0]! : mergeGeometries(parts, false)!;
  if (parts.length > 1) for (const part of parts) part.dispose();
  merged.computeBoundingSphere();
  return merged;
}

export function officeKitCollisionGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry {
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