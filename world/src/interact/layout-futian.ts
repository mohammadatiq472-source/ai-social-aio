/**
 * 福田互动点铺满（T-075）：把出生点 1km 内的步行道路切成 50m 一段，
 * 给「一段里没有任何互动点」的位置补一个点位，并按位置选类型。
 *
 * 这个文件是**纯函数 + 纯数据**：不 import three / rapier / DOM / fetch，
 * 只吃「福田 city data + 现有互动点坐标」，吐一张确定性摆放表。
 * 接线（把 fills 变成 InteractRegistry 里的点、把 seat 变成长椅）由 main.ts / Lead 做。
 *
 * ═══════════════════ 三条口径 ═══════════════════
 *
 * **1. 「段」= 步行道的等分块。**
 *    只取 `road.walkway === true`（人行道/步行街），不含车行道——把售货机放到车道中间是错的。
 *    每条折线先求与 1km 圆的交区间，再把圆内子段按 `segmentLength`（默认 50m）
 *    **整数等分**：60m 是 2×30m，100.0001m 不会因浮点误差变 3 块。
 *    短于 `minSegmentLength`（默认 12m）的圆内子段直接丢弃，路口碎块不污染分母。
 *
 * **2. 「有互动点」= 点到**段**（不是段中点）的水平距离 ≤ `coverRadius`（默认 15m）。**
 *    点对线段的最近距离而不是对中点：否则贴在段边界上的点会被误判为空。
 *    15m < 半段长 25m ⇒ 一个点只覆盖自己所在段（路口附近不同路的块除外，那是真覆盖）。
 *    y 一律忽略：互动点 y 与玩家脚底本来就不一致（同 T-070 口径）。
 *
 * **3. 补点位置 = 段中点沿法线偏 `lateralOffset`（默认 1.2m）。**
 *    补给的是「沿街的设施」，不该站在路正中；偏移被夹到 `road.width/2 - 0.4`
 *    （窄巷不会偏出路面）。若偏出去落进楼轮廓，退回中点。y 取 `pavingHeight`。
 *
 * 类型规则（都可配置，见 `FutianGapOptions`）：
 * - 商业街（`kind: 'mall'` 楼外轮廓 ≤ `commercial.radius` 内）→ 售货机；
 * - 公园/绿地（`greens` 多边形 ≤ `green.radius` 内）→ 座位；
 * - 地标旁（`navLandmarks` 里 height ≥ `landmark.minHeight` 的点 ≤ `landmark.radius` 内）→ 介绍牌；
 * - 都没有 → `fillTypes.fallback`（默认座位：步行道最通用的设施）。
 *
 * 多类同时命中时按 `distance / radius` **归一化距离**比较（半径不同才公平），
 * 同分按 `contextOrder`（默认商业 → 绿地 → 地标 → 兜底）。
 *
 * 两个上限防止「一栋商场门口 30 台售货机」：`commercial.maxPerHost`（默认 4，按最近的商场楼）
 * 与 `landmark.maxPerLandmark`（默认 3，按最近的地标）。用尽后该类型不再可选，
 * 段退到次优类型或兜底——**覆盖不受影响**，只影响补什么。
 *
 * 确定性：段按 (roadId, 块 id) 排序；补点最后按 (x, z, id) 排序。
 * 同输入两次调用逐字节一致；`existing` 的顺序不影响结果（覆盖只看位置，id 只决定 `coveredBy`）。
 */

export type FillKind = 'vending' | 'seat' | 'plaque';
export type FillContext = 'commercial' | 'green' | 'landmark' | 'fallback';

/** 现有互动点（座位/售货机/介绍牌/拍照点/收集卡/角色…）。`pos` 支持 [x,y,z] 或 [x,z]。 */
export interface LayoutPointLike {
  id?: string;
  kind?: string;
  pos: readonly number[];
}

/** 道路（`CityRoad` 的结构子集；`points` 是 [x,z]）。 */
export interface GapRoadLike {
  id: string;
  width: number;
  walkway: boolean;
  points: readonly (readonly number[])[];
}

/** 建筑（只读 `kind` 与轮廓；轮廓是 [x,z] 环）。 */
export interface GapBuildingLike {
  id?: string;
  name?: string;
  kind?: string;
  rings: readonly (readonly (readonly number[])[])[];
}

/** 绿地多边形（`CityGreen` 结构子集）。 */
export interface GapGreenLike {
  id?: string;
  name?: string;
  kind?: string;
  rings: readonly (readonly (readonly number[])[])[];
}

/** 导航地标（`CityNavLandmark` 结构子集；`x`/`z` 是楼体轮廓质心）。 */
export interface GapLandmarkLike {
  id?: string;
  name?: string;
  height: number;
  x: number;
  z: number;
}

/**
 * 输入：福田 city data 的结构子集。
 * `spawn` 支持 [x,y,z] 与 [x,z]；`pavingHeight` 缺省用 0.12（福田铺装面）。
 */
export interface GapCityData {
  spawn: readonly number[];
  roads: readonly GapRoadLike[];
  buildings?: readonly GapBuildingLike[];
  greens?: readonly GapGreenLike[];
  navLandmarks?: readonly GapLandmarkLike[];
  pavingHeight?: number;
}

export interface CommercialRule {
  /** 商场外轮廓到这个距离内才算「商业街」（米）。 */
  radius?: number;
  /** 哪些建筑用途算商业街。 */
  kinds?: readonly string[];
  /** 同一栋商场最多补几台售货机。 */
  maxPerHost?: number;
}

export interface GreenRule {
  radius?: number;
  kinds?: readonly string[];
}

export interface LandmarkRule {
  radius?: number;
  /** 低于这个高度的楼不算地标（默认 120m，挡住普通住宅/学校）。 */
  minHeight?: number;
  /** 每个地标最多几块介绍牌。 */
  maxPerLandmark?: number;
}

export interface FutianGapOptions {
  /** 统计半径（米），默认 1000；圆心缺省 = `data.spawn`。 */
  radius?: number;
  /** 切段长度（米），默认 50。 */
  segmentLength?: number;
  /** 短于此长度的圆内子段直接丢弃（米），默认 12。 */
  minSegmentLength?: number;
  /** 点到段的水平距离 ≤ 它就算「这段有互动点」（米），默认 15。 */
  coverRadius?: number;
  /** 补点的地面高度（米）；缺省读 `data.pavingHeight`，再缺省 0.12。 */
  pavingHeight?: number;
  /** 补点沿法线偏离中心线的距离（米），默认 1.2。 */
  lateralOffset?: number;
  commercial?: CommercialRule;
  green?: GreenRule;
  landmark?: LandmarkRule;
  /** 各上下文补什么类型；可单独覆盖。 */
  fillTypes?: Partial<Record<FillContext, FillKind>>;
  /** 归一化距离同分时的裁决顺序。 */
  contextOrder?: readonly FillContext[];
}

export interface GapSegment {
  /** 确定性 id：`<roadId>#<线段序号>#<块序号>`。 */
  id: string;
  roadId: string;
  /** 段两端（世界 [x,z]，米）。 */
  a: [number, number];
  b: [number, number];
  /** 段长（米，保留 2 位）。 */
  length: number;
  mid: [number, number];
  /** 段被哪个现有/补点覆盖（null = 没覆盖）。 */
  coveredBy: string | null;
}

export interface FillPoint {
  /** 确定性 id：`fill/<kind>/<roadId>/<线段序号>/<块序号>`。 */
  id: string;
  kind: FillKind;
  context: FillContext;
  /** 对应段 id。 */
  segment: string;
  pos: [number, number, number];
  /** 朝向：`sin yaw = dir.x`、`cos yaw = dir.z`（沿段行进方向；牌子想正对路面由接线方再转 90°）。 */
  yaw: number;
  /** 一行提示（与 T-071..T-073 的常量一致；接线时建议直接用各模块的常量）。 */
  prompt: string;
  /** 建议优先级（同上：座位 20，其它 10）。 */
  priority: number;
  /** 人读依据：哪个商场/绿地/地标、多远。 */
  reason: string;
}

/** 解析后的实际阈值（写进结果，验收脚本不用猜默认值）。 */
export interface ResolvedGapOptions {
  radius: number;
  segmentLength: number;
  minSegmentLength: number;
  coverRadius: number;
  pavingHeight: number;
  lateralOffset: number;
  commercial: Required<CommercialRule>;
  green: Required<GreenRule>;
  landmark: Required<LandmarkRule>;
  fillTypes: Record<FillContext, FillKind>;
  contextOrder: readonly FillContext[];
}

export interface FutianGapLayout {
  center: [number, number];
  radius: number;
  /** 圆内所有步行道段（按 roadId/块序）。 */
  segments: GapSegment[];
  /** 补点表（按坐标排序）。 */
  fills: FillPoint[];
  /** 只靠现有互动点时的空段 id（按段顺序）。 */
  gapsBefore: string[];
  /** 补完后仍为空的段 id（正常应为空；留字段便于验收抓「补了也没覆盖」）。 */
  gapsAfter: string[];
  coveredBefore: number;
  coveredAfter: number;
  segmentCount: number;
  /** 无互动段占比 = 空段数 / 段数（分母为 0 时返回 0）。 */
  ratioBefore: number;
  ratioAfter: number;
  options: ResolvedGapOptions;
}

export const FUTIAN_GAP_DEFAULTS: ResolvedGapOptions = {
  radius: 1000,
  segmentLength: 50,
  minSegmentLength: 12,
  coverRadius: 15,
  pavingHeight: 0.12,
  lateralOffset: 1.2,
  commercial: { radius: 60, kinds: ['mall'], maxPerHost: 4 },
  green: { radius: 40, kinds: ['grass', 'forest', 'flowerbed'] },
  landmark: { radius: 45, minHeight: 120, maxPerLandmark: 3 },
  fillTypes: { commercial: 'vending', green: 'seat', landmark: 'plaque', fallback: 'seat' },
  contextOrder: ['commercial', 'green', 'landmark', 'fallback'],
};

const PROMPTS: Record<FillKind, { prompt: string; priority: number }> = {
  vending: { prompt: '买水', priority: 10 },
  seat: { prompt: '坐下', priority: 20 },
  plaque: { prompt: '看介绍', priority: 10 },
};

const CONTEXT_LABEL: Record<FillContext, string> = {
  commercial: '商业街',
  green: '绿地',
  landmark: '地标旁',
  fallback: '步行道',
};

const KIND_LABEL: Record<FillKind, string> = {
  vending: '售货机',
  seat: '座位',
  plaque: '介绍牌',
};

function resolveOptions(data: GapCityData, options: FutianGapOptions): ResolvedGapOptions {
  const fillTypes: Record<FillContext, FillKind> = {
    ...FUTIAN_GAP_DEFAULTS.fillTypes,
    ...(options.fillTypes ?? {}),
  };
  const requestedOrder = (options.contextOrder ?? FUTIAN_GAP_DEFAULTS.contextOrder)
    .filter(context => fillTypes[context] !== undefined);
  return {
    radius: options.radius ?? FUTIAN_GAP_DEFAULTS.radius,
    segmentLength: options.segmentLength ?? FUTIAN_GAP_DEFAULTS.segmentLength,
    minSegmentLength: options.minSegmentLength ?? FUTIAN_GAP_DEFAULTS.minSegmentLength,
    coverRadius: options.coverRadius ?? FUTIAN_GAP_DEFAULTS.coverRadius,
    // 0 是合法的铺装高度（水面/桥面场景），不能用 `??` 把 0 当缺省吞掉。
    pavingHeight: options.pavingHeight ?? data.pavingHeight ?? FUTIAN_GAP_DEFAULTS.pavingHeight,
    lateralOffset: options.lateralOffset ?? FUTIAN_GAP_DEFAULTS.lateralOffset,
    commercial: { ...FUTIAN_GAP_DEFAULTS.commercial, ...(options.commercial ?? {}) },
    green: { ...FUTIAN_GAP_DEFAULTS.green, ...(options.green ?? {}) },
    landmark: { ...FUTIAN_GAP_DEFAULTS.landmark, ...(options.landmark ?? {}) },
    fillTypes,
    contextOrder: requestedOrder.length > 0 ? requestedOrder : FUTIAN_GAP_DEFAULTS.contextOrder,
  };
}

/** 互动点 pos 是 [x,y,z]；数据里的 Point2 是 [x,z]。两者都要能吃。 */
function horizontalPair(pos: readonly number[]): [number, number] {
  return pos.length >= 3 ? [pos[0]!, pos[2]!] : [pos[0]!, pos[1]!];
}

/** 点到线段的水平距离。 */
export function distanceToSegment(
  px: number, pz: number,
  a: readonly number[], b: readonly number[],
): number {
  const dx = b[0]! - a[0]!;
  const dz = b[1]! - a[1]!;
  const lengthSquared = dx * dx + dz * dz;
  const t = lengthSquared > 0
    ? Math.max(0, Math.min(1, ((px - a[0]!) * dx + (pz - a[1]!) * dz) / lengthSquared))
    : 0;
  return Math.hypot(px - (a[0]! + t * dx), pz - (a[1]! + t * dz));
}

/** 射线法：点是否在环内（洞不参与「是否在里面」，距离另算）。 */
function insideRing(px: number, pz: number, ring: readonly (readonly number[])[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]!;
    const b = ring[i]!;
    if ((a[1]! > pz) !== (b[1]! > pz) &&
      px < ((b[0]! - a[0]!) * (pz - a[1]!)) / (b[1]! - a[1]!) + a[0]!) {
      inside = !inside;
    }
  }
  return inside;
}

/** 点到多边形的水平距离（在内为 0；否则到最近环边，含闭合边）。 */
function distanceToPolygon(
  px: number, pz: number,
  rings: readonly (readonly (readonly number[])[])[],
): number {
  const outer = rings[0];
  if (!outer || outer.length < 3) return Infinity;
  if (insideRing(px, pz, outer)) return 0;
  let best = Infinity;
  for (const ring of rings) {
    for (let i = 1; i < ring.length; i++) {
      best = Math.min(best, distanceToSegment(px, pz, ring[i - 1]!, ring[i]!));
    }
    best = Math.min(best, distanceToSegment(px, pz, ring[ring.length - 1]!, ring[0]!));
  }
  return best;
}

interface Bounds {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

function ringBounds(rings: readonly (readonly (readonly number[])[])[]): Bounds {
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (const ring of rings) {
    for (const point of ring) {
      if (point[0]! < minX) minX = point[0]!;
      if (point[0]! > maxX) maxX = point[0]!;
      if (point[1]! < minZ) minZ = point[1]!;
      if (point[1]! > maxZ) maxZ = point[1]!;
    }
  }
  return { minX, minZ, maxX, maxZ };
}

function distanceToBounds(px: number, pz: number, box: Bounds): number {
  const dx = Math.max(box.minX - px, 0, px - box.maxX);
  const dz = Math.max(box.minZ - pz, 0, pz - box.maxZ);
  return Math.hypot(dx, dz);
}

interface AreaHost {
  key: string;
  label: string;
  rings: readonly (readonly (readonly number[])[])[];
  bounds: Bounds;
}

function buildAreaHosts(
  entries: readonly { id?: string; name?: string; kind?: string; rings: readonly (readonly (readonly number[])[])[] }[] | undefined,
  kinds: readonly string[],
): AreaHost[] {
  const hosts: AreaHost[] = [];
  for (const entry of entries ?? []) {
    // 没有 kind 的数据（旧福田 JSON 里大量楼没有 kind）不猜用途：宁可少补一种类型。
    if (entry.kind === undefined || !kinds.includes(entry.kind)) continue;
    if (entry.rings.length === 0) continue;
    const key = entry.id ?? `${entry.kind}:${entry.rings[0]?.[0]?.join(',') ?? ''}`;
    hosts.push({
      key,
      label: entry.name ?? entry.id ?? key,
      rings: entry.rings,
      bounds: ringBounds(entry.rings),
    });
  }
  return hosts;
}

interface LandmarkHost {
  key: string;
  label: string;
  x: number;
  z: number;
}

/** 圆与线段的交参数区间 t ∈ [0,1]；不相交（或只擦到一点）返回 null。 */
function circleSegmentRange(
  a: readonly number[], b: readonly number[],
  cx: number, cz: number, radius: number,
): [number, number] | null {
  const ax = a[0]! - cx, az = a[1]! - cz;
  const dx = b[0]! - a[0]!, dz = b[1]! - a[1]!;
  const qa = dx * dx + dz * dz;
  if (qa <= 1e-12) {
    // 零长线段：在圆内就算整段在内，圆外直接不要。
    return ax * ax + az * az <= radius * radius ? [0, 1] : null;
  }
  const qb = 2 * (ax * dx + az * dz);
  const qc = ax * ax + az * az - radius * radius;
  const discriminant = qb * qb - 4 * qa * qc;
  if (discriminant <= 0) return null;
  const sqrt = Math.sqrt(discriminant);
  const t0 = Math.max(0, (-qb - sqrt) / (2 * qa));
  const t1 = Math.min(1, (-qb + sqrt) / (2 * qa));
  return t1 > t0 ? [t0, t1] : null;
}

interface RawSegment {
  id: string;
  roadId: string;
  a: [number, number];
  b: [number, number];
  length: number;
  mid: [number, number];
  /** 段方向单位向量（a → b）。 */
  dir: [number, number];
  width: number;
}

function buildSegments(
  data: GapCityData,
  opts: ResolvedGapOptions,
  center: [number, number],
): RawSegment[] {
  const segments: RawSegment[] = [];
  const roads = [...data.roads].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  for (const road of roads) {
    if (!road.walkway) continue;
    const points = road.points;
    for (let index = 1; index < points.length; index++) {
      const rawA = points[index - 1]!;
      const rawB = points[index]!;
      const range = circleSegmentRange(rawA, rawB, center[0], center[1], opts.radius);
      if (!range) continue;
      const [t0, t1] = range;
      const ax = rawA[0]! + (rawB[0]! - rawA[0]!) * t0;
      const az = rawA[1]! + (rawB[1]! - rawA[1]!) * t0;
      const bx = rawA[0]! + (rawB[0]! - rawA[0]!) * t1;
      const bz = rawA[1]! + (rawB[1]! - rawA[1]!) * t1;
      const span = Math.hypot(bx - ax, bz - az);
      if (span < opts.minSegmentLength) continue;
      // 整数等分；减 1e-6 防止 100.0001m 因浮点误差被切成 3 块。
      const count = Math.max(1, Math.ceil((span - 1e-6) / opts.segmentLength));
      for (let chunk = 0; chunk < count; chunk++) {
        const u0 = chunk / count;
        const u1 = (chunk + 1) / count;
        const sax = ax + (bx - ax) * u0;
        const saz = az + (bz - az) * u0;
        const sbx = ax + (bx - ax) * u1;
        const sbz = az + (bz - az) * u1;
        const length = Math.hypot(sbx - sax, sbz - saz);
        if (length <= 0) continue;
        segments.push({
          id: `${road.id}#${index}#${chunk}`,
          roadId: road.id,
          a: [sax, saz],
          b: [sbx, sbz],
          length,
          mid: [(sax + sbx) / 2, (saz + sbz) / 2],
          dir: [(sbx - sax) / length, (sbz - saz) / length],
          width: road.width,
        });
      }
    }
  }
  segments.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  return segments;
}

interface ContextCandidate {
  context: FillContext;
  hostKey: string;
  label: string;
  distance: number;
  score: number;
}

function nearestArea(
  px: number, pz: number,
  hosts: readonly AreaHost[],
  radius: number,
): { host: AreaHost; distance: number } | null {
  let best: { host: AreaHost; distance: number } | null = null;
  for (const host of hosts) {
    // 先按包围盒粗筛：能挡掉绝大多数精确多边形距离计算。
    if (distanceToBounds(px, pz, host.bounds) > radius) continue;
    const distance = distanceToPolygon(px, pz, host.rings);
    if (distance > radius) continue;
    if (!best || distance < best.distance ||
      (distance === best.distance && host.key < best.host.key)) {
      best = { host, distance };
    }
  }
  return best;
}

function contextCandidates(
  px: number, pz: number,
  areas: { commercial: readonly AreaHost[]; green: readonly AreaHost[] },
  landmarks: readonly LandmarkHost[],
  opts: ResolvedGapOptions,
): ContextCandidate[] {
  const candidates: ContextCandidate[] = [];
  const commercial = nearestArea(px, pz, areas.commercial, opts.commercial.radius);
  if (commercial) {
    candidates.push({
      context: 'commercial',
      hostKey: commercial.host.key,
      label: commercial.host.label,
      distance: commercial.distance,
      score: commercial.distance / opts.commercial.radius,
    });
  }
  const green = nearestArea(px, pz, areas.green, opts.green.radius);
  if (green) {
    candidates.push({
      context: 'green',
      hostKey: green.host.key,
      label: green.host.label,
      distance: green.distance,
      score: green.distance / opts.green.radius,
    });
  }
  let nearestLandmark: { host: LandmarkHost; distance: number } | null = null;
  for (const host of landmarks) {
    const distance = Math.hypot(host.x - px, host.z - pz);
    if (distance > opts.landmark.radius) continue;
    if (!nearestLandmark || distance < nearestLandmark.distance ||
      (distance === nearestLandmark.distance && host.key < nearestLandmark.host.key)) {
      nearestLandmark = { host, distance };
    }
  }
  if (nearestLandmark) {
    candidates.push({
      context: 'landmark',
      hostKey: nearestLandmark.host.key,
      label: nearestLandmark.host.label,
      distance: nearestLandmark.distance,
      score: nearestLandmark.distance / opts.landmark.radius,
    });
  }
  return candidates;
}

function formatMeters(value: number): string {
  return `${Math.round(value * 10) / 10}m`;
}

/** 偏出中心线后的点是否落进某栋楼的轮廓（只查包围盒命中的那几栋）。 */
function insideAnyBuilding(px: number, pz: number, data: GapCityData): boolean {
  for (const building of data.buildings ?? []) {
    const outer = building.rings[0];
    if (!outer || outer.length < 3) continue;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const point of outer) {
      if (point[0]! < minX) minX = point[0]!;
      if (point[0]! > maxX) maxX = point[0]!;
      if (point[1]! < minZ) minZ = point[1]!;
      if (point[1]! > maxZ) maxZ = point[1]!;
    }
    if (px < minX || px > maxX || pz < minZ || pz > maxZ) continue;
    if (insideRing(px, pz, outer)) return true;
  }
  return false;
}

/**
 * 主入口：返回补点摆放表 + 覆盖统计。
 *
 * 纯函数；不改入参。`existing` 可以是座位/售货机/介绍牌/拍照点/收集卡/角色等任意互动点。
 */
export function futianInteractGaps(
  data: GapCityData,
  existing: readonly LayoutPointLike[],
  options: FutianGapOptions = {},
): FutianGapLayout {
  const opts = resolveOptions(data, options);
  const center = horizontalPair(data.spawn);
  const segments = buildSegments(data, opts, center);

  const commercialHosts = buildAreaHosts(
    (data.buildings ?? []).map(building => ({
      id: building.id,
      name: building.name,
      kind: building.kind,
      rings: building.rings,
    })),
    opts.commercial.kinds,
  );
  const greenHosts = buildAreaHosts(
    (data.greens ?? []).map(green => ({
      id: green.id,
      name: green.name,
      kind: green.kind,
      rings: green.rings,
    })),
    opts.green.kinds,
  );
  const landmarkHosts: LandmarkHost[] = [];
  for (const landmark of data.navLandmarks ?? []) {
    if (landmark.height < opts.landmark.minHeight) continue;
    landmarkHosts.push({
      key: landmark.id ?? `${landmark.name ?? 'landmark'}:${landmark.x},${landmark.z}`,
      label: landmark.name ?? landmark.id ?? '地标',
      x: landmark.x,
      z: landmark.z,
    });
  }

  // 现有互动点：丢掉非有限值的脏点（一条坏数据不该毁掉整张表），按 id 排序保证 coveredBy 稳定。
  const existingPoints: { id: string; x: number; z: number }[] = [];
  for (let index = 0; index < existing.length; index++) {
    const point = existing[index]!;
    const [x, z] = horizontalPair(point.pos);
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    existingPoints.push({ id: point.id ?? `existing#${index}`, x, z });
  }
  existingPoints.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

  const coverageBy = (segment: RawSegment): string | null => {
    for (const point of existingPoints) {
      if (distanceToSegment(point.x, point.z, segment.a, segment.b) <= opts.coverRadius) return point.id;
    }
    return null;
  };

  const gapsBefore: string[] = [];
  const gaps: RawSegment[] = [];
  const coveredByExisting = new Map<string, string>();
  for (const segment of segments) {
    const by = coverageBy(segment);
    if (by === null) {
      gapsBefore.push(segment.id);
      gaps.push(segment);
    } else {
      coveredByExisting.set(segment.id, by);
    }
  }

  const commercialUsed = new Map<string, number>();
  const landmarkUsed = new Map<string, number>();
  /** 段 id → 覆盖它的补点 id（补点自己的段先写自己，邻段在最后统一回算）。 */
  const filledBy = new Map<string, string>();
  const fills: FillPoint[] = [];
  const orderIndex = (context: FillContext): number => {
    const at = opts.contextOrder.indexOf(context);
    return at < 0 ? opts.contextOrder.length : at;
  };

  for (const segment of gaps) {
    const candidates = contextCandidates(
      segment.mid[0], segment.mid[1],
      { commercial: commercialHosts, green: greenHosts },
      landmarkHosts, opts,
    );
    // 排序：归一化距离升序，同分按 contextOrder。sort 是稳定的（ES2019 起），
    // 相同 score/order 时保留 candidates 的固定生成顺序。
    const ranked = [...candidates].sort((left, right) =>
      left.score - right.score || orderIndex(left.context) - orderIndex(right.context));
    let chosen: { context: FillContext; label: string; distance: number } | null = null;
    for (const candidate of ranked) {
      if (candidate.context === 'commercial') {
        if ((commercialUsed.get(candidate.hostKey) ?? 0) >= opts.commercial.maxPerHost) continue;
      } else if (candidate.context === 'landmark') {
        if ((landmarkUsed.get(candidate.hostKey) ?? 0) >= opts.landmark.maxPerLandmark) continue;
      }
      chosen = { context: candidate.context, label: candidate.label, distance: candidate.distance };
      if (candidate.context === 'commercial') {
        commercialUsed.set(candidate.hostKey, (commercialUsed.get(candidate.hostKey) ?? 0) + 1);
      } else if (candidate.context === 'landmark') {
        landmarkUsed.set(candidate.hostKey, (landmarkUsed.get(candidate.hostKey) ?? 0) + 1);
      }
      break;
    }
    if (!chosen) chosen = { context: 'fallback', label: '', distance: 0 };
    const kind = opts.fillTypes[chosen.context];

    // 沿法线偏移；夹到路面内，且不许落进楼轮廓（落进去就退回中点）。
    const normalX = segment.dir[1];
    const normalZ = -segment.dir[0];
    const offset = Math.min(opts.lateralOffset, Math.max(0, segment.width / 2 - 0.4));
    let px = segment.mid[0] + normalX * offset;
    let pz = segment.mid[1] + normalZ * offset;
    if (offset > 0 && insideAnyBuilding(px, pz, data)) {
      px = segment.mid[0];
      pz = segment.mid[1];
    }
    const where = chosen.context === 'fallback'
      ? '步行道无邻近商业/绿地/地标'
      : `${CONTEXT_LABEL[chosen.context]}（${chosen.label} 外沿 ${formatMeters(chosen.distance)}）`;
    fills.push({
      id: `fill/${kind}/${segment.id.replaceAll('#', '/')}`,
      kind,
      context: chosen.context,
      segment: segment.id,
      pos: [px, opts.pavingHeight, pz],
      yaw: Math.atan2(segment.dir[0], segment.dir[1]),
      prompt: PROMPTS[kind].prompt,
      priority: PROMPTS[kind].priority,
      reason: `${where} → 补${KIND_LABEL[kind]}`,
    });
    filledBy.set(segment.id, fills[fills.length - 1]!.id);
  }

  // 补点也可能顺手覆盖邻段（路口附近不同路的 50m 块靠得近）。用**先到者**，保证确定性。
  for (const fill of fills) {
    for (const segment of segments) {
      if (coveredByExisting.has(segment.id) || filledBy.has(segment.id)) continue;
      if (distanceToSegment(fill.pos[0], fill.pos[2], segment.a, segment.b) <= opts.coverRadius) {
        filledBy.set(segment.id, fill.id);
      }
    }
  }

  const gapsAfter: string[] = [];
  const segmentsOut: GapSegment[] = [];
  let coveredAfter = 0;
  for (const segment of segments) {
    const coveredBy = coveredByExisting.get(segment.id) ?? filledBy.get(segment.id) ?? null;
    if (coveredBy === null) gapsAfter.push(segment.id);
    else coveredAfter += 1;
    segmentsOut.push({
      id: segment.id,
      roadId: segment.roadId,
      a: segment.a,
      b: segment.b,
      length: Math.round(segment.length * 100) / 100,
      mid: segment.mid,
      coveredBy,
    });
  }
  const coveredBefore = segments.length - gapsBefore.length;
  const segmentCount = segments.length;
  fills.sort((left, right) =>
    left.pos[0] - right.pos[0] ||
    left.pos[2] - right.pos[2] ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));

  return {
    center,
    radius: opts.radius,
    segments: segmentsOut,
    fills,
    gapsBefore,
    gapsAfter,
    coveredBefore,
    coveredAfter,
    segmentCount,
    ratioBefore: segmentCount > 0 ? gapsBefore.length / segmentCount : 0,
    ratioAfter: segmentCount > 0 ? gapsAfter.length / segmentCount : 0,
    options: opts,
  };
}