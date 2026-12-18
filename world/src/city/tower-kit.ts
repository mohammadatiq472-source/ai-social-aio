/**
 * CBD 塔楼拼楼器（T-040 / T-049）：把出生点附近的塔楼外皮换成 `tw_` 组件。
 *
 * 这里只产出**摆放表**，不挂场景、不加载资产。同一 module + variant 可由调用方合成
 * 一个 InstancedMesh；显式 variant + 现成 Matrix4 是合同，不能退回 KitPlacement 的
 * hash 推导（那会丢掉整栋统一的幕墙颜色）。
 *
 * 几何贴着 `loftGeometry()`：包围盒中心 + footprintScale + tier scale/rotate。组件实测
 * 为 Y-up、底中心锚点、X 轴 3.6m 开间、Y 轴 4.2m 层高、外侧细节在 +Z。
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { CityBuilding, CityData, Point2 } from './data';
import { categoryOf } from './facade-grammar';
import type { KitRegistry, KitModule } from './kit-registry';
import { pickKitVariant } from './kit-registry';
import { buildingBounds } from './landmark';
import { buildingGeometry, landmarkProfiles } from './geometry';
import { buildMassingContext, footprintScale, massingPlan, type MassingContext } from './massing';
import { stableHash } from './materials';

export const TOWER_KIT = {
  bay: 3.6,
  floor: 4.2,
  /** tw_lobby 原生 7.2m 宽 × 8.4m 高，首层带按两楼层处理。 */
  groundHeight: 8.4,
  podiumHeight: 5,
  lobbyHeight: 8.4,
  nearSpawn: 800,
  maxTowers: 99,
  angleTolerance: 35,
  lodDistance: 300,
  lodFromHeight: 120,
  detailTowers: 6,
  triangleBudget: 1_500_000,
  drawCallBudget: 40,
  crownFrom: 150,
  curtainVariants: 3,
  /** stableHash(id) % 5 === 0 ⇒ 20% 的楼用竖鳍做主立面。 */
  finEvery: 5,
} as const;

export interface TowerKitPlacement {
  moduleId: string;
  variant: string;
  matrix: THREE.Matrix4;
}

export interface TowerKitStats {
  /** nearSpawn 内、categoryOf() 判定为 tower 的楼。 */
  eligible: number;
  /** 实际生成组件的楼。 */
  processed: number;
  /** 已处理楼里，转角偏差 15°–35° 的楼。 */
  processedAngled: number;
  /** 转角偏差 >35° 的轮廓，保持原体块。 */
  skipped: number;
  /** 三角或 drawCall 预算放不下的楼。 */
  skippedBudget: number;
  placements: number;
  triangles: number;
  /** 不同 moduleId#variant 组数；挂载后每组恰好一个 InstancedMesh。 */
  drawCalls: number;
  /** 按距离排序的实际处理顺序，预览与后续 LOD 可复用。 */
  buildingIds: string[];
}

export interface TowerKitOptions { maxTowers?: number; nearSpawn?: number }

interface Edge {
  a: Point2;
  b: Point2;
  length: number;
  nx: number;
  nz: number;
  yaw: number;
}

interface TierRing {
  points: Point2[];
  edges: Edge[];
  sign: number;
}

interface Bay { center: Point2; width: number; from: number; to: number }
interface Cut { panels: Bay[]; remainder: number }
export interface TowerKitLayout { placements: TowerKitPlacement[]; stats: TowerKitStats }

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const DEG = Math.PI / 180;
const VARIANT_TRIANGLES: Readonly<Record<string, number>> = {
  'tw_curtain#v10': 12,
  'tw_curtain_x3#v1': 16,
  'tw_curtain_x3#v2': 18,
  'tw_curtain_x3#v3': 16,
  'tw_curtain_x3#v10': 16,
  'tw_spandrel#v10': 10,
  'tw_fin_strip#v10': 16,
  'tw_corner#v10': 12,
  'tw_corner#v11': 8,
  'tw_mech_band#v10': 22,
  'tw_podium_glass#v10': 10,
  'tw_setback#v10': 12,
  'tw_parapet#v10': 12,
};

function signedArea(ring: readonly Point2[]): number {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area / 2;
}

/** OSM 轮廓常带重复闭合点/共线中间点；它们不是转角，先归一化再判断。 */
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
  // 共线中间点会制造假角件；反复删到只剩真正的转角。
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

/** 相邻边方向夹角与 90° 的最大偏差。 */
function angleDeviation(ring: readonly Point2[]): number {
  let worst = 0;
  for (let i = 0; i < ring.length; i++) {
    const prev = ring[(i - 1 + ring.length) % ring.length]!;
    const point = ring[i]!, next = ring[(i + 1) % ring.length]!;
    const ax = point[0] - prev[0], az = point[1] - prev[1];
    const bx = next[0] - point[0], bz = next[1] - point[1];
    const la = Math.hypot(ax, az), lb = Math.hypot(bx, bz);
    if (la < 1e-6 || lb < 1e-6) return 180;
    const cosine = Math.max(-1, Math.min(1, (ax * bx + az * bz) / (la * lb)));
    worst = Math.max(worst, Math.abs(Math.acos(cosine) / DEG - 90));
  }
  return worst;
}

/** 原始 ring 的边序号映射到去重后的边；OSM 重复/共线点不会把 lobby 挪到隔壁。 */
function cleanedEdgeIndex(raw: readonly Point2[], index: number, cleaned: readonly Point2[]): number {
  if (index < 0 || !raw.length) return -1;
  const a = raw[index % raw.length]!, b = raw[(index + 1) % raw.length]!;
  const x = (a[0] + b[0]) / 2, z = (a[1] + b[1]) / 2;
  let best = -1, distance = Infinity;
  for (let edge = 0; edge < cleaned.length; edge++) {
    const from = cleaned[edge]!, to = cleaned[(edge + 1) % cleaned.length]!;
    const dx = to[0] - from[0], dz = to[1] - from[1];
    const lengthSquared = dx * dx + dz * dz;
    const t = lengthSquared > 0 ? Math.max(0, Math.min(1, ((x - from[0]) * dx + (z - from[1]) * dz) / lengthSquared)) : 0;
    const candidate = Math.hypot(x - from[0] - dx * t, z - from[1] - dz * t);
    if (candidate < distance) { distance = candidate; best = edge; }
  }
  return distance < 1e-5 ? best : -1;
}

/** 与 geometry.ts#ringPoints 同一变换；只取外轮廓，内院不铺塔楼立面。 */
function tierRing(building: CityBuilding, scale: number, rotate: number): TierRing {
  const center = buildingBounds(building);
  const footprint = footprintScale(building) * scale;
  const yaw = (rotate ?? 0) * DEG;
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  const source = cleanRing(building.rings[0]!);
  const points = source.map(([x, z]): Point2 => {
    const dx = (x - center.x) * footprint, dz = (z - center.z) * footprint;
    return [center.x + dx * cos - dz * sin, center.z + dx * sin + dz * cos];
  });
  const sign = signedArea(source) > 0 ? 1 : -1;
  const edges = points.map((a, index): Edge => {
    const b = points[(index + 1) % points.length]!;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const length = Math.hypot(dx, dz) || 1;
    const nx = sign * dz / length, nz = -sign * dx / length;
    // 实测 fin/lobby/setback 的挑出几何在本地 +Z；+Z 对准外法线。
    return { a, b, length, nx, nz, yaw: Math.atan2(nx, nz) };
  });
  return { points, edges, sign };
}

function moduleVariant(registry: KitRegistry, moduleId: string, hash: number): { module: KitModule; variant: string } | null {
  const module = registry.modules[moduleId];
  if (!module) return null;
  const highFiles = Object.fromEntries(Object.entries(module.file).filter(([variant]) => variant !== 'v10' && variant !== 'v11'));
  if (!Object.keys(highFiles).length) return module.file.v10 ? { module, variant: 'v10' } : null;
  const { variant } = pickKitVariant({ ...module, file: highFiles }, hash);
  return { module, variant };
}

/** 主幕墙按任务书只取 v1/v2/v3；注册表后续扩展到 9 个变体也不改变整栋一致性。 */
function curtainVariant(registry: KitRegistry, hash: number): string | null {
  const module = registry.modules.tw_curtain;
  if (!module) return null;
  const variants = Object.keys(module.file).filter(variant => variant !== 'v10' && variant !== 'v11').sort();
  const preferred = ['v1', 'v2', 'v3'].filter(variant => variants.includes(variant));
  const choices = preferred.length ? preferred : variants.slice(0, TOWER_KIT.curtainVariants);
  if (!choices.length) return module.file.v10 ?? null;
  return choices[hash % choices.length] ?? null;
}

function compose(
  moduleId: string,
  variant: string,
  x: number,
  y: number,
  z: number,
  yaw: number,
  sx = 1,
  sy = 1,
): TowerKitPlacement {
  const matrix = new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromAxisAngle(Y_AXIS, yaw),
    new THREE.Vector3(sx, sy, 1),
  );
  return { moduleId, variant, matrix };
}

/** exact=true 时面板保持 3.6m，余量留给两端角件，绝不拉宽幕墙。 */
function bays(edge: Edge, start = 0, end = edge.length, exact = false): Cut {
  const length = Math.max(0, end - start);
  if (length < 0.05) return { panels: [], remainder: 0 };
  const count = exact ? Math.max(1, Math.floor(length / TOWER_KIT.bay)) : Math.max(1, Math.round(length / TOWER_KIT.bay));
  const width = exact ? Math.min(TOWER_KIT.bay, length) : length / count;
  const remainder = Math.max(0, length - count * width);
  const offset = start + remainder / 2;
  const dx = (edge.b[0] - edge.a[0]) / edge.length;
  const dz = (edge.b[1] - edge.a[1]) / edge.length;
  const panels = Array.from({ length: count }, (_, index): Bay => {
    const from = offset + width * index, to = from + width;
    const along = (from + to) / 2;
    return { center: [edge.a[0] + dx * along, edge.a[1] + dz * along], width, from, to };
  });
  return { panels, remainder };
}

/** 面板底/顶中心分别贴住下/上环；坡墙时局部 Y 轴沿墙倾斜，不悬浮。 */
function wallPlacement(
  moduleId: string,
  variant: string,
  edge: Edge,
  topEdge: Edge,
  sign: number,
  bay: Bay,
  y: number,
  height: number,
  nativeWidth: number = TOWER_KIT.bay,
  nativeHeight: number = TOWER_KIT.floor,
): TowerKitPlacement {
  const dx = (edge.b[0] - edge.a[0]) / edge.length, dz = (edge.b[1] - edge.a[1]) / edge.length;
  const t = Math.max(0, Math.min(1, ((bay.center[0] - edge.a[0]) * dx + (bay.center[1] - edge.a[1]) * dz) / edge.length));
  const topDx = (topEdge.b[0] - topEdge.a[0]) / topEdge.length, topDz = (topEdge.b[1] - topEdge.a[1]) / topEdge.length;
  const topCenter = new THREE.Vector3(topEdge.a[0] + topDx * t * topEdge.length, y + height,
    topEdge.a[1] + topDz * t * topEdge.length);
  const bottomCenter = new THREE.Vector3(bay.center[0], y, bay.center[1]);
  const yAxis = topCenter.clone().sub(bottomCenter);
  const sy = yAxis.length() / nativeHeight;
  yAxis.normalize();
  const xAxis = new THREE.Vector3(-sign * dx, 0, -sign * dz);
  xAxis.addScaledVector(yAxis, -xAxis.dot(yAxis)).normalize();
  const zAxis = new THREE.Vector3().crossVectors(xAxis, yAxis).normalize();
  const topWidth = bay.width * topEdge.length / edge.length;
  const width = (bay.width + topWidth) / 2;
  const matrix = new THREE.Matrix4().makeBasis(xAxis.multiplyScalar(width / nativeWidth), yAxis.multiplyScalar(sy), zAxis);
  matrix.setPosition(bottomCenter);
  return { moduleId, variant, matrix };
}

function cornerWedgePlacement(
  ring: TierRing,
  topRing: TierRing,
  index: number,
  previousIndex: number,
  y: number,
  height: number,
  previousRemainder: number,
  nextRemainder: number,
  topPreviousRemainder: number,
  topNextRemainder: number,
  variant: string,
): TowerKitPlacement {
  const outerPoints = (source: TierRing, height: number, prevRem: number, nextRem: number): [THREE.Vector3, THREE.Vector3, THREE.Vector3] => {
    const previous = source.edges[previousIndex]!, current = source.edges[index]!;
    const previousDx = (previous.b[0] - previous.a[0]) / previous.length;
    const previousDz = (previous.b[1] - previous.a[1]) / previous.length;
    const currentDx = (current.b[0] - current.a[0]) / current.length;
    const currentDz = (current.b[1] - current.a[1]) / current.length;
    const vertex = source.points[index]!;
    const previousEnd: Point2 = [previous.b[0] - previousDx * prevRem / 2, previous.b[1] - previousDz * prevRem / 2];
    const nextStart: Point2 = [current.a[0] + currentDx * nextRem / 2, current.a[1] + currentDz * nextRem / 2];
    const bisector = new THREE.Vector2(previous.nx + current.nx, previous.nz + current.nz);
    if (bisector.lengthSq() < 1e-8) bisector.set(previous.nx, previous.nz);
    bisector.normalize();
    return [
      new THREE.Vector3(vertex[0] + bisector.x * 0.15, height, vertex[1] + bisector.y * 0.15),
      new THREE.Vector3(previousEnd[0] + previous.nx * 0.15, height, previousEnd[1] + previous.nz * 0.15),
      new THREE.Vector3(nextStart[0] + current.nx * 0.15, height, nextStart[1] + current.nz * 0.15),
    ];
  };
  const [bottomA, bottomB, bottomC] = outerPoints(ring, y, previousRemainder, nextRemainder);
  const [topA, topB, topC] = outerPoints(topRing, y + height, topPreviousRemainder, topNextRemainder);
  const yAxis = topA.clone().sub(bottomA).divideScalar(TOWER_KIT.floor);
  const xAxis = bottomA.clone().sub(bottomB).add(topA.clone().sub(topB)).multiplyScalar(0.5);
  const zAxis = bottomA.clone().sub(bottomC).add(topA.clone().sub(topC)).multiplyScalar(0.5);
  const matrix = new THREE.Matrix4().set(
    xAxis.x, yAxis.x, zAxis.x, bottomA.x,
    xAxis.y, yAxis.y, zAxis.y, bottomA.y,
    xAxis.z, yAxis.z, zAxis.z, bottomA.z,
    0, 0, 0, 1,
  );
  return { moduleId: 'tw_corner', variant, matrix };
}

function addBand(
  out: TowerKitPlacement[],
  ring: TierRing,
  topRing: TierRing,
  y: number,
  height: number,
  main: { moduleId: string; variant: string } | null,
  floor: number,
  registry: KitRegistry,
  buildingId: string,
  entranceEdge: number,
  ground: boolean,
  allowLobby: boolean,
  lod: boolean,
): void {
  const corner = lod && registry.modules.tw_corner?.file.v10
    ? { module: registry.modules.tw_corner, variant: 'v10' }
    : moduleVariant(registry, 'tw_corner', stableHash(`${buildingId}#corner`));
  const cuts = ring.edges.map(edge => bays(edge, 0, edge.length, true));
  const topRemainders = cuts.map((cut, index) => {
    const edge = ring.edges[index]!, topEdge = topRing.edges[index]!;
    const width = cut.panels[0]?.width ?? 0;
    return Math.max(0, topEdge.length - cut.panels.length * width * topEdge.length / edge.length);
  });
  for (let index = 0; index < ring.edges.length; index++) {
    const edge = ring.edges[index]!, topEdge = topRing.edges[index]!;
    let moduleId: string;
    let variant: string | null;
    let nativeHeight: number = TOWER_KIT.floor;
    if (ground) {
      moduleId = 'tw_podium_glass';
      variant = lod && registry.modules[moduleId]?.file.v10
        ? 'v10'
        : moduleVariant(registry, moduleId, stableHash(`${buildingId}#podium`))?.variant ?? null;
      nativeHeight = TOWER_KIT.podiumHeight;
    } else if (floor > 0 && floor % 15 === 0) {
      moduleId = 'tw_mech_band';
      variant = lod && registry.modules[moduleId]?.file.v10
        ? 'v10'
        : moduleVariant(registry, moduleId, stableHash(`${buildingId}#mech`))?.variant ?? null;
    } else if (floor > 0 && floor % 5 === 0) {
      moduleId = 'tw_spandrel';
      variant = lod && registry.modules[moduleId]?.file.v10
        ? 'v10'
        : moduleVariant(registry, moduleId, stableHash(`${buildingId}#spandrel`))?.variant ?? null;
    } else {
      moduleId = main?.moduleId ?? 'tw_curtain';
      variant = lod && main?.variant && registry.modules[moduleId]?.file.v10 ? 'v10' : main?.variant ?? null;
    }
    if (!variant || !registry.modules[moduleId]) continue;

    // 首层入口边中间让给 7.2m 宽的 tw_lobby，两侧仍用 podium glass 收满。
    if (ground && allowLobby && index === entranceEdge && edge.length >= TOWER_KIT.bay * 2.5) {
      const lobbyVariant = moduleVariant(registry, 'tw_lobby', stableHash(`${buildingId}#lobby`))?.variant;
      const lobbyWidth = TOWER_KIT.bay * 2;
      const from = (edge.length - lobbyWidth) / 2, to = edge.length - from;
      if (lobbyVariant) {
        out.push(wallPlacement('tw_lobby', lobbyVariant, edge, topEdge, ring.sign,
          { center: [(edge.a[0] + edge.b[0]) / 2, (edge.a[1] + edge.b[1]) / 2], width: lobbyWidth, from, to },
          y, height, lobbyWidth, TOWER_KIT.lobbyHeight));
      }
      for (const [start, end] of [[0, from], [to, edge.length]] as const) {
        for (const bay of bays(edge, start, end).panels) {
          out.push(wallPlacement(moduleId, variant, edge, topEdge, ring.sign, bay, y, height,
            TOWER_KIT.bay, nativeHeight));
        }
      }
    } else {
      const panels = cuts[index]!.panels;
      const wideVariant = moduleId === 'tw_curtain' && variant && Math.abs(topEdge.length - edge.length) < 1e-6
        && registry.modules.tw_curtain_x3?.file[variant] ? variant : null;
      if (wideVariant) {
        for (let offset = 0; offset < panels.length; offset += 3) {
          const group = panels.slice(offset, offset + 3);
          if (group.length === 3) {
            const first = group[0]!, last = group[2]!;
            const bay: Bay = {
              center: [(first.center[0] + last.center[0]) / 2, (first.center[1] + last.center[1]) / 2],
              width: last.to - first.from,
              from: first.from,
              to: last.to,
            };
            out.push(wallPlacement('tw_curtain_x3', wideVariant, edge, topEdge, ring.sign, bay, y, height,
              TOWER_KIT.bay * 3, nativeHeight));
          } else {
            for (const bay of group) {
              out.push(wallPlacement(moduleId, variant, edge, topEdge, ring.sign, bay, y, height,
                TOWER_KIT.bay, nativeHeight));
            }
          }
        }
      } else {
        for (const bay of panels) {
          out.push(wallPlacement(moduleId, variant, edge, topEdge, ring.sign, bay, y, height,
            TOWER_KIT.bay, nativeHeight));
        }
      }
    }
  }

  if (corner) {
    for (let index = 0; index < ring.points.length; index++) {
      const previousIndex = (index - 1 + ring.edges.length) % ring.edges.length;
      const previous = ring.edges[previousIndex]!;
      const bottom = new THREE.Vector3(ring.points[index]![0], y, ring.points[index]![1]);
      const top = new THREE.Vector3(topRing.points[index]![0], y + height, topRing.points[index]![1]);
      const yAxis = top.clone().sub(bottom);
      const sy = yAxis.length() / TOWER_KIT.floor;
      yAxis.normalize();
      const xAxis = new THREE.Vector3(-ring.sign * (previous.b[0] - previous.a[0]) / previous.length, 0,
        -ring.sign * (previous.b[1] - previous.a[1]) / previous.length);
      xAxis.addScaledVector(yAxis, -xAxis.dot(yAxis)).normalize();
      const zAxis = new THREE.Vector3().crossVectors(xAxis, yAxis).normalize();
      const prevRemainder = ground && previousIndex === entranceEdge && previous.length >= TOWER_KIT.bay * 2.5
        ? 0 : Math.max(cuts[previousIndex]!.remainder, topRemainders[previousIndex]!);
      const nextRemainder = ground && index === entranceEdge && ring.edges[index]!.length >= TOWER_KIT.bay * 2.5
        ? 0 : Math.max(cuts[index]!.remainder, topRemainders[index]!);
      const current = ring.edges[index]!;
      const previousDx = (previous.b[0] - previous.a[0]) / previous.length;
      const previousDz = (previous.b[1] - previous.a[1]) / previous.length;
      const currentDx = (current.b[0] - current.a[0]) / current.length;
      const currentDz = (current.b[1] - current.a[1]) / current.length;
      const turn = Math.atan2(
        (previousDx * currentDz - previousDz * currentDx) * ring.sign,
        previousDx * currentDx + previousDz * currentDz,
      );
      if (Math.abs(Math.abs(turn) - Math.PI / 2) > 1e-6 && registry.modules.tw_corner?.file.v11) {
        const topPreviousRemainder = ground && previousIndex === entranceEdge
          && previous.length >= TOWER_KIT.bay * 2.5 ? 0 : topRemainders[previousIndex]!;
        const topNextRemainder = ground && index === entranceEdge
          && ring.edges[index]!.length >= TOWER_KIT.bay * 2.5 ? 0 : topRemainders[index]!;
        out.push(cornerWedgePlacement(ring, topRing, index, previousIndex, y, height,
          prevRemainder, nextRemainder, topPreviousRemainder, topNextRemainder, 'v11'));
        continue;
      }
      // 直角角件同时收相邻两条边的余量，局部 X/Z 独立缩放；原生半宽 0.3m。
      const sx = (prevRemainder / 2 + 0.3) / 0.3;
      const sz = (nextRemainder / 2 + 0.3) / 0.3;
      const matrix = new THREE.Matrix4().makeBasis(xAxis.multiplyScalar(sx), yAxis.multiplyScalar(sy), zAxis.multiplyScalar(sz));
      matrix.setPosition(bottom);
      out.push({ moduleId: 'tw_corner', variant: corner.variant, matrix });
    }
  }
}

function addRing(
  out: TowerKitPlacement[],
  ring: TierRing,
  y: number,
  moduleId: string,
  variant: string,
  inset = 0,
): void {
  for (const edge of ring.edges) {
    const length = Math.max(0.1, edge.length - inset * 2);
    const dx = (edge.b[0] - edge.a[0]) / edge.length, dz = (edge.b[1] - edge.a[1]) / edge.length;
    const shifted: Edge = {
      ...edge,
      a: [edge.a[0] + dx * inset - edge.nx * inset, edge.a[1] + dz * inset - edge.nz * inset],
      b: [edge.b[0] - dx * inset - edge.nx * inset, edge.b[1] - dz * inset - edge.nz * inset],
      length,
    };
    for (const bay of bays(shifted).panels) {
      out.push(compose(moduleId, variant, bay.center[0], y, bay.center[1], edge.yaw, bay.width / TOWER_KIT.bay));
    }
  }
}

function buildingPlacements(building: CityBuilding, registry: KitRegistry, context: MassingContext, lod: boolean): TowerKitPlacement[] {
  const out: TowerKitPlacement[] = [];
  const plan = massingPlan(building, context);
  const hash = stableHash(building.id);
  const fin = hash % TOWER_KIT.finEvery === 0;
  const mainId = fin ? 'tw_fin_strip' : 'tw_curtain';
  const mainVariant = fin
    ? moduleVariant(registry, mainId, hash)?.variant ?? null
    : curtainVariant(registry, hash);
  const main = mainVariant ? { moduleId: mainId, variant: mainVariant } : null;
  const street = context.street(building);
  const rawRing = building.rings[0]!;
  const sourceEdges = cleanRing(rawRing);
  const streetEdge = cleanedEdgeIndex(rawRing, street.edge, sourceEdges);
  const entranceEdge = streetEdge >= 0
    ? streetEdge
    : sourceEdges.reduce((best, point, index) => {
      const next = sourceEdges[(index + 1) % sourceEdges.length]!;
      const length = Math.hypot(next[0] - point[0], next[1] - point[1]);
      const prev = sourceEdges[(best - 1 + sourceEdges.length) % sourceEdges.length]!;
      const bestNext = sourceEdges[(best + 1) % sourceEdges.length]!;
      return length > Math.hypot(bestNext[0] - prev[0], bestNext[1] - prev[1]) ? index : best;
    }, 0);

  // 用完整 rings，而不是只取 tiers：tiers 在塔冠处被 trim，直接拿会把 >100m 楼的
  // 塔冠留空。水平环代表退台；竖直环按**全局** 4.2m 楼层网格切，跨退台也不重置层号。
  const rings = plan.rings;
  for (let index = 0; index < rings.length - 1; index++) {
    const lower = rings[index]!, upper = rings[index + 1]!;
    const lowerRing = tierRing(building, lower.scale, lower.rotate);
    if (upper.y - lower.y <= 1e-4) {
      if (upper.scale < lower.scale - 1e-6) {
        const setback = lod && registry.modules.tw_setback?.file.v10
          ? { module: registry.modules.tw_setback, variant: 'v10' }
          : moduleVariant(registry, 'tw_setback', stableHash(`${building.id}#setback`));
        if (setback) addRing(out, lowerRing, lower.y, 'tw_setback', setback.variant);
      }
      continue;
    }
    let y = lower.y;
    while (y < upper.y - 0.05) {
      const ground = y < TOWER_KIT.groundHeight - 1e-6;
      const floor = ground ? 0 : Math.floor((y + 1e-6) / TOWER_KIT.floor);
      const boundary = ground
        ? Math.min(TOWER_KIT.groundHeight, upper.y)
        : Math.min((floor + 1) * TOWER_KIT.floor, upper.y);
      if (boundary <= y + 1e-6) { y = upper.y; break; }
      const height = boundary - y;
      const t0 = (y - lower.y) / (upper.y - lower.y);
      const t1 = (boundary - lower.y) / (upper.y - lower.y);
      const bottomRing = tierRing(building,
        lower.scale + (upper.scale - lower.scale) * t0,
        lower.rotate + (upper.rotate - lower.rotate) * t0);
      const topRing = tierRing(building,
        lower.scale + (upper.scale - lower.scale) * t1,
        lower.rotate + (upper.rotate - lower.rotate) * t1);
      addBand(out, bottomRing, topRing, y, height, main, floor, registry, building.id, entranceEdge,
        ground, y <= 1e-6, lod || y >= TOWER_KIT.lodFromHeight);
      y = boundary;
    }
  }

  const topRing = rings[rings.length - 1]!;
  const top = tierRing(building, topRing.scale, topRing.rotate);
  const parapet = lod && registry.modules.tw_parapet?.file.v10
    ? { module: registry.modules.tw_parapet, variant: 'v10' }
    : moduleVariant(registry, 'tw_parapet', stableHash(`${building.id}#parapet`));
  if (parapet) addRing(out, top, building.height, 'tw_parapet', parapet.variant);
  if (building.height > TOWER_KIT.crownFrom) {
    const crown = moduleVariant(registry, 'tw_crown_frame', stableHash(`${building.id}#crown`));
    if (crown) addRing(out, top, building.height + 1.6, 'tw_crown_frame', crown.variant, 0.4);
  }
  return out;
}

function triangleCount(placements: readonly TowerKitPlacement[], registry: KitRegistry): number {
  let triangles = 0;
  for (const placement of placements) {
    triangles += VARIANT_TRIANGLES[`${placement.moduleId}#${placement.variant}`]
      ?? registry.modules[placement.moduleId]?.triangles ?? 0;
  }
  return triangles;
}

function layout(data: CityData, registry: KitRegistry, options: TowerKitOptions = {}): TowerKitLayout {
  const nearSpawn = Number.isFinite(options.nearSpawn) ? Math.max(0, options.nearSpawn!) : TOWER_KIT.nearSpawn;
  const maxTowers = Number.isFinite(options.maxTowers) ? Math.max(0, Math.floor(options.maxTowers!)) : TOWER_KIT.maxTowers;
  const spawn = data.spawn;
  const candidates = data.buildings
    .filter(building => categoryOf(building) === 'tower')
    .map(building => {
      const center = buildingBounds(building);
      return { building, distance: Math.hypot(center.x - spawn[0], center.z - spawn[2]) };
    })
    .filter(candidate => candidate.distance <= nearSpawn)
    .sort((a, b) => a.distance - b.distance || a.building.id.localeCompare(b.building.id));

  const context = buildMassingContext(data.buildings, data.roads);
  const placements: TowerKitPlacement[] = [];
  const groups = new Set<string>();
  const stats: TowerKitStats = {
    eligible: candidates.length,
    processed: 0,
    processedAngled: 0,
    skipped: 0,
    skippedBudget: 0,
    placements: 0,
    triangles: 0,
    drawCalls: 0,
    buildingIds: [],
  };
  for (const { building, distance } of candidates) {
    if (stats.processed >= maxTowers) break;
    const ring = building.rings[0];
    const outline = ring ? cleanRing(ring) : [];
    const deviation = outline.length >= 3 ? angleDeviation(outline) : 180;
    if (outline.length < 3 || deviation > TOWER_KIT.angleTolerance) {
      stats.skipped++;
      continue;
    }
    const local = buildingPlacements(building, registry, context,
      distance > TOWER_KIT.lodDistance || stats.processed >= TOWER_KIT.detailTowers);
    if (!local.length) continue;
    const triangles = triangleCount(local, registry);
    const localGroups = new Set(local.map(item => `${item.moduleId}#${item.variant}`));
    const mergedGroups = new Set([...groups, ...localGroups]);
    if (stats.triangles + triangles > TOWER_KIT.triangleBudget || mergedGroups.size > TOWER_KIT.drawCallBudget) {
      stats.skippedBudget++;
      continue;
    }
    placements.push(...local);
    for (const group of localGroups) groups.add(group);
    stats.processed++;
    if (deviation >= 15 - 1e-6) stats.processedAngled++;
    stats.buildingIds.push(building.id);
    stats.triangles += triangles;
  }
  stats.placements = placements.length;
  stats.drawCalls = groups.size;
  return { placements, stats };
}

/** 出生点 800m 内的塔楼组件摆放表；确定性只依赖 id 与输入数据。 */
export function towerKitPlacements(data: CityData, registry: KitRegistry, options: TowerKitOptions = {}): TowerKitPlacement[] {
  return layout(data, registry, options).placements;
}

/** 与摆放表共用同一条预算路径，避免验收数字与实际挂载口径漂移。 */
export function towerKitStats(data: CityData, registry: KitRegistry, options: TowerKitOptions = {}): TowerKitStats {
  return layout(data, registry, options).stats;
}

/** 一次算出摆放表与统计，挂载/预览不必重复跑全城布局。 */
export function towerKitLayout(data: CityData, registry: KitRegistry, options: TowerKitOptions = {}): TowerKitLayout {
  return layout(data, registry, options);
}

/**
 * 挂载用视觉内芯：只保留已处理塔楼的 roof + 72% 内芯，避免原幕墙和组件面 z-fight。
 * 碰撞另走 towerKitCollisionGeometry()；这份几何只进视觉层。
 */
export function towerKitCoreGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry {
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
    geometry.scale(0.72, 1, 0.72);
    geometry.translate(center.x, 0, center.z);
    parts.push(geometry);
  }
  if (!parts.length) return new THREE.BufferGeometry();
  const merged = parts.length === 1 ? parts[0]! : mergeGeometries(parts, false)!;
  if (parts.length > 1) for (const part of parts) part.dispose();
  merged.computeBoundingSphere();
  return merged;
}

/** 已处理塔楼的完整外皮碰撞；视觉换成内芯后玩家仍撞原来的墙。 */
export function towerKitCollisionGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry {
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
