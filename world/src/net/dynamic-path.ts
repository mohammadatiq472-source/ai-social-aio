/**
 * 动态路障下的网格寻路（2026-12-05，临时路障专项 · 路径几何覆盖工作位）。
 *
 * 为什么要它：`pathfind.ts` 把地面障碍在**场景加载时**烘焙进 `PathGrid.walk` 并缓存，
 * 而路障是运行中才会出现/撤除的。直接改缓存会污染"每个场景只建一次"的静态栅格，
 * 所以这里不改缓存，而是在它的副本上叠加"本地矩形占格"再复用原 A*。
 *
 * 三个刻意的决定：
 *
 * 1. **精确线段-矩形相交，而不是只看格子中心。** 粗网格（福田自动到 ~4m）里，
 *    一条 A* 路径段可能在视觉上贴着矩形角穿过——格心判据会漏掉这种"擦边穿行"。
 *    所以对外提供 `blocksWalkSegment`，用膨胀 0.4m（胶囊半径）后的轴对齐矩形做
 *    闭合区间求交，任何线段与安全膨胀区相交都算阻挡。
 *
 * 2. **只复制、不写回静态缓存。** `withWalkObstacles` 返回新 `PathGrid`：
 *    `walk` 是副本，仅把与障碍矩形（含 0.4m 膨胀）重叠的格子设为 0；
 *    `road` 原样复制，不重烘焙楼体、不碰道路，原 grid 一个字节都不动。
 *
 * 3. **复用现有 findPath，空障碍完全等价旧行为。** `findPathAroundObstacles`
 *    在空数组时直接 `findPath(input, grid)`；有障碍时在叠加网格上跑同一套 A*，
 *    拿到路后用 `blocksWalkSegment` 逐段复核，任何一段擦边就拒绝并给出合法失败原因，
 *    绝不返回一条会穿过路障的路径。终点用真实 `goal` 收尾（`findPath` 本就如此）。
 *
 * 安全逃离：粗网格里，真实起点/终点可能落在"覆盖了远处小矩形"的大格内而被整格判障。
 * 只要真实点本身在膨胀矩形之外（物理上安全），就把该格在被路障覆盖前是可走的格子放回可走，
 * 避免 A* 把起点吸附到障碍另一侧、或把实际可达的终点误报成 `goal_blocked`。
 */

import { findPath } from './pathfind';
import type { GridPoint, PathGrid, PathInput, PathResult } from './pathfind';

/** 轴对齐矩形路障（世界坐标，米）。允许 min>max，内部会归一化。 */
export interface WalkObstacle {
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
}

/** 安全膨胀半径：与 pathfind 的默认膨胀一致（略大于胶囊半径 0.3m）。 */
const WALK_INFLATE = 0.4;
/** 浮点比较容差（用于判断线段是否竖直/水平）。 */
const EPS = 1e-12;

/** 归一化并膨胀一个障碍矩形，返回 [minX, minZ, maxX, maxZ]。 */
function inflatedAabb(o: WalkObstacle, margin: number): [number, number, number, number] {
  const loX = Math.min(o.minX, o.maxX) - margin;
  const hiX = Math.max(o.minX, o.maxX) + margin;
  const loZ = Math.min(o.minZ, o.maxZ) - margin;
  const hiZ = Math.max(o.minZ, o.maxZ) + margin;
  return [loX, loZ, hiX, hiZ];
}

/**
 * 线段与轴对齐闭矩形是否相交（Liang–Barsky 裁剪）。
 *
 * 用区间裁剪而不是"采样点落在矩形里"：采样会漏掉很薄的擦角，
 * 而路障绕行正是要在"贴着角过"这种边界上做对。
 */
function segmentIntersectsAabb(
  ax: number, az: number, bx: number, bz: number,
  minX: number, minZ: number, maxX: number, maxZ: number,
): boolean {
  const dx = bx - ax;
  const dz = bz - az;
  let t0 = 0;
  let t1 = 1;

  if (Math.abs(dx) < EPS) {
    if (ax < minX || ax > maxX) return false;
  } else {
    const inv = 1 / dx;
    let ta = (minX - ax) * inv;
    let tb = (maxX - ax) * inv;
    if (ta > tb) { const tmp = ta; ta = tb; tb = tmp; }
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 > t1) return false;
  }

  if (Math.abs(dz) < EPS) {
    if (az < minZ || az > maxZ) return false;
  } else {
    const inv = 1 / dz;
    let ta = (minZ - az) * inv;
    let tb = (maxZ - az) * inv;
    if (ta > tb) { const tmp = ta; ta = tb; tb = tmp; }
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 > t1) return false;
  }

  return true;
}

/** 真实点是否落在某个障碍的膨胀矩形内（闭合）。 */
function pointInsideInflated(point: GridPoint, obstacles: readonly WalkObstacle[]): boolean {
  for (const o of obstacles) {
    const [minX, minZ, maxX, maxZ] = inflatedAabb(o, WALK_INFLATE);
    if (point.x >= minX && point.x <= maxX && point.z >= minZ && point.z <= maxZ) return true;
  }
  return false;
}

/**
 * 线段 start→end 是否被任一障碍挡住（含 0.4m 安全膨胀）。
 * 空 obstacles 恒为 false，是纯几何判据、不看栅格。
 */
export function blocksWalkSegment(
  start: GridPoint,
  end: GridPoint,
  obstacles: readonly WalkObstacle[],
): boolean {
  for (const o of obstacles) {
    const [minX, minZ, maxX, maxZ] = inflatedAabb(o, WALK_INFLATE);
    if (segmentIntersectsAabb(start.x, start.z, end.x, end.z, minX, minZ, maxX, maxZ)) {
      return true;
    }
  }
  return false;
}

/**
 * 返回叠加了路障占格的**新** PathGrid。原 grid 视为只读缓存，绝不修改。
 *
 * - `walk`：复制后，把与障碍膨胀矩形重叠的格子（按格方形覆盖，非仅格心）设为 0。
 * - `road`：原样复制，保留道路优先权重；不重烘焙楼体。
 *
 * 用"格方形是否与膨胀矩形重叠"而不是"格心是否在内"，是为了让被覆盖的格子形成
 * 对真实安全区的**超集**：任何可走格中心点都保证在真实矩形外 0.4m 以上。
 */
export function withWalkObstacles(
  grid: PathGrid,
  obstacles: readonly WalkObstacle[],
): PathGrid {
  const walk = new Uint8Array(grid.walk);
  const road = new Uint8Array(grid.road);

  if (obstacles.length > 0) {
    const gridMinX = grid.minX;
    const gridMinZ = grid.minZ;
    const gridMaxX = grid.minX + grid.cols * grid.cell;
    const gridMaxZ = grid.minZ + grid.rows * grid.cell;

    for (const o of obstacles) {
      const [minX, minZ, maxX, maxZ] = inflatedAabb(o, WALK_INFLATE);
      // 完全在栅格外的障碍直接跳过，避免把边界那列/行误标成障碍。
      if (maxX < gridMinX || minX > gridMaxX || maxZ < gridMinZ || minZ > gridMaxZ) continue;

      const cLo = Math.max(0, Math.min(grid.cols - 1, Math.floor((minX - gridMinX) / grid.cell)));
      const cHi = Math.max(0, Math.min(grid.cols - 1, Math.floor((maxX - gridMinX) / grid.cell)));
      const rLo = Math.max(0, Math.min(grid.rows - 1, Math.floor((minZ - gridMinZ) / grid.cell)));
      const rHi = Math.max(0, Math.min(grid.rows - 1, Math.floor((maxZ - gridMinZ) / grid.cell)));

      for (let r = rLo; r <= rHi; r++) {
        for (let c = cLo; c <= cHi; c++) {
          walk[r * grid.cols + c] = 0;
        }
      }
    }
  }

  return {
    cols: grid.cols,
    rows: grid.rows,
    cell: grid.cell,
    minX: grid.minX,
    minZ: grid.minZ,
    walk,
    road,
  };
}

/**
 * 求"安全逃离格"：当真实点所在格被路障覆盖（且真实点本身在膨胀区之外、原本是楼外可走格）时，
 * 在附近螺旋找一个可走格中心，且要求 `真实点 → 该中心` 这条线段不被任何障碍挡住。
 *
 * 为什么不是直接把该格复活成可走：粗网格里一个远处小矩形可能整格覆盖起点格，
 * 直接复活会把那个小矩形从栅格里彻底抹掉，A* 便走直线穿过它，随后精确校验又把它拒掉。
 * 改为"给一个确定的、连线干净的逃离格"，障碍仍留在栅格里，A* 会正常绕行，起点连线也可证安全。
 *
 * 只在"原本可走（楼外）、被路障覆盖、真实点安全"三者同时成立时介入；楼体阻挡或真实点已在膨胀区内一律不介入。
 */
function findEscapeCellCenter(
  base: PathGrid,
  overlay: PathGrid,
  obstacles: readonly WalkObstacle[],
  point: GridPoint,
): GridPoint | null {
  const c0 = Math.floor((point.x - base.minX) / base.cell);
  const r0 = Math.floor((point.z - base.minZ) / base.cell);
  if (c0 < 0 || c0 >= base.cols || r0 < 0 || r0 >= base.rows) return null;
  const startIndex = r0 * base.cols + c0;
  if (base.walk[startIndex] !== 1 || overlay.walk[startIndex] !== 0) return null;
  if (pointInsideInflated(point, obstacles)) return null;

  const maxR = 16;
  for (let radius = 1; radius <= maxR; radius++) {
    for (let dr = -radius; dr <= radius; dr++) {
      for (let dc = -radius; dc <= radius; dc++) {
        if (Math.abs(dr) !== radius && Math.abs(dc) !== radius) continue;
        const c = c0 + dc;
        const r = r0 + dr;
        if (c < 0 || c >= base.cols || r < 0 || r >= base.rows) continue;
        if (overlay.walk[r * base.cols + c] !== 1) continue;
        const center: GridPoint = {
          x: base.minX + (c + 0.5) * base.cell,
          z: base.minZ + (r + 0.5) * base.cell,
        };
        if (!blocksWalkSegment(point, center, obstacles)) return center;
      }
    }
  }
  return null;
}

const LEGAL_SEGMENT_FAILURE: PathResult = {
  ok: false,
  reason: 'no_path',
  message: '粗网格路径段与障碍膨胀区相交（可能贴边穿行），已拒绝该不安全路线',
};

/**
 * 在路障叠加网格上复用 findPath 找路。
 *
 * - `obstacles` 为空：完全等价 `findPath(input, grid)`（逐字段相同）。
 * - 有障碍：起点/终点若只是被粗格覆盖（物理上仍安全）则放回可走；随后跑 A*，
 *   再用 `blocksWalkSegment` 逐段精确复核，任一段擦边即返回合法失败，绝不交出穿障路径。
 *   `findPath` 会把最后一个 waypoint 设成真实 `input.goal`，因此命中时目标坐标被保留。
 */
export function findPathAroundObstacles(
  input: PathInput,
  grid: PathGrid,
  obstacles: readonly WalkObstacle[],
): PathResult {
  if (obstacles.length === 0) return findPath(input, grid);

  const overlay = withWalkObstacles(grid, obstacles);
  // 起点/终点若只是被粗格覆盖（真实点仍安全），改用可证安全的逃离/接近格去跑 A*，
  // 算完把真实起点/终点接回端点，保证连线也是精确校验过的。
  const startEscape = findEscapeCellCenter(grid, overlay, obstacles, input.start);
  const goalEscape = findEscapeCellCenter(grid, overlay, obstacles, input.goal);
  const effectiveInput: PathInput = {
    ...input,
    start: startEscape ?? input.start,
    goal: goalEscape ?? input.goal,
  };

  const result = findPath(effectiveInput, overlay);
  if (!result.ok) return result;

  let waypoints = result.waypoints.slice();
  if (startEscape) waypoints = [input.start, ...waypoints];
  if (goalEscape) waypoints = [...waypoints, input.goal];

  for (let i = 1; i < waypoints.length; i++) {
    const a = waypoints[i - 1]!;
    const b = waypoints[i]!;
    if (blocksWalkSegment(a, b, obstacles)) {
      return { ...LEGAL_SEGMENT_FAILURE };
    }
  }

  return { ...result, waypoints };
}
