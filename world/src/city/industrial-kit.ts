/**
 * 工业楼拼楼器（T-088）：把 `category === 'industrial'` 的楼外皮换成 `in_` 组件。
 *
 * 结构照 `tower-kit.ts` / `village-kit.ts` / `residential-kit.ts`：这里只产出**摆放表**，
 * 不挂场景、不加载资产；同一 module#variant 由调用方合成一个 InstancedMesh。
 * 组件实测：**6m 开间 / 组件原生 6m 高**（in_wall / in_dock / in_window_strip 的 bounds 都是
 * x ±3、y 0..6），所以竖向缩放按 `层带高度 / 6`，不是 /4.5——把组件压扁会让卷帘门/窗带变形。
 *
 * 工厂语法（与住宅/塔楼不同）：
 * - 首层：每开间 `in_wall`，约 35% 的开间换成 `in_dock`（装卸月台），每栋至少 1 个 `in_dock`；
 * - 标准层：70% `in_window_strip`（带状高窗） / 30% `in_wall`，整栋一个墙色索引；
 * - 结构：每栋 1 座 `in_stair_tower`（放轮廓重心，高于屋面的楼梯塔是厂房的识别件）；
 * - 楼顶：每栋 1 个 `in_roof_vent` + 1 块 `in_signboard`（朝向最长边外法线）。
 *
 * 预算：任务只写「按 T-084 统一接口」，没给数；沿用其它拼楼器的口径
 * **90 万三角 / 30 drawCall**，按出生点距离由近到远先到先得，超预算的楼保持体块并计 `skippedBudget`。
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

export const INDUSTRIAL_KIT = {
  /** 厂房开间 6m（任务书）。 */
  bay: 6.0,
  /** 标准层层高 4.5m（任务书）。 */
  floor: 4.5,
  /** 组件原生物的竖向尺寸（GLB bounds 0..6m）。 */
  nativeHeight: 6.0,
  /** 与其它拼楼器同口径的非直角容差。 */
  angleTolerance: 20,
  triangleBudget: 900_000,
  drawCallBudget: 30,
  /** 首层装卸月台占比（%）；每栋至少 1 个。 */
  dockPercent: 35,
  /** 标准层窗带占比（%），其余用墙板。 */
  stripPercent: 70,
  minRemainder: 0.05,
  coreScale: 0.72,
} as const;

export interface IndustrialKitPlacement {
  moduleId: string;
  variant: string;
  matrix: THREE.Matrix4;
}

export interface IndustrialKitStats {
  eligible: number;
  processed: number;
  skipped: number;
  skippedBudget: number;
  placements: number;
  triangles: number;
  drawCalls: number;
  buildingIds: string[];
}

export interface IndustrialKitLayout {
  placements: IndustrialKitPlacement[];
  stats: IndustrialKitStats;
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
  const count = Math.max(1, Math.round(edge.length / INDUSTRIAL_KIT.bay));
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
): IndustrialKitPlacement {
  const dx = (edge.b[0] - edge.a[0]) / edge.length;
  const dz = (edge.b[1] - edge.a[1]) / edge.length;
  const xAxis = new THREE.Vector3(-edge.sign * dx, 0, -edge.sign * dz);
  const yAxis = Y_AXIS.clone();
  const zAxis = new THREE.Vector3().crossVectors(xAxis, yAxis).normalize();
  const matrix = new THREE.Matrix4().makeBasis(
    xAxis.multiplyScalar(bay.width / INDUSTRIAL_KIT.bay),
    // 组件原生 6m 高：按层带高度缩放，不按 4.5m 硬除。
    yAxis.multiplyScalar(height / INDUSTRIAL_KIT.nativeHeight),
    zAxis,
  );
  matrix.setPosition(bay.center[0], y, bay.center[1]);
  return { moduleId, variant, matrix };
}

/** 整栋一个墙色：in_wall 有 v1/v2/v3；窗带只有 v1/v2。 */
function wallVariant(buildingId: string): string {
  return `v${1 + stableHash(`${buildingId}#wall`) % 3}`;
}

function stripVariant(buildingId: string): string {
  return stableHash(`${buildingId}#strip`) % 2 ? 'v2' : 'v1';
}

function centroid(ring: readonly Point2[]): Point2 {
  const sum = ring.reduce((acc, point) => [acc[0] + point[0], acc[1] + point[1]] as Point2, [0, 0] as Point2);
  return [sum[0] / ring.length, sum[1] / ring.length];
}

function vertical(moduleId: string, variant: string, x: number, y: number, z: number): IndustrialKitPlacement {
  const matrix = new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion(),
    new THREE.Vector3(1, 1, 1),
  );
  return { moduleId, variant, matrix };
}

function buildingPlacements(building: CityBuilding): IndustrialKitPlacement[] {
  const out: IndustrialKitPlacement[] = [];
  const source = cleanRing(building.rings[0]!);
  const sign = signedArea(source) > 0 ? 1 : -1;
  const edges = ringEdges(source, sign);
  const bayLists = edges.map(edge => bays(edge));
  const height = building.height;
  const floorCount = Math.max(1, Math.floor(height / INDUSTRIAL_KIT.floor + 1e-9));
  const wall = wallVariant(building.id);
  const strip = stripVariant(building.id);
  const groundHeight = Math.min(INDUSTRIAL_KIT.floor, height);

  // 首层：wall + 35% dock；保证每栋至少一个 dock（落在最长边中间开间）。
  const docks = new Set<string>();
  for (let e = 0; e < edges.length; e++) {
    for (let b = 0; b < bayLists[e]!.length; b++) {
      if (stableHash(`${building.id}#dock#e${e}#b${b}`) % 100 < INDUSTRIAL_KIT.dockPercent) docks.add(`${e}:${b}`);
    }
  }
  if (!docks.size) {
    const main = edges.reduce((best, edge, index) => edge.length > edges[best]!.length ? index : best, 0);
    docks.add(`${main}:${Math.floor(bayLists[main]!.length / 2)}`);
  }
  for (let e = 0; e < edges.length; e++) {
    for (let b = 0; b < bayLists[e]!.length; b++) {
      const isDock = docks.has(`${e}:${b}`);
      out.push(panel(isDock ? 'in_dock' : 'in_wall', isDock ? 'v1' : wall,
        edges[e]!, bayLists[e]![b]!, 0, groundHeight));
    }
  }

  // 标准层：窗带 70% / 墙 30%。
  for (let floor = 1; floor < floorCount; floor++) {
    const y = floor * INDUSTRIAL_KIT.floor;
    const band = Math.min(INDUSTRIAL_KIT.floor, height - y);
    for (let e = 0; e < edges.length; e++) {
      for (let b = 0; b < bayLists[e]!.length; b++) {
        const isStrip = stableHash(`${building.id}#f${floor}#e${e}#b${b}`) % 100 < INDUSTRIAL_KIT.stripPercent;
        out.push(panel(isStrip ? 'in_window_strip' : 'in_wall', isStrip ? strip : wall,
          edges[e]!, bayLists[e]![b]!, y, band));
      }
    }
  }
  // 顶部余量：同色墙板。
  const remainder = height - floorCount * INDUSTRIAL_KIT.floor;
  if (remainder > INDUSTRIAL_KIT.minRemainder) {
    for (let e = 0; e < edges.length; e++) {
      for (const bay of bayLists[e]!) {
        out.push(panel('in_wall', wall, edges[e]!, bay, floorCount * INDUSTRIAL_KIT.floor, remainder));
      }
    }
  }

  const center = centroid(source);
  out.push(vertical('in_stair_tower', 'v1', center[0], 0, center[1]));
  out.push(vertical('in_roof_vent', 'v1', center[0], height, center[1]));
  // 招牌板外挑在本地 +Z：放到最长边顶部、沿外法线方向。
  const main = edges.reduce((best, edge, index) => edge.length > edges[best]!.length ? index : best, 0);
  const edge = edges[main]!;
  const mid: Point2 = [(edge.a[0] + edge.b[0]) / 2, (edge.a[1] + edge.b[1]) / 2];
  const yaw = Math.atan2(edge.nx, edge.nz);
  const signMatrix = new THREE.Matrix4().compose(
    new THREE.Vector3(mid[0] + edge.nx * 0.4, height, mid[1] + edge.nz * 0.4),
    new THREE.Quaternion().setFromAxisAngle(Y_AXIS, yaw),
    new THREE.Vector3(1, 1, 1),
  );
  out.push({ moduleId: 'in_signboard', variant: 'v1', matrix: signMatrix });
  return out;
}

function trianglesOf(placements: readonly IndustrialKitPlacement[], registry: KitRegistry): number {
  let triangles = 0;
  for (const placement of placements) triangles += registry.modules[placement.moduleId]?.triangles ?? 0;
  return triangles;
}

function layout(data: CityData, registry: KitRegistry): IndustrialKitLayout {
  const spawn = data.spawn;
  const candidates = data.buildings
    .filter(building => categoryOf(building) === 'industrial')
    .map(building => ({ building, distance: Math.hypot(buildingBounds(building).x - spawn[0], buildingBounds(building).z - spawn[2]) }))
    .sort((a, b) => a.distance - b.distance || (a.building.id < b.building.id ? -1 : 1));

  const placements: IndustrialKitPlacement[] = [];
  const groups = new Set<string>();
  const stats: IndustrialKitStats = {
    eligible: candidates.length,
    processed: 0,
    skipped: 0,
    skippedBudget: 0,
    placements: 0,
    triangles: 0,
    drawCalls: 0,
    buildingIds: [],
  };
  for (const { building } of candidates) {
    const ring = building.rings[0] ? cleanRing(building.rings[0]) : [];
    if (ring.length < 3 || angleDeviation(ring) > INDUSTRIAL_KIT.angleTolerance) {
      stats.skipped++;
      continue;
    }
    const local = buildingPlacements(building).filter(placement =>
      registry.modules[placement.moduleId]?.file[placement.variant] !== undefined);
    if (!local.length) continue;
    const triangles = trianglesOf(local, registry);
    const localGroups = new Set(local.map(placement => `${placement.moduleId}#${placement.variant}`));
    const merged = new Set([...groups, ...localGroups]);
    if (stats.triangles + triangles > INDUSTRIAL_KIT.triangleBudget || merged.size > INDUSTRIAL_KIT.drawCallBudget) {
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

export function industrialKitPlacements(data: CityData, registry: KitRegistry): IndustrialKitPlacement[] {
  return layout(data, registry).placements;
}

export function industrialKitStats(data: CityData, registry: KitRegistry): IndustrialKitStats {
  return layout(data, registry).stats;
}

export function industrialKitLayout(data: CityData, registry: KitRegistry): IndustrialKitLayout {
  return layout(data, registry);
}

/** 挂载用视觉内芯：已处理楼缩到 coreScale，避免原体块与组件面 z-fight。 */
export function industrialKitCoreGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry {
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
    geometry.scale(INDUSTRIAL_KIT.coreScale, 1, INDUSTRIAL_KIT.coreScale);
    geometry.translate(center.x, 0, center.z);
    parts.push(geometry);
  }
  if (!parts.length) return new THREE.BufferGeometry();
  const merged = parts.length === 1 ? parts[0]! : mergeGeometries(parts, false)!;
  if (parts.length > 1) for (const part of parts) part.dispose();
  merged.computeBoundingSphere();
  return merged;
}

/** 已处理楼的完整外皮碰撞。 */
export function industrialKitCollisionGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry {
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