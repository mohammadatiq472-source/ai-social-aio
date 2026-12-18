/**
 * 附近探索候选（2026-12-05，深圳 Agent 无地标漫游 —— 几何候选工作位）。
 *
 * 背景：用户对 Agent 说「在附近逛一会儿」，既不给地标也不给最终坐标。
 * 决策模型看不到几何，只能从世界给的「附近几个短程可走方向」里挑一个，
 * 走完再重新观察。这个模块只负责**从当前位置生成短程可达方向**。
 * 它不跑服务、不做决策、不落任何状态——纯几何计算。
 *
 * 做法：复用 `pathfind.ts` 已经建好的 `PathGrid`（可走栅格 + 楼体膨胀 + 道路标记）。
 * 先在起点周围做**有界 BFS**（最多几格），把可达格按八方位分桶；
 * 每个方位挑一个距离合适、绕行不过分的落点，最后用 `findPath` 算出真实步行距离和拐点数。
 *
 * 为什么用有界 BFS，而不是对着八个方向各跑一次 A*：
 * 目标若不可达，A* 会把整个连通分量展开完才报 `no_path`（福田 12 万格要跑一阵），
 * 八个方向就是八次全图搜索。BFS 只用几百格就能确认「这个方位附近有没有可达格」，既快又稳。
 *
 * 为什么要过滤「相对规划绕行过远」：某方位直线上有可达格，但要绕一大圈（路径长 / 直线距离远超 1），
 * 把它报成「往东南走 30 米」会误导模型。所以设绕行上限，超了就不作为候选。
 *
 * 坐标约定（与 `tools/build-city/build_city.py#frame` 一致）：**+x = 东，+z = 南**，
 * 即 -z 北、-x 西。方位标签按这个约定出，避免让模型以为 +z 是北。
 */

import { findPath, nearestWalkablePoint } from './pathfind';
import type { GridPoint, PathGrid } from './pathfind';

/** 一个候选落点。由世界保存坐标，决策层只会看到本项里的 `direction/distance_m/turns`。 */
export interface ExplorationOption {
  /** 可达的落点（栅格中心，已在可走区）。 */
  readonly target: GridPoint;
  /** 八方位中文标签（南/东南/东/东北/北/西北/西/西南）。 */
  readonly direction: string;
  /** 沿真实路径的步行距离（米，保留 1 位小数）。 */
  readonly distance_m: number;
  /** 路径拐点数（简化后中间拐点个数，直线为 0）。 */
  readonly turns: number;
}

/** 生成候选的可调参数（都有默认值；正常接入用两参调用即可）。 */
export interface ExplorationConfig {
  /** 少于这个数量就扩大搜索半径再试。默认 3。 */
  readonly minOptions?: number;
  /** 最多返回几个候选（3~6 区间的上限）。默认 6。 */
  readonly maxOptions?: number;
  /** 期望的短程步行半径（米）。栅格粗时按格数换算。默认 38。 */
  readonly reachMeters?: number;
  /** 绕行上限：路径长 / 起点到落点直线距离。默认 1.8。 */
  readonly maxDetour?: number;
  /** 小于此直线距离的落点不采纳（米）。默认 max(1.5×栅格, 6)。 */
  readonly minMeters?: number;
}

/** 八方位（从「南」起，按 +45° 顺时针，与 atan2(dx, dz) 对齐）。 */
const COMPASS_SOUTH_FIRST = ['南', '东南', '东', '东北', '北', '西北', '西', '西南'] as const;

/** 八邻接（对角步长按 1 计；仅用于 BFS 半径，真实距离交给 findPath）。 */
const DIRS8: readonly (readonly [number, number])[] = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [1, 1], [1, -1], [-1, 1], [-1, -1],
];

/**
 * 由位移得到八方位标签。0 方位 = +z（南），+90° = +x（东），与 `perceive.ts` 的 bearing 同源。
 */
function compassLabel(dx: number, dz: number): string {
  const angle = Math.atan2(dx, dz);
  const index = ((Math.round(angle / (Math.PI / 4)) % 8) + 8) % 8;
  return COMPASS_SOUTH_FIRST[index]!;
}

/** 方位标签在固定顺序里的序号（用于输出排序，保证确定性）。 */
function compassIndex(label: string): number {
  const index = COMPASS_SOUTH_FIRST.indexOf(label as (typeof COMPASS_SOUTH_FIRST)[number]);
  return index < 0 ? 99 : index;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function walkableAt(grid: PathGrid, c: number, r: number): boolean {
  return c >= 0 && c < grid.cols && r >= 0 && r < grid.rows && grid.walk[r * grid.cols + c] === 1;
}

function cellCenter(grid: PathGrid, c: number, r: number): GridPoint {
  return { x: grid.minX + (c + 0.5) * grid.cell, z: grid.minZ + (r + 0.5) * grid.cell };
}

function polylineLength(points: readonly GridPoint[]): number {
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    sum += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.z - points[i - 1]!.z);
  }
  return sum;
}

interface FloodCell {
  readonly c: number;
  readonly r: number;
  /** 到起点的 BFS 步数（8 邻接，对角算 1 步），仅用于半径与近似距离。 */
  readonly ring: number;
}

/**
 * 从起点格做有界 BFS，返回半径 `maxRing` 步以内的所有可达格（不含起点）。
 *
 * 转角规则与 A* 一致：斜走要求两个正交邻格都可走，否则会从楼角切过去，
 * 导致 BFS 认为可达、真去 `findPath` 却撞墙。这里同源判定就能避免这种自相矛盾。
 */
function floodReachable(grid: PathGrid, sc: number, sr: number, maxRing: number): FloodCell[] {
  const { cols, rows } = grid;
  const dist = new Int16Array(cols * rows).fill(-1);
  const out: FloodCell[] = [];
  const startIndex = sr * cols + sc;
  dist[startIndex] = 0;
  const queue: number[] = [startIndex];

  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head]!;
    const cc = cur % cols;
    const cr = (cur - cc) / cols;
    const ring = dist[cur]!;
    if (ring > 0) out.push({ c: cc, r: cr, ring });
    if (ring >= maxRing) continue;
    for (const [dc, dr] of DIRS8) {
      const nc = cc + dc;
      const nr = cr + dr;
      if (!walkableAt(grid, nc, nr)) continue;
      if (dc !== 0 && dr !== 0) {
        if (!walkableAt(grid, cc + dc, cr) || !walkableAt(grid, cc, cr + dr)) continue;
      }
      const ni = nr * cols + nc;
      if (dist[ni] !== -1) continue;
      dist[ni] = ring + 1;
      queue.push(ni);
    }
  }
  return out;
}

/**
 * 从按方位排好序的候选里等间隔抽稀到 `k` 个。
 *
 * 为什么不用分数排序截断：开阔地八个方位都能到，按"分数"截断会系统性偏袒对角线
 * （它们欧氏距离更长、绕行惩罚更小），把南/北这类正方向整批挤掉——而城市街道恰恰
 * 以正方向为主。等间隔抽稀能保住方向铺开，模型才有真正的"四处看看"可选。
 */
function pickEvenly<T>(list: readonly T[], k: number): T[] {
  if (list.length <= k) return [...list];
  if (k === 1) return [list[0]!];
  const span = list.length - 1;
  const picked: T[] = [];
  for (let i = 0; i < k; i++) {
    picked.push(list[Math.round((i * span) / (k - 1))]!);
  }
  return [...new Set(picked)];
}

/**
 * 用给定半径收一轮候选：每个方位格挑一个最优落点，再用 findPath 精确复算。
 */
function collectCandidates(
  grid: PathGrid,
  bounds: readonly [number, number, number, number],
  rawStart: GridPoint,
  sc: number,
  sr: number,
  maxCells: number,
  minMeters: number,
  maxDetour: number,
  maxOptions: number,
): ExplorationOption[] {
  const flooded = floodReachable(grid, sc, sr, maxCells);
  if (flooded.length === 0) return [];

  // 不把落点放在栅格最外一圈：那一圈常常是场景裁切出来的"坏边界"（城边山脚/水面），
  // 走得到的格子也不适合当散步目标。小栅格不卡这条，免得没得选。
  const interiorOnly = grid.cols >= 5 && grid.rows >= 5;
  // 期望落点半径：取半径的大约八成，避开通往同一方位的对角边缘格把距离拉太长。
  const desired = maxCells * grid.cell * 0.8;
  const bestByLabel = new Map<string, { cell: FloodCell; score: number }>();

  for (const cell of flooded) {
    if (interiorOnly && (cell.c <= 0 || cell.c >= grid.cols - 1 || cell.r <= 0 || cell.r >= grid.rows - 1)) {
      continue;
    }
    const point = cellCenter(grid, cell.c, cell.r);
    // 方位与直线距离都以**真实起点** `rawStart` 为准，不用吸附格中心。
    // 模型只看方位标签决策，标签必须对"人现在站的地方"成立：起点偏离格心时，
    // 用格中心会让短候选的方位偏几十度，也让精确绕行比按错的基准算。
    const dx = point.x - rawStart.x;
    const dz = point.z - rawStart.z;
    const straight = Math.hypot(dx, dz);
    if (straight < minMeters) continue;
    // 对角线格在 Chebyshev 半径内欧氏距离可达 √2 倍，放宽到 1.45×半径。
    if (straight > maxCells * grid.cell * 1.45) continue;

    // 近似路径长（对角步长按 1.15×格距粗估），用于提前排除明显绕远的格。
    const approxPath = cell.ring * grid.cell * 1.15;
    if (approxPath / straight > maxDetour + 0.4) continue;

    // 分数：越接近期望半径越好，绕行越多扣分越多。
    const penalty = Math.max(0, approxPath - straight) * 0.5;
    const score = -Math.abs(straight - desired) - penalty;
    const label = compassLabel(dx, dz);
    const prev = bestByLabel.get(label);
    if (!prev || score > prev.score) bestByLabel.set(label, { cell, score });
  }

  const options: ExplorationOption[] = [];
  for (const [, pick] of bestByLabel) {
    const target = cellCenter(grid, pick.cell.c, pick.cell.r);
    const route = findPath({ bounds, start: rawStart, goal: target }, grid);
    if (!route.ok) continue;
    const pathLength = polylineLength(route.waypoints);
    const straight = Math.hypot(target.x - rawStart.x, target.z - rawStart.z);
    if (straight < 1e-6) continue;
    if (pathLength < minMeters) continue;
    // 精确绕行上限：BFS 只是近似，这里用真实 A* 路径长再卡一次。
    if (pathLength / straight > maxDetour) continue;
    const turns = Math.max(0, route.waypoints.length - 2);
    options.push({
      target,
      direction: compassLabel(target.x - rawStart.x, target.z - rawStart.z),
      distance_m: Math.round(pathLength * 10) / 10,
      turns,
    });
  }

  // 按固定方位顺序排列后等间隔抽稀，结果确定、方向铺开、易读。
  options.sort((a, b) => compassIndex(a.direction) - compassIndex(b.direction));
  return pickEvenly(options, Math.max(1, maxOptions));
}

/**
 * 从当前位置生成附近短程可达方向。
 *
 * @param start 当前世界坐标（米）。允许略微贴墙，会在同一栅格内吸附到最近可走格。
 * @param grid  场景已建好的 `PathGrid`（每个场景只建一次并缓存，直接传进来，不要在这里重建）。
 * @returns 3~6 个候选（几何受限时可能更少），按方位固定顺序排列；没有任何可达方向时返回空数组。
 */
export function findExplorationOptions(
  start: GridPoint,
  grid: PathGrid,
  config: ExplorationConfig = {},
): ExplorationOption[] {
  const { cell, cols, rows, minX, minZ } = grid;
  if (!(cell > 0) || cols < 1 || rows < 1) return [];
  if (!Number.isFinite(start.x) || !Number.isFinite(start.z)) return [];

  const maxX = minX + cols * cell;
  const maxZ = minZ + rows * cell;
  if (start.x < minX || start.x > maxX || start.z < minZ || start.z > maxZ) return [];
  const bounds: readonly [number, number, number, number] = [minX, minZ, maxX, maxZ];

  // 起点可能贴着楼站着（自身格被膨胀吃掉），吸附到附近最近的可行走格再算。
  const snapped = nearestWalkablePoint(grid, start, Math.max(cell * 4, 6));
  if (!snapped) return [];
  const sc = clampInt(Math.floor((snapped.x - minX) / cell), 0, cols - 1);
  const sr = clampInt(Math.floor((snapped.z - minZ) / cell), 0, rows - 1);
  if (!walkableAt(grid, sc, sr)) return [];

  const minOptions = Math.max(1, config.minOptions ?? 3);
  const maxOptions = Math.max(1, config.maxOptions ?? 6);
  const reachMeters = config.reachMeters ?? 38;
  const maxDetour = config.maxDetour ?? 1.8;
  const minMeters = config.minMeters ?? Math.max(cell * 1.5, 6);

  // 由期望步行半径折算格数；福田 5.85m 栅格约 6~7 格（≈35~41m），小场景按比例。
  const baseCells = clampInt(Math.round(reachMeters / cell), 3, 10);
  const radiusSteps = [baseCells, Math.min(baseCells + 3, 13), Math.min(baseCells * 2, 16)];
  const uniqueRadii = [...new Set(radiusSteps)].sort((a, b) => a - b);

  let chosen: ExplorationOption[] = [];
  for (const radius of uniqueRadii) {
    const found = collectCandidates(
      grid, bounds, start, sc, sr, radius, minMeters, maxDetour, maxOptions,
    );
    if (found.length > chosen.length) chosen = found;
    if (chosen.length >= minOptions) break;
  }
  return chosen.slice(0, maxOptions);
}
