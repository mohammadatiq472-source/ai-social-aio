/**
 * 商业街 / 通用低层楼拼楼器（T-089）：首层底商为主，东门老街先做。
 *
 * 结构照 `tower-kit.ts` / `village-kit.ts` / `residential-kit.ts`：只产出**摆放表**，
 * 不挂场景、不加载资产；同一 module#variant 由调用方合成一个 InstancedMesh。
 *
 * 范围（任务书 T-089）：`categoryOf() === 'generic'` 且高度 < 24m 的楼——罗湖（东门老街）目前
 * 没有分区楼型，`categoryOf` 的兜底正好把低层楼判成 generic（罗湖 13,296 栋里 9,353 栋 <24m）。
 * 「商业街分区里的低层楼」在分区数据落地后由同一个 generic 过滤覆盖（分区是 zone 类型，
 * 不写进 `buildings[].category`），这条口径写在注释里，避免以后误加一套 zone 依赖。
 *
 * 组件（T-098 已验收，实测 3.8m 开间 × 3.0m 标准层、首层骑楼 4.6m 高）：
 * - 首层：每开间 `cs_arcade`（柱廊）+ `cs_shutter`（卷帘门，柱廊墙前）；40% 开间加 `cs_awning`，
 *   30% 开间加 `cs_shop_sign`（竖/横招牌随机变体）；
 * - 标准层：每开间 `cs_upper_window`（二楼小窗）；
 * - 预算：任务没给数，沿用其它拼楼器口径 **90 万三角 / 30 drawCall**，出生点 1.2km 内、
 *   按距离由近到远先到先得，超预算保持原体块并计 `skippedBudget`；
 * - 内芯 0.72、碰撞保留完整外皮（同 T-064）。
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { CityBuilding, CityData, CityRoad, Point2 } from './data';
import { categoryOf } from './facade-grammar';
import type { KitRegistry } from './kit-registry';
import { buildingBounds } from './landmark';
import { buildingGeometry, landmarkProfiles } from './geometry';
import { buildMassingContext } from './massing';
import { stableHash } from './materials';

export const STREET_KIT = {
  /** cs_arcade / cs_shutter 的开间模数（GLB bounds 宽 3.76m）。 */
  bay: 3.8,
  /** 标准层高（cs_upper_window 原生 3.0m 模块）。 */
  floor: 3.0,
  /** 首层骑楼高（cs_arcade 原生 4.6m）。 */
  groundHeight: 4.6,
  /** 只处理低层楼（<24m）。 */
  maxHeight: 24,
  angleTolerance: 20,
  nearSpawn: 1200,
  triangleBudget: 900_000,
  drawCallBudget: 30,
  awningPercent: 40,
  signPercent: 30,
  minRemainder: 0.05,
  coreScale: 0.72,
} as const;

export interface StreetKitPlacement {
  moduleId: string;
  variant: string;
  matrix: THREE.Matrix4;
}

export interface StreetKitStats {
  /** categoryOf generic 且 <24m 的楼（罗湖 9,353）。 */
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

export interface StreetKitLayout {
  placements: StreetKitPlacement[];
  stats: StreetKitStats;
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
  const count = Math.max(1, Math.round(edge.length / STREET_KIT.bay));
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
  nativeHeight: number,
): StreetKitPlacement {
  const dx = (edge.b[0] - edge.a[0]) / edge.length;
  const dz = (edge.b[1] - edge.a[1]) / edge.length;
  const xAxis = new THREE.Vector3(-edge.sign * dx, 0, -edge.sign * dz);
  const yAxis = Y_AXIS.clone();
  const zAxis = new THREE.Vector3().crossVectors(xAxis, yAxis).normalize();
  const matrix = new THREE.Matrix4().makeBasis(
    xAxis.multiplyScalar(bay.width / STREET_KIT.bay),
    yAxis.multiplyScalar(height / nativeHeight),
    zAxis,
  );
  matrix.setPosition(bay.center[0], y, bay.center[1]);
  return { moduleId, variant, matrix };
}

function variantOf(buildingId: string, tag: string, count: number): string {
  return `v${1 + stableHash(`${buildingId}#${tag}`) % count}`;
}

function buildingPlacements(building: CityBuilding): StreetKitPlacement[] {
  const out: StreetKitPlacement[] = [];
  const source = cleanRing(building.rings[0]!);
  const sign = signedArea(source) > 0 ? 1 : -1;
  const edges = ringEdges(source, sign);
  const bayLists = edges.map(edge => bays(edge));
  const height = building.height;
  const groundHeight = Math.min(STREET_KIT.groundHeight, height);
  const floorCount = Math.max(1, Math.floor((height - groundHeight) / STREET_KIT.floor + 1e-9));

  for (let e = 0; e < edges.length; e++) {
    for (let b = 0; b < bayLists[e]!.length; b++) {
      const bay = bayLists[e]![b]!;
      const edge = edges[e]!;
      // 柱廊与卷帘门同格：卷帘门在柱廊墙前（T-098 已验证可见）。
      out.push(panel('cs_arcade', variantOf(building.id, 'arcade', 3), edge, bay, 0, groundHeight, 4.6));
      out.push(panel('cs_shutter', variantOf(building.id, 'shutter', 3), edge, bay, 0, groundHeight, 3.1));
      if (stableHash(`${building.id}#awning#e${e}#b${b}`) % 100 < STREET_KIT.awningPercent) {
        out.push(panel('cs_awning', variantOf(building.id, 'awning', 2), edge, bay, 0, groundHeight, 4.6));
      }
      if (stableHash(`${building.id}#sign#e${e}#b${b}`) % 100 < STREET_KIT.signPercent) {
        out.push(panel('cs_shop_sign', variantOf(building.id, 'sign', 2), edge, bay, 0, groundHeight, 4.6));
      }
    }
  }

  // 标准层：二楼小窗（原生 3.0m 模块）。
  for (let floor = 0; floor < floorCount; floor++) {
    const y = groundHeight + floor * STREET_KIT.floor;
    const band = Math.min(STREET_KIT.floor, height - y);
    if (band <= 0.2) continue;
    for (let e = 0; e < edges.length; e++) {
      for (const bay of bayLists[e]!) {
        out.push(panel('cs_upper_window', variantOf(building.id, 'upper', 2), edges[e]!, bay, y, band, 3.0));
      }
    }
  }
  return out;
}

function trianglesOf(placements: readonly StreetKitPlacement[], registry: KitRegistry): number {
  let triangles = 0;
  for (const placement of placements) triangles += registry.modules[placement.moduleId]?.triangles ?? 0;
  return triangles;
}

function layout(data: CityData, registry: KitRegistry): StreetKitLayout {
  const spawn = data.spawn;
  const candidates = data.buildings
    .filter(building => {
      const category = categoryOf(building);
      return category === 'generic' && (building.height ?? 0) < STREET_KIT.maxHeight;
    })
    .map(building => ({ building, distance: Math.hypot(buildingBounds(building).x - spawn[0], buildingBounds(building).z - spawn[2]) }))
    .sort((a, b) => a.distance - b.distance || (a.building.id < b.building.id ? -1 : 1));

  const placements: StreetKitPlacement[] = [];
  const groups = new Set<string>();
  const stats: StreetKitStats = {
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
    if (distance > STREET_KIT.nearSpawn) { stats.outOfRange++; continue; }
    const ring = building.rings[0] ? cleanRing(building.rings[0]) : [];
    if (ring.length < 3 || angleDeviation(ring) > STREET_KIT.angleTolerance) {
      stats.skipped++;
      continue;
    }
    const local = buildingPlacements(building).filter(placement =>
      registry.modules[placement.moduleId]?.file[placement.variant] !== undefined);
    if (!local.length) continue;
    const triangles = trianglesOf(local, registry);
    const localGroups = new Set(local.map(placement => `${placement.moduleId}#${placement.variant}`));
    const merged = new Set([...groups, ...localGroups]);
    if (stats.triangles + triangles > STREET_KIT.triangleBudget || merged.size > STREET_KIT.drawCallBudget) {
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

export function streetKitPlacements(data: CityData, registry: KitRegistry): StreetKitPlacement[] {
  return layout(data, registry).placements;
}

export function streetKitStats(data: CityData, registry: KitRegistry): StreetKitStats {
  return layout(data, registry).stats;
}

export function streetKitLayout(data: CityData, registry: KitRegistry): StreetKitLayout {
  return layout(data, registry);
}

// ─────────────────────────────────────────────────────────────────────────────
// W-026：civic 立面块（crt_facade_block 法院 / pol_facade_block 警察局）的可见层挂载。
//
// 背景：这两件 GLB 已经贴好图（W-019/W-023），`verify-kit-textures` 也记了账，但**没有任何
// builder 引用它们**——street-kit 只产 cs_*，props 只实例化 lamp/pole/bin/hydrant/bench，
// facadeChunks 是程序化立面。结果 GPU 浏览器在 futian/nanshan/guangzhou/zhongshan 都查不到
// `CityKit_CourtAshlar` / `CityKit_PolPlaster`。
//
// 本函数走**方案 B（可见层）**：只对命中「法院/警察局」的 civic 楼，把 kit 立面块贴在其外环
// 最长边上（不排除原程序化立面，允许轻微重叠），每场景上限 ≤20 栋 / ≤200 mesh。
// 不做核心墙/碰撞（那是方案 A 的活，见任务卡）。
//
// 命中口径（先测量再动手，见 W-026 报告）：
//   - `kind === 'civic'` 且名字命中「法院/法庭/审判/检察院」→ crt_facade_block；
//   - `kind === 'civic'` 且名字命中「公安/警察/police/派出所」→ pol_facade_block；
//   - 名字命中但 `kind` 缺失（guangzhou/zhongshan 的 OSM 数据没有 kind）时，靠强关键词兜底。
// 名字里的 "Court"（住宅「XX Court」）必须排除，否则会误挂到住宅楼。
// ─────────────────────────────────────────────────────────────────────────────

export const CIVIC_KIT = {
  /** 单场景最多挂几栋（任务卡 ≤20）。 */
  maxBuildings: 20,
  /** 单场景最多几个 InstancedMesh（任务卡 ≤200；实际每栋 1–2 个，远低于此）。 */
  maxMeshes: 200,
  /** 立面块原生尺寸（registry bounds：crt 15.2×12×10，pol 14.2×11.8×9.9）。 */
  crtWidth: 15.2,
  crtHeight: 12.0,
  polWidth: 14.2,
  polHeight: 11.8,
  /** 立面块沿墙最多放几块（长边封顶，避免 200m 的政府大院刷满）。 */
  maxChunksPerEdge: 4,
  /** 立面块贴墙后向外留的缝（米），避免与体块 z-fighting。W-027：0.35→0.08（任务卡 0.05–0.1）。 */
  skinOffset: 0.08,
  /** 只给这个高度以上的楼挂（太矮的楼贴 12m 立面块会穿顶）。 */
  minHeight: 8,
  /**
   * W-027：最近边离最近道路超过这个距离（米）就跳过该楼——楼深在街区内部，
   * 立面贴在内巷玩家在街上看不到，挂了等于没挂。
   */
  maxRoadDistance: 40,
  /** W-027：纵向最多叠几层立面块（覆盖整层高度）。楼高 / 原生块高，封顶避免超高楼刷满。 */
  maxVerticalStacks: 6,
} as const;

export type CivicFacadeKind = 'court' | 'police';

export interface CivicFacadePlacement extends StreetKitPlacement {
  /** 命中的楼 id（测试/调试用）。 */
  buildingId: string;
  /** 命中类别。 */
  civic: CivicFacadeKind;
}

export interface CivicFacadeStats {
  /** 命中法院/警察局的楼（未过预算/高度筛前）。 */
  matched: number;
  /** 实际挂了立面块的楼。 */
  processed: number;
  /** 因高度/环退化跳过。 */
  skipped: number;
  /** 因预算/栋数上限跳过。 */
  skippedBudget: number;
  /** W-027：因最近边离最近道路 > maxRoadDistance 跳过（深在街区内部）。 */
  skippedFarRoad: number;
  placements: number;
  meshes: number;
  triangles: number;
  buildingIds: string[];
  /**
   * W-027：每栋已挂楼的法线朝向诊断（给 P4 断言用）。
   * `edgeNormal` 是摆放边的外法线（单位向量，[x,z]）；`roadDir` 是"最近道路方向"——
   * 从摆放边中点指向最近道路线段最近点的单位向量；`angleDeg` 是两者夹角（0=正对道路）。
   */
  facing: CivicFacingSample[];
}

/** W-027：一栋已挂楼的法线/道路朝向样本（P4 用）。 */
export interface CivicFacingSample {
  buildingId: string;
  civic: CivicFacadeKind;
  /** 摆放边外法线（单位向量 [x,z]）。 */
  edgeNormal: [number, number];
  /** 摆放边中点到最近道路线段最近点的方向（单位向量 [x,z]）。 */
  roadDir: [number, number];
  /** 法线与道路方向夹角（度，0–180；≤60 视为"朝街"）。 */
  angleDeg: number;
  /** 摆放边中点离最近道路的距离（米）。 */
  roadDistance: number;
}

export interface CivicFacadeLayout {
  placements: CivicFacadePlacement[];
  stats: CivicFacadeStats;
}

const COURT_RE = /法院|法庭|审判|检察院|tribunal|court of|law court|high court/i;
const POLICE_RE = /公安|警察|派出所|police/i;

/** 从楼名判定 civic 立面类别；不命中返回 null。住宅「XX Court」不算法院。 */
export function civicFacadeKindOf(building: CityBuilding): CivicFacadeKind | null {
  const name = `${building.name ?? ''} ${building.nameEn ?? ''}`.trim();
  if (!name) return null;
  // 警察优先：公安局/派出所里也可能出现「法院」字样极少，但先判警察更稳。
  if (POLICE_RE.test(name)) return 'police';
  // 法院：必须命中强关键词（法院/法庭/审判/检察院/tribunal/law court），
  // 且**排除**住宅「XX Court」——那些是 "Court" 结尾的楼名，不是法院。
  if (COURT_RE.test(name)) return 'court';
  return null;
}

/**
 * W-027：点到最近道路（`roads[].points` 折线）的最近点。
 * 返回距离 + 最近点坐标 + 从点指向最近点的单位方向（道路方向，P4 用）。
 * 没有道路时返回 `{ distance: Infinity }`。
 */
function nearestRoad(roads: readonly CityRoad[], px: number, pz: number): {
  distance: number;
  nearest: Point2 | null;
  dir: [number, number] | null;
} {
  let best = Infinity;
  let nearest: Point2 | null = null;
  for (const road of roads) {
    const pts = road.points;
    for (let i = 0; i < pts.length - 1; i++) {
      const ax = pts[i]![0], az = pts[i]![1], bx = pts[i + 1]![0], bz = pts[i + 1]![1];
      const dx = bx - ax, dz = bz - az;
      const len2 = dx * dx + dz * dz;
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2)) : 0;
      const cx = ax + t * dx, cz = az + t * dz;
      const d = Math.hypot(px - cx, pz - cz);
      if (d < best) { best = d; nearest = [cx, cz]; }
    }
  }
  if (!nearest) return { distance: Infinity, nearest: null, dir: null };
  const vx = nearest[0] - px, vz = nearest[1] - pz;
  const vlen = Math.hypot(vx, vz) || 1;
  return { distance: best, nearest, dir: [vx / vlen, vz / vlen] };
}

/**
 * W-027：取"离最近道路最近的那条边"。
 * 用每条边中点到最近道路的距离比较（比整条边最短距离更稳：中点在墙面上，代表这面墙的朝向）。
 * 返回边 + 该边中点离道路的距离 + 中点指向道路的方向。
 */
function nearestRoadEdge(
  edges: readonly Edge[],
  roads: readonly CityRoad[],
): { edge: Edge; distance: number; roadDir: [number, number] } | null {
  if (!roads.length) return null;
  const MAX_ANGLE_DEG = 60;
  let best: { edge: Edge; distance: number; roadDir: [number, number] } | null = null;
  // 候选：道路在墙外正前方（外法线与指向道路方向夹角 < 90°）的边。
  const facing: { edge: Edge; distance: number; roadDir: [number, number]; angleDeg: number }[] = [];
  for (const edge of edges) {
    const mx = (edge.a[0] + edge.b[0]) / 2;
    const mz = (edge.a[1] + edge.b[1]) / 2;
    const road = nearestRoad(roads, mx, mz);
    if (!road.dir) continue;
    const candidate = { edge, distance: road.distance, roadDir: road.dir };
    if (!best || road.distance < best.distance) best = candidate;
    const dot = edge.nx * road.dir[0] + edge.nz * road.dir[1];
    if (dot > 0) {
      facing.push({ ...candidate, angleDeg: Math.acos(Math.min(1, dot)) / DEG });
    }
  }
  if (!facing.length) return best;
  // W-027：优先"朝街夹角 ≤60°"的边——只按中点距离挑，会挑到"离道路拐角很近、但墙背对/
  // 斜对道路"的边（实测 40259 是 61°、36740 原本 121°），立面贴在斜背面玩家仍看不清。
  // 在 ≤60° 的边里取最近；没有 ≤60° 的边时，取夹角最小的（最接近朝街）。
  const within = facing.filter(entry => entry.angleDeg <= MAX_ANGLE_DEG);
  if (within.length) {
    within.sort((a, b) => a.distance - b.distance);
    return within[0]!;
  }
  facing.sort((a, b) => a.angleDeg - b.angleDeg);
  return facing[0]!;
}

/** 每栋楼沿摆放边放几块立面块：按边长 / 原生宽度取整，封顶 maxChunksPerEdge。 */
function civicChunks(edge: Edge, width: number): Bay[] {
  const count = Math.max(1, Math.min(CIVIC_KIT.maxChunksPerEdge, Math.round(edge.length / width)));
  const span = edge.length / count;
  const dx = (edge.b[0] - edge.a[0]) / edge.length;
  const dz = (edge.b[1] - edge.a[1]) / edge.length;
  return Array.from({ length: count }, (_, index): Bay => {
    const along = span * (index + 0.5);
    return { center: [edge.a[0] + dx * along, edge.a[1] + dz * along], width: span };
  });
}

/**
 * 立面块摆放：与 `panel()` 同一套 basis，但**块朝外**（+Z 面贴墙外侧）。
 *
 * W-027 改动：
 * - 纵向**覆盖整层高度**：`y` 是该块底高，块按原生高度放（不再压扁），由调用方按楼高叠
 *   `ceil(height/nativeHeight)` 层。这样 24m 的楼不会被 12m 的块只盖住下半截。
 * - 沿法线**向外**移 `skinOffset`（0.08m）：W-026 的偏移方向其实是朝内（`-edge.sign` 反了），
 *   这里修正为朝外，块正面（GLB 局部 z=+1.9）落在墙外，避免与原体块共面闪烁。
 */
function civicPanel(
  moduleId: string,
  variant: string,
  edge: Edge,
  bay: Bay,
  y: number,
  nativeWidth: number,
): StreetKitPlacement {
  const dx = (edge.b[0] - edge.a[0]) / edge.length;
  const dz = (edge.b[1] - edge.a[1]) / edge.length;
  // 与 panel() 同向：xAxis 沿边、zAxis 朝外法线。块正面在 +Z，贴墙后向墙外凸出。
  const xAxis = new THREE.Vector3(-edge.sign * dx, 0, -edge.sign * dz);
  const yAxis = Y_AXIS.clone();
  const zAxis = new THREE.Vector3().crossVectors(xAxis, yAxis).normalize();
  const matrix = new THREE.Matrix4().makeBasis(
    xAxis.multiplyScalar(bay.width / nativeWidth),
    yAxis,
    zAxis,
  );
  // 外法线 = edge.nx/edge.nz（与 zAxis 同向）。沿它向外移 skinOffset。
  matrix.setPosition(
    bay.center[0] + edge.nx * CIVIC_KIT.skinOffset,
    y,
    bay.center[1] + edge.nz * CIVIC_KIT.skinOffset,
  );
  return { moduleId, variant, matrix };
}

function civicLayout(data: CityData, registry: KitRegistry): CivicFacadeLayout {
  const spawn = data.spawn;
  const roads = data.roads;
  const candidates = data.buildings
    .map(building => ({ building, civic: civicFacadeKindOf(building) }))
    .filter((entry): entry is { building: CityBuilding; civic: CivicFacadeKind } => entry.civic !== null)
    .map(entry => ({
      ...entry,
      distance: Math.hypot(buildingBounds(entry.building).x - spawn[0], buildingBounds(entry.building).z - spawn[2]),
    }))
    .sort((a, b) => a.distance - b.distance || (a.building.id < b.building.id ? -1 : 1));

  const placements: CivicFacadePlacement[] = [];
  const meshKeys = new Set<string>();
  const stats: CivicFacadeStats = {
    matched: candidates.length,
    processed: 0,
    skipped: 0,
    skippedBudget: 0,
    skippedFarRoad: 0,
    placements: 0,
    meshes: 0,
    triangles: 0,
    buildingIds: [],
    facing: [],
  };
  for (const { building, civic } of candidates) {
    if (stats.processed >= CIVIC_KIT.maxBuildings) { stats.skippedBudget++; continue; }
    if ((building.height ?? 0) < CIVIC_KIT.minHeight) { stats.skipped++; continue; }
    const ring = building.rings[0] ? cleanRing(building.rings[0]) : [];
    if (ring.length < 3 || angleDeviation(ring) > STREET_KIT.angleTolerance) { stats.skipped++; continue; }
    const sign = signedArea(ring) > 0 ? 1 : -1;
    const edges = ringEdges(ring, sign);
    // W-027：摆放边 = 离最近道路最近的那条边（不再取最长边——最长边常朝内巷）。
    const pick = nearestRoadEdge(edges, roads);
    if (!pick) { stats.skippedFarRoad++; continue; }
    // W-027：最近边离最近道路 > 40m 的楼跳过（深在街区内部，街上看不到）。
    if (pick.distance > CIVIC_KIT.maxRoadDistance) { stats.skippedFarRoad++; continue; }
    const edge = pick.edge;
    const moduleId = civic === 'court' ? 'crt_facade_block' : 'pol_facade_block';
    const nativeWidth = civic === 'court' ? CIVIC_KIT.crtWidth : CIVIC_KIT.polWidth;
    const nativeHeight = civic === 'court' ? CIVIC_KIT.crtHeight : CIVIC_KIT.polHeight;
    // 只保留 registry 里真有文件的变体（v1）。
    if (registry.modules[moduleId]?.file['v1'] === undefined) { stats.skipped++; continue; }
    // W-027：纵向叠层覆盖整层高度（楼高 / 原生块高，封顶 maxVerticalStacks）。
    const stacks = Math.max(1, Math.min(CIVIC_KIT.maxVerticalStacks, Math.ceil((building.height ?? nativeHeight) / nativeHeight)));
    const bays = civicChunks(edge, nativeWidth);
    const local: CivicFacadePlacement[] = [];
    for (let level = 0; level < stacks; level++) {
      const y = level * nativeHeight;
      for (const bay of bays) {
        local.push({
          ...civicPanel(moduleId, 'v1', edge, bay, y, nativeWidth),
          buildingId: building.id,
          civic,
        });
      }
    }
    // 预算：mesh 数（每栋 1 个 module#variant 组）+ 栋数上限。
    const nextMeshes = new Set([...meshKeys, `${moduleId}#v1`]);
    if (nextMeshes.size > CIVIC_KIT.maxMeshes) { stats.skippedBudget++; continue; }
    placements.push(...local);
    for (const key of nextMeshes) meshKeys.add(key);
    stats.processed++;
    stats.buildingIds.push(building.id);
    // P4 诊断：摆放边外法线 vs 最近道路方向夹角。
    const mx = (edge.a[0] + edge.b[0]) / 2;
    const mz = (edge.a[1] + edge.b[1]) / 2;
    const road = nearestRoad(roads, mx, mz);
    const edgeNormal: [number, number] = [edge.nx, edge.nz];
    const roadDir: [number, number] = road.dir ?? [0, 0];
    const dot = Math.max(-1, Math.min(1, edgeNormal[0] * roadDir[0] + edgeNormal[1] * roadDir[1]));
    stats.facing.push({
      buildingId: building.id,
      civic,
      edgeNormal,
      roadDir,
      angleDeg: Math.acos(dot) / DEG,
      roadDistance: road.distance,
    });
  }
  stats.placements = placements.length;
  stats.meshes = meshKeys.size;
  stats.triangles = trianglesOf(placements, registry);
  return { placements, stats };
}

/** W-026：civic 立面块摆放表（法院→crt_facade_block，警察局→pol_facade_block）。 */
export function civicFacadePlacements(data: CityData, registry: KitRegistry): CivicFacadePlacement[] {
  return civicLayout(data, registry).placements;
}

export function civicFacadeStats(data: CityData, registry: KitRegistry): CivicFacadeStats {
  return civicLayout(data, registry).stats;
}

export function civicFacadeLayout(data: CityData, registry: KitRegistry): CivicFacadeLayout {
  return civicLayout(data, registry);
}

export function streetKitCoreGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry {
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
    geometry.scale(STREET_KIT.coreScale, 1, STREET_KIT.coreScale);
    geometry.translate(center.x, 0, center.z);
    parts.push(geometry);
  }
  if (!parts.length) return new THREE.BufferGeometry();
  const merged = parts.length === 1 ? parts[0]! : mergeGeometries(parts, false)!;
  if (parts.length > 1) for (const part of parts) part.dispose();
  merged.computeBoundingSphere();
  return merged;
}

export function streetKitCollisionGeometry(data: CityData, buildingIds: readonly string[]): THREE.BufferGeometry {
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