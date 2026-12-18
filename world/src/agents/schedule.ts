/**
 * 三个角色的日程（T-067）：上班 / 午饭 / 下班 / 夜里。
 *
 * 定位与 T-046 相同：这里只算**时间 → 目标点 → 路线**，不碰 three / 物理 / DOM。
 * main 每帧把阶段和阶段内已过毫秒喂进来，按返回的 pos/yaw/visible 摆角色即可；
 * 或者直接用 `ScheduleRunner`（下面）：它吃 `clock.worldTime`（世界秒），
 * 自己管阶段切换/台词去重/调试快照，main 侧只剩「摆人 + world.say」两件事。
 *
 * 四个阶段按游戏内时间（世界秒）循环：1 现实秒 = 1 游戏分钟，08:00 开局，
 * 06–11 上午、11–15 中午、15–19 傍晚、其余夜里。验收可以用 `__scheduleDebug.setPhase` 强制阶段。
 *
 * 目标点全部从福田真实数据算：
 * - 最近的 ≥65m 塔楼，取离车行道最近的墙边中点外 1.2m 当大堂门；
 * - 最近的 3 张长椅座位当午饭点，最靠出生点的那张是阿岩夜里的座位；
 * - 傍晚/上班起点用出生点 15–30m 内外、避楼/避车道/避三辆车的自由点；
 * - 走路路线用 `RoadGraph` 沿路网求，再逐点偏移到人行道一侧（宽度/2 + 1m），
 *   离三辆车 ≥6m、不进楼（T-046 的教训）。
 */
import { GREETERS, type SeatLike } from './greet';
import { RoadGraph, type RoutePoint } from '../city/ui/route';
import { GAME_DAY_REAL_SECONDS } from '../game/delivery';

export type SchedulePhase = 'morning' | 'noon' | 'evening' | 'night';

export interface ScheduleRoad {
  width: number;
  points: readonly (readonly [number, number])[];
  walkway?: boolean;
}

export interface ScheduleBuilding {
  id: string;
  name?: string;
  height: number;
  rings: readonly (readonly (readonly [number, number])[])[];
}

export interface ScheduleInput {
  spawn: readonly [number, number, number];
  buildings: readonly ScheduleBuilding[];
  roads: readonly ScheduleRoad[];
  seats: readonly SeatLike[];
  /** 三辆车的世界坐标；默认按 T-046 的出生点偏移算。 */
  vehicles?: readonly (readonly [number, number])[];
}

export interface TowerEntrance {
  buildingId: string;
  name: string;
  x: number;
  z: number;
  y: number;
  yaw: number;
}

export interface LunchSpot {
  seatId: string;
  pos: [number, number, number];
  rot: number;
}

export interface EveningSpot {
  pos: [number, number, number];
  yaw: number;
}

export interface ScheduleLayout {
  tower: TowerEntrance;
  morningStarts: EveningSpot[];
  lunch: LunchSpot[];
  evening: EveningSpot[];
  night: LunchSpot;
  /** 每个角色自己的早/晚路线（含首尾）。 */
  morningRoutes: RoutePoint[][];
  eveningRoutes: RoutePoint[][];
}

export interface ScheduleCharacterState {
  id: string;
  name: string;
  phase: SchedulePhase;
  pos: [number, number, number];
  yaw: number;
  visible: boolean;
  /** 当前阶段该说的一句（夜里另外两人没有）。 */
  line: string | null;
  seatId?: string;
  /** 早/晚路线进度 0–1；其它阶段为 1。 */
  progress: number;
}

/** 1 现实秒 = 1 游戏分钟；完整一天 24 分钟。 */
export const GAME_MINUTES_PER_SECOND = 1;
export const DAY_START_HOUR = 8;
/**
 * 「现实秒 → 游戏小时」的默认换算：1 现实秒 = 1 游戏分钟（24 分钟一天）。
 *
 * ⚠ 这只是本文件独立跑测试/独立挂载时的默认值。**正式接线要跟现有游戏时钟**：
 * `game/mainline.ts#hourOf` 用 `GAME_DAY_REAL_SECONDS = 960`（16 分钟一天、开局 08:00），
 * 对应 `MAINLINE_HOURS_PER_SECOND`。两套口径混用会让"日程说夜里、房租说下午"。
 */
export const DEFAULT_HOURS_PER_SECOND = 1 / 60;
/** 与 `game/mainline.ts#hourOf` 完全一致（16 现实分钟 = 1 游戏日，开局 08:00）。 */
export const MAINLINE_HOURS_PER_SECOND = 24 / GAME_DAY_REAL_SECONDS;
export const MORNING_WALK_MS = 30_000;
export const EVENING_WALK_MS = 24_000;
export const LINE_SWITCH_MS = 8_000;
/** 角色离玩家多远就不渲染（「离开视野」）。main 也可以自己再按视锥裁剪。 */
export const HIDE_DISTANCE = 90;
/** T-046：出生点三辆车的初始偏移；所有目标/路线要离它们 ≥6m。 */
export const VEHICLE_OFFSETS = [[2.6, 1.2], [7.5, 3.5], [-5.5, 4.5]] as const;
export const VEHICLE_CLEARANCE = 6;

export interface ScheduleLines {
  morning: readonly [string, string];
  noon: readonly [string, string];
  evening: readonly [string, string];
  night: readonly [string, string];
}

/** 每段 2 句，福田日常口吻。夜里只有坐着的人说。 */
export const SCHEDULE_LINES: readonly ScheduleLines[] = [
  {
    morning: ['早高峰，先去上班。', '大堂门口等我。'],
    noon: ['中午吃点什么？', '楼下那家猪脚饭还在排队。'],
    evening: ['终于下班了。', '回出生点那边坐会儿。'],
    night: ['夜里风凉，坐一会儿就回去。', '这边比白天安静多了。'],
  },
  {
    morning: ['地铁口人真多，走快点。', '今天开会，别迟到。'],
    noon: ['排队的人不少。', '随便吃点，下午还要忙。'],
    evening: ['今天加班到这会儿。', '地铁应该没那么挤了。'],
    night: ['我先回去了。', '明天还得早起。'],
  },
  {
    morning: ['先去买杯咖啡。', '楼下那家开门了。'],
    noon: ['太阳有点晒。', '找个树荫坐一下。'],
    evening: ['走走，消消食。', '前面那家糖水铺去不去？'],
    night: ['再走一圈就回家。', '夜里街上舒服。'],
  },
];

/** 游戏时刻（0–24，可跨 24 回绕）→ 时段。与 `game/mainline.ts#hourOf` 同一口径。 */
export function phaseAtHour(hour: number): SchedulePhase {
  if (!Number.isFinite(hour)) return 'morning';
  const h = ((hour % 24) + 24) % 24;
  if (h >= 6 && h < 11) return 'morning';
  if (h >= 11 && h < 15) return 'noon';
  if (h >= 15 && h < 19) return 'evening';
  return 'night';
}

/** 世界秒 → 时段（默认 1 现实秒 = 1 游戏分钟；开局 08:00）。 */
export function phaseAtWorldTime(worldSeconds: number, startHour = DAY_START_HOUR): SchedulePhase {
  if (!Number.isFinite(worldSeconds)) return 'morning';
  return phaseAtHour(startHour + worldSeconds * DEFAULT_HOURS_PER_SECOND);
}

type Pt = readonly [number, number];

function distanceToSegment(point: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const lengthSquared = dx * dx + dz * dz;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1,
    ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / lengthSquared));
  return Math.hypot(point[0] - (a[0] + t * dx), point[1] - (a[1] + t * dz));
}

function insideRing(point: Pt, ring: readonly Pt[]): boolean {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]!, b = ring[i]!;
    if ((a[1] > point[1]) !== (b[1] > point[1])
      && point[0] < (b[0] - a[0]) * (point[1] - a[1]) / (b[1] - a[1]) + a[0]) hit = !hit;
  }
  return hit;
}

function insideAny(point: Pt, buildings: readonly ScheduleBuilding[]): boolean {
  return buildings.some(building => building.rings.some(ring => ring.length >= 3 && insideRing(point, ring)));
}

function roadClearance(point: Pt, roads: readonly ScheduleRoad[]): number {
  let best = Infinity;
  for (const road of roads) {
    for (let i = 1; i < road.points.length; i++) {
      best = Math.min(best, distanceToSegment(point, road.points[i - 1]!, road.points[i]!) - road.width / 2);
    }
  }
  return best;
}

function carClearance(point: Pt, cars: readonly Pt[]): number {
  return cars.reduce((best, car) => Math.min(best, Math.hypot(point[0] - car[0], point[1] - car[1])), Infinity);
}

function inwardYaw(ox: number, oz: number): number {
  return Math.atan2(ox, oz);
}

/** 塔楼大堂门：≥65m 的楼，离车行道最近的墙边中点外 1.2m，取离出生点最近的一扇。 */
export function towerEntrance(
  spawn: readonly [number, number, number],
  buildings: readonly ScheduleBuilding[],
  roads: readonly ScheduleRoad[],
): TowerEntrance | null {
  let best: { entrance: TowerEntrance; distance: number } | null = null;
  for (const building of buildings) {
    if (building.height < 65) continue;
    const ring = building.rings[0];
    if (!ring || ring.length < 3) continue;
    const cx = ring.reduce((sum, point) => sum + point[0], 0) / ring.length;
    const cz = ring.reduce((sum, point) => sum + point[1], 0) / ring.length;
    let bestEdge: { x: number; z: number; yaw: number; road: number } | null = null;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
      const mid: Pt = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const road = roadClearance(mid, roads);
      if (!bestEdge || road < bestEdge.road) {
        let ox = mid[0] - cx, oz = mid[1] - cz;
        const length = Math.hypot(ox, oz) || 1;
        ox /= length; oz /= length;
        let x = mid[0] + ox * 1.2, z = mid[1] + oz * 1.2;
        if (insideAny([x, z], buildings)) {
          x = mid[0] - ox * 1.2;
          z = mid[1] - oz * 1.2;
        }
        if (insideAny([x, z], buildings)) continue;
        bestEdge = { x, z, yaw: inwardYaw(ox, oz), road };
      }
    }
    if (!bestEdge) continue;
    const distance = Math.hypot(bestEdge.x - spawn[0], bestEdge.z - spawn[2]);
    const entrance: TowerEntrance = {
      buildingId: building.id,
      name: building.name ?? building.id,
      x: bestEdge.x,
      z: bestEdge.z,
      y: spawn[1],
      yaw: bestEdge.yaw,
    };
    if (!best || distance < best.distance) best = { entrance, distance };
  }
  return best?.entrance ?? null;
}

/** 出生点 15–30m 内的自由点：不压楼、离车道 ≥1.5m、离三辆车 ≥6m、彼此 ≥4m。 */
export function eveningSpots(
  spawn: readonly [number, number, number],
  buildings: readonly ScheduleBuilding[],
  roads: readonly ScheduleRoad[],
  cars: readonly Pt[],
  count = 3,
): EveningSpot[] {
  const out: EveningSpot[] = [];
  // 从 16m 起：验收口径是 15–30m，贴到 15.0 时路线插值会落到 14.9x，边界不稳。
  for (let radius = 16; radius <= 29 && out.length < count; radius += 1) {
    for (let step = 0; step < 24 && out.length < count; step++) {
      const angle = step / 24 * Math.PI * 2;
      const point: Pt = [spawn[0] + Math.cos(angle) * radius, spawn[2] + Math.sin(angle) * radius];
      if (insideAny(point, buildings)) continue;
      if (roadClearance(point, roads) < 1.5) continue;
      if (carClearance(point, cars) < VEHICLE_CLEARANCE) continue;
      if (out.some(item => Math.hypot(item.pos[0] - point[0], item.pos[2] - point[1]) < 4)) continue;
      out.push({
        pos: [point[0], spawn[1], point[1]],
        yaw: Math.atan2(spawn[0] - point[0], spawn[2] - point[1]),
      });
    }
  }
  return out;
}

function roadSegments(roads: readonly ScheduleRoad[]): { a: Pt; b: Pt; width: number }[] {
  const out: { a: Pt; b: Pt; width: number }[] = [];
  for (const road of roads) {
    for (let i = 1; i < road.points.length; i++) {
      out.push({ a: road.points[i - 1]!, b: road.points[i]!, width: road.width });
    }
  }
  return out;
}

/**
 * 把路网中线逐点挪到人行道一侧：`width/2 + 1m`，选“不进楼、离三辆车更远”的一侧。
 * 首尾点保持原样（它们在门口/出生点，不在路中间）。
 */
export function sidewalkRoute(
  points: readonly RoutePoint[],
  roads: readonly ScheduleRoad[],
  buildings: readonly ScheduleBuilding[],
  cars: readonly Pt[],
): RoutePoint[] {
  if (points.length <= 2) return points.map(point => ({ ...point }));
  const segments = roadSegments(roads);
  return points.map((point, index) => {
    if (index === 0 || index === points.length - 1) return { ...point };
    let nearest = nearestRoadSegment(point, segments);
    if (!nearest) return { ...point };
    const dx = nearest.b[0] - nearest.a[0], dz = nearest.b[1] - nearest.a[1];
    const length = Math.hypot(dx, dz) || 1;
    const nx = -dz / length, nz = dx / length;
    const offset = nearest.width / 2 + 1.0;
    const candidates: Pt[] = [
      [point.x + nx * offset, point.z + nz * offset],
      [point.x - nx * offset, point.z - nz * offset],
    ];
    const scored = candidates.map(candidate => ({
      point: candidate,
      score: insideAny(candidate, buildings) ? -1 : carClearance(candidate, cars),
    })).sort((a, b) => b.score - a.score);
    const chosen = scored[0]!.point;
    return { x: chosen[0], z: chosen[1] };
  });
}

function nearestRoadSegment(point: RoutePoint, segments: readonly { a: Pt; b: Pt; width: number }[]):
  { a: Pt; b: Pt; width: number } | null {
  let best: { a: Pt; b: Pt; width: number } | null = null;
  let bestDistance = Infinity;
  for (const segment of segments) {
    const distance = distanceToSegment([point.x, point.z], segment.a, segment.b);
    if (distance < bestDistance) { bestDistance = distance; best = segment; }
  }
  return best;
}

function buildRoute(
  graph: RoadGraph,
  from: Pt,
  to: Pt,
  roads: readonly ScheduleRoad[],
  buildings: readonly ScheduleBuilding[],
  cars: readonly Pt[],
): RoutePoint[] {
  const route = graph.route(from[0], from[1], to[0], to[1]);
  if (!route) return [{ x: from[0], z: from[1] }, { x: to[0], z: to[1] }];
  return sidewalkRoute(route.points, roads, buildings, cars);
}

export function buildSchedule(input: ScheduleInput): ScheduleLayout {
  const cars = input.vehicles ?? VEHICLE_OFFSETS.map(offset =>
    [input.spawn[0] + offset[0], input.spawn[2] + offset[1]] as Pt);
  const tower = towerEntrance(input.spawn, input.buildings, input.roads);
  if (!tower) throw new Error('schedule: 没有 ≥65m 的塔楼，排不了上班点');

  const free = eveningSpots(input.spawn, input.buildings, input.roads, cars, 3);
  if (free.length < 3) throw new Error(`schedule: 出生点 15–30m 只找到 ${free.length} 个自由点`);

  const seats = input.seats
    .filter(seat => !insideAny([seat.pos[0], seat.pos[2]], input.buildings))
    .filter(seat => carClearance([seat.pos[0], seat.pos[2]], cars) >= VEHICLE_CLEARANCE)
    .slice()
    .sort((a, b) => Math.hypot(a.pos[0] - input.spawn[0], a.pos[2] - input.spawn[2])
      - Math.hypot(b.pos[0] - input.spawn[0], b.pos[2] - input.spawn[2]));
  const lunch: LunchSpot[] = [];
  for (const seat of seats) {
    if (lunch.some(item => Math.hypot(item.pos[0] - seat.pos[0], item.pos[2] - seat.pos[2]) < 1.2)) continue;
    lunch.push({ seatId: seat.id, pos: [...seat.pos], rot: seat.rot });
    if (lunch.length === 3) break;
  }
  if (lunch.length < 3) {
    const base = seats[0];
    if (!base) throw new Error('schedule: 没有可用长椅座位');
    const tangentX = Math.cos(base.rot), tangentZ = -Math.sin(base.rot);
    for (const offset of [-1.4, 1.4, -2.8]) {
      if (lunch.length === 3) break;
      const point: Pt = [base.pos[0] + tangentX * offset, base.pos[2] + tangentZ * offset];
      if (insideAny(point, input.buildings) || carClearance(point, cars) < VEHICLE_CLEARANCE) continue;
      lunch.push({ seatId: `${base.id}-stand-${lunch.length}`, pos: [point[0], input.spawn[1], point[1]], rot: base.rot });
    }
  }
  if (lunch.length < 3) throw new Error(`schedule: 只找到 ${lunch.length} 个午饭点`);

  const compact = input.roads.map(road => [road.width, ...road.points.flat()]);
  const graph = new RoadGraph(compact);
  const tangentX = Math.cos(tower.yaw), tangentZ = -Math.sin(tower.yaw);
  const towerTargets: Pt[] = [-1.6, 0, 1.6].map(offset =>
    [tower.x + tangentX * offset, tower.z + tangentZ * offset] as Pt);
  const morningRoutes = free.map((spot, index) =>
    buildRoute(graph, [spot.pos[0], spot.pos[2]], towerTargets[index]!, input.roads, input.buildings, cars));
  const eveningRoutes = towerTargets.map((target, index) =>
    buildRoute(graph, target, [free[index]!.pos[0], free[index]!.pos[2]], input.roads, input.buildings, cars));

  return {
    tower,
    morningStarts: free,
    lunch,
    evening: free,
    night: lunch[0]!,
    morningRoutes,
    eveningRoutes,
  };
}

/** 在折线上按 0–1 取点与朝向。 */
export function sampleRoute(points: readonly RoutePoint[], t: number): { x: number; z: number; yaw: number } {
  if (points.length === 0) return { x: 0, z: 0, yaw: 0 };
  if (points.length === 1) return { x: points[0]!.x, z: points[0]!.z, yaw: 0 };
  const lengths: number[] = [];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const length = Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.z - points[i - 1]!.z);
    lengths.push(length);
    total += length;
  }
  if (!(total > 0)) return { x: points[0]!.x, z: points[0]!.z, yaw: 0 };
  let target = Math.min(1, Math.max(0, t)) * total;
  for (let i = 0; i < lengths.length; i++) {
    const length = lengths[i]!;
    if (target <= length || i === lengths.length - 1) {
      const ratio = length > 0 ? Math.min(1, target / length) : 0;
      const a = points[i]!, b = points[i + 1]!;
      return {
        x: a.x + (b.x - a.x) * ratio,
        z: a.z + (b.z - a.z) * ratio,
        yaw: Math.atan2(b.x - a.x, b.z - a.z),
      };
    }
    target -= length;
  }
  const last = points[points.length - 1]!;
  return { x: last.x, z: last.z, yaw: 0 };
}

/**
 * 阶段内第 elapsedMs 毫秒的状态。main 只需每帧调用并摆人：
 * - morning：沿早路线走 30 秒，到达门口后 `visible=false`（进楼）；
 * - noon：直接坐在最近的三张长椅上；
 * - evening：沿晚路线走 24 秒回到出生点附近；
 * - night：阿岩坐在最近长椅，另外两人 `visible=false`。
 */
export function scheduleAt(
  layout: ScheduleLayout,
  phase: SchedulePhase,
  elapsedMs: number,
  player?: Pt,
): ScheduleCharacterState[] {
  const lineIndex = Math.floor(Math.max(0, elapsedMs) / LINE_SWITCH_MS) % 2;
  return GREETERS.map((def, index) => {
    const fallback = layout.morningStarts[index] ?? layout.evening[0]!;
    const linePair = SCHEDULE_LINES[index]?.[phase] ?? null;
    if (phase === 'morning') {
      const progress = Math.min(1, Math.max(0, elapsedMs / MORNING_WALK_MS));
      const sample = sampleRoute(layout.morningRoutes[index] ?? [], progress);
      const visible = progress < 0.98
        && (!player || Math.hypot(sample.x - player[0], sample.z - player[1]) <= HIDE_DISTANCE);
      return {
        id: def.id, name: def.name, phase, pos: [sample.x, layout.tower.y, sample.z],
        yaw: sample.yaw, visible, line: visible && linePair ? linePair[lineIndex]! : null, progress,
      };
    }
    if (phase === 'noon') {
      const spot = layout.lunch[index] ?? layout.lunch[0]!;
      return {
        id: def.id, name: def.name, phase, pos: [...spot.pos], yaw: spot.rot,
        visible: true, line: linePair ? linePair[lineIndex]! : null, seatId: spot.seatId, progress: 1,
      };
    }
    if (phase === 'evening') {
      const progress = Math.min(1, Math.max(0, elapsedMs / EVENING_WALK_MS));
      const sample = sampleRoute(layout.eveningRoutes[index] ?? [], progress);
      return {
        id: def.id, name: def.name, phase, pos: [sample.x, layout.tower.y, sample.z],
        yaw: sample.yaw, visible: true,
        line: linePair ? linePair[lineIndex]! : null, progress,
      };
    }
    if (index === 0) {
      const seat = layout.night;
      return {
        id: def.id, name: def.name, phase, pos: [...seat.pos], yaw: seat.rot,
        visible: true, line: linePair ? linePair[lineIndex]! : null, seatId: seat.seatId, progress: 1,
      };
    }
    const hidden = fallback.pos;
    return {
      id: def.id, name: def.name, phase, pos: [...hidden], yaw: fallback.yaw,
      visible: false, line: null, progress: 1,
    };
  });
}

/** 只有台词变了才给 main 的说一句（避免每固定步重播）。 */
export interface ScheduleLineEvent {
  id: string;
  name: string;
  text: string;
}

/**
 * main 侧调试口 `__scheduleDebug.read()` 的返回体。
 *
 * 字段是 `scripts/verify/verify-schedule.py` 的契约：改这里必须一起改验收脚本，
 * 反之亦然。放在这个文件里（不放 main）是为了能单测，免得验收脚本和接线漂移。
 */
export interface ScheduleDebugSnapshot {
  phase: SchedulePhase;
  /** 当前游戏时刻 0–24（排查"日程说夜里、时钟却才 09:00"用）。 */
  hour: number;
  worldPhase: SchedulePhase;
  elapsedMs: number;
  layout: {
    tower: TowerEntrance;
    lunch: LunchSpot[];
    evening: EveningSpot[];
    night: LunchSpot;
    morningRouteLengths: number[];
    eveningRouteLengths: number[];
  };
  characters: Array<{
    id: string;
    name: string;
    phase: SchedulePhase;
    x: number;
    y: number;
    z: number;
    yaw: number;
    visible: boolean;
    line: string | null;
    seatId: string | null;
    progress: number;
  }>;
}

export interface ScheduleRunnerOptions {
  /** 开局几点（游戏时）。默认 08:00；与 `phaseAtWorldTime` 同一口径。 */
  startHour?: number;
  /**
   * 现实秒 → 游戏小时。默认 `DEFAULT_HOURS_PER_SECOND`（24 分钟一天）。
   * **正式接线传 `MAINLINE_HOURS_PER_SECOND`**：`tick(mainline.state.elapsedRealSeconds)`，
   * 与房租/手机用的是同一个游戏时钟，不再自己造一套日长。
   */
  hoursPerSecond?: number;
}

/**
 * 把「游戏时钟 → 阶段 → 三人状态」收成一个对象，main 只做两件事：
 *
 * ```ts
 * const states = runner.tick(mainline.state.elapsedRealSeconds, [hero.x, hero.z]);  // 每固定步
 * for (const line of runner.drainLines()) world.say(actorIdOf(line.id), line.text, 4000);
 * ```
 *
 * `tick` 的入参是**现实秒**（阶段内经过的时间也用现实毫秒算，走路速度才符合观感），
 * 阶段本身由 `startHour + 现实秒 × hoursPerSecond` 得到的游戏时刻决定。
 *
 * 为什么阶段内经过的时间要自己记、不直接用钟点：
 * 开局 08:00 落在上午段（06–11）中间，用「距 06:00 多久」算，一进游戏三人就已经在楼里了。
 * 所以阶段从**第一次观察到它**开始计时；掉帧丢弃/HMR 也不会让走路突然跳跃。
 */
export class ScheduleRunner {
  private phaseValue: SchedulePhase;
  private phaseStartedAt: number | null = null;
  private forced: { phase: SchedulePhase; elapsedMs: number } | null = null;
  private states: ScheduleCharacterState[] = [];
  private lastWorld = 0;
  private readonly lastSpoken = new Map<string, string>();

  constructor(readonly layout: ScheduleLayout, private readonly options: ScheduleRunnerOptions = {}) {
    this.phaseValue = phaseAtHour(this.options.startHour ?? DAY_START_HOUR);
  }

  private get startHour(): number {
    return this.options.startHour ?? DAY_START_HOUR;
  }

  private get hoursPerSecond(): number {
    const value = this.options.hoursPerSecond;
    return value && value > 0 ? value : DEFAULT_HOURS_PER_SECOND;
  }

  /** 现实秒 → 游戏时刻（可超过 24，`phaseAtHour` 自己回绕）。 */
  hourAt(realSeconds: number): number {
    return this.startHour + realSeconds * this.hoursPerSecond;
  }

  /** 当前生效的阶段（被 `setPhase` 覆盖时是覆盖值）。 */
  get phase(): SchedulePhase {
    return this.forced?.phase ?? this.phaseValue;
  }

  /** 当前阶段内已过毫秒。 */
  get elapsedMs(): number {
    if (this.forced) return this.forced.elapsedMs;
    if (this.phaseStartedAt === null) return 0;
    return Math.max(0, (this.lastWorld - this.phaseStartedAt) * 1000);
  }

  get current(): readonly ScheduleCharacterState[] {
    return this.states;
  }

  /**
   * 每固定步调用。`realSeconds` 用游戏时钟的**现实秒**（`mainline.state.elapsedRealSeconds`）。
   * 自然阶段一变就重新计阶段内时间并清空台词记录；`setPhase` 覆盖期间不跟自然时钟走。
   */
  tick(realSeconds: number, player?: readonly [number, number]): ScheduleCharacterState[] {
    const seconds = Number.isFinite(realSeconds) ? Math.max(0, realSeconds) : 0;
    this.lastWorld = seconds;
    const natural = phaseAtHour(this.hourAt(seconds));
    if (this.phaseStartedAt === null) this.phaseStartedAt = seconds;
    if (natural !== this.phaseValue) {
      this.phaseValue = natural;
      this.phaseStartedAt = seconds;
      this.lastSpoken.clear();
    }
    this.states = scheduleAt(this.layout, this.phase, this.elapsedMs, player);
    return this.states;
  }

  /**
   * 验收用：强制阶段（不动光照）。`elapsedMs` 是阶段内已过毫秒。
   * 非法阶段返回 false，状态不变。
   */
  setPhase(phase: SchedulePhase, elapsedMs = 0): boolean {
    if (!PHASES.includes(phase)) return false;
    this.forced = { phase, elapsedMs: Math.max(0, elapsedMs) };
    this.states = scheduleAt(this.layout, phase, this.forced.elapsedMs);
    this.lastSpoken.clear();
    return true;
  }

  /** 取消强制：从 `worldSeconds` 起重新计当前自然阶段。 */
  clearPhase(worldSeconds = this.lastWorld): void {
    this.forced = null;
    this.phaseStartedAt = worldSeconds;
    this.lastSpoken.clear();
  }

  /** 取走本帧该说的台词（同一句只说一次；隐藏的人不排队）。 */
  drainLines(): ScheduleLineEvent[] {
    const out: ScheduleLineEvent[] = [];
    for (const state of this.states) {
      if (!state.visible || !state.line) {
        this.lastSpoken.delete(state.id);
        continue;
      }
      if (this.lastSpoken.get(state.id) === state.line) continue;
      this.lastSpoken.set(state.id, state.line);
      out.push({ id: state.id, name: state.name, text: state.line });
    }
    return out;
  }

  /** 三人在当前状态里是否可见（不在状态里返回 undefined）。用于隐藏角色不参与交互。 */
  isVisible(id: string): boolean | undefined {
    return this.states.find(state => state.id === id)?.visible;
  }

  /** `window.__scheduleDebug.read()` 的全部内容（字段契约见 `ScheduleDebugSnapshot`）。 */
  debug(worldSeconds = this.lastWorld): ScheduleDebugSnapshot {
    return {
      phase: this.phase,
      hour: ((this.hourAt(worldSeconds) % 24) + 24) % 24,
      worldPhase: phaseAtHour(this.hourAt(worldSeconds)),
      elapsedMs: this.elapsedMs,
      layout: {
        tower: { ...this.layout.tower },
        lunch: this.layout.lunch.map(spot => ({ ...spot, pos: [...spot.pos] as [number, number, number] })),
        evening: this.layout.evening.map(spot => ({ ...spot, pos: [...spot.pos] as [number, number, number] })),
        night: { ...this.layout.night, pos: [...this.layout.night.pos] as [number, number, number] },
        morningRouteLengths: this.layout.morningRoutes.map(route => route.length),
        eveningRouteLengths: this.layout.eveningRoutes.map(route => route.length),
      },
      characters: this.states.map(state => ({
        id: state.id,
        name: state.name,
        phase: state.phase,
        x: state.pos[0],
        y: state.pos[1],
        z: state.pos[2],
        yaw: state.yaw,
        visible: state.visible,
        line: state.line,
        seatId: state.seatId ?? null,
        progress: state.progress,
      })),
    };
  }
}

/** 四个时段（`setPhase` 的白名单；也是验收脚本拨的四个值）。 */
export const PHASES = ['morning', 'noon', 'evening', 'night'] as const;