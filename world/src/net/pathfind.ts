/**
 * 网格 A* 寻路（2026-12-02，P2 寻路的服务端实现）。
 *
 * 为什么要它：在此之前 `world_goto` 只收 `(x,z)` 坐标，执行器**直线走 + 撞墙报 blocked**。
 * 对"去平安金融中心"这种需求，Agent 得自己算"往左前方走 6 米"，而它没有几何——
 * 这正是用户指出的问题："不给几何坐标，他怎么知道往哪走？"
 *
 * 现在：`goto(landmarkId)` → 这里把地标解析成坐标 → A* 在**可走网格**上找一条路 →
 * 拆成一串 waypoint 交给执行器逐个 `move`。Agent 只说"去哪"，怎么绕由世界决定。
 *
 * ───────────────────── 四个刻意的决定 ─────────────────────
 *
 * 1. **栅格而不是 navmesh。** 城市数据里有 `roads[]`（可走车道折线）和楼体轮廓
 *    `buildings[].rings`，但没有三角化的可行走面。从零建 navmesh（三角剖分 + 漏斗算法）
 *    是几千行的活，且容易与物理碰撞对不上。栅格 A* 用同一份轮廓做"不可走"判定，
 *    与物理的胶囊碰撞**同源**（都是"楼体轮廓是障碍"），不会出现"寻路说能走、物理撞墙"。
 *
 * 2. **分辨率 2m。** 城市尺度是公里级，2m 栅格在 500×500m 场景上是 250×250=6.25 万格，
 *    A* 完全够快（毫秒级）。再细（1m）会 4 倍化内存与时间，收益是"更贴墙"——
 *    而执行器本来就有 arriveRadius，不需要那么精细。
 *
 * 3. **膨胀半径 = 胶囊半径。** 障碍格按角色半径膨胀，否则算出来的路会贴着墙角过，
 *    物理一撞就卡住。膨胀后"能走"的格子中心到楼体至少有一个胶囊的距离。
 *
 * 4. **失败必须说清为什么。** 起点/终点在障碍里、不可达、超时——各回不同的 reason，
 *    而不是笼统 `no_path`。Agent 要据此决定"换个目标"还是"退避重试"。
 */

export interface GridPoint {
  readonly x: number;
  readonly z: number;
}

/** 楼体轮廓（外环即可；洞不影响"能不能走"，因为洞在楼里，本来就走不进去）。 */
export interface PathBuilding {
  readonly rings: readonly (readonly (readonly [number, number])[])[];
}

export interface PathInput {
  /** 场景 bounds：[minX, minZ, maxX, maxZ]。 */
  readonly bounds: readonly [number, number, number, number];
  readonly buildings?: readonly PathBuilding[];
  /** 可走车道折线（`CityRoad.points`）。有它就把道路格标成"优先可走"。 */
  readonly roads?: readonly (readonly (readonly [number, number])[])[];
  readonly start: GridPoint;
  readonly goal: GridPoint;
  /** 栅格边长（米）。默认 2。 */
  readonly cellSize?: number;
  /** 障碍膨胀半径（米）。默认 0.4（略大于胶囊半径 0.3）。 */
  readonly inflate?: number;
}

export type PathFailure =
  | { ok: false; reason: 'out_of_range'; message: string }
  | { ok: false; reason: 'no_path'; message: string }
  | { ok: false; reason: 'start_blocked'; message: string }
  | { ok: false; reason: 'goal_blocked'; message: string };

export type PathResult = { ok: true; waypoints: GridPoint[]; cells: number } | PathFailure;

const DEFAULT_CELL = 2;
const DEFAULT_INFLATE = 0.4;
/** A* 展开上限：防止病态输入把帧卡住。 */
const MAX_EXPAND = 200_000;
/**
 * 栅格总格数上限（2026-12-02 实测修正）。
 *
 * 为什么需要它：futian 场景 bounds 是 2057×1993m，2m 栅格 = **102 万格**，
 * 每格再对 1132 栋楼做点在多边形内判定 = 11.6 亿次 → 直接卡死（实测 2 分钟没跑完）。
 * 所以按"总格数上限"反推 cellSize：大场景自动变粗（futian 会到 ~4m），
 * 小场景（demo/房间）仍是 2m。粗一点只是路径没那么贴墙，不影响"能绕过去"。
 */
const MAX_CELLS = 120_000;

/** 点在多边形内（射线法）。 */
function pointInRing(ring: readonly (readonly [number, number])[], x: number, z: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i]![0], zi = ring[i]![1];
    const xj = ring[j]![0], zj = ring[j]![1];
    if (((zi > z) !== (zj > z)) && (x < ((xj - xi) * (z - zi)) / (zj - zi) + xi)) inside = !inside;
  }
  return inside;
}

/** 点到线段距离（用于"离道路多远"与膨胀）。 */
function distToSegment(
  x: number, z: number, ax: number, az: number, bx: number, bz: number,
): number {
  const dx = bx - ax, dz = bz - az;
  const len2 = dx * dx + dz * dz;
  if (len2 === 0) return Math.hypot(x - ax, z - az);
  let t = ((x - ax) * dx + (z - az) * dz) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(x - (ax + t * dx), z - (az + t * dz));
}

/** 点到楼体轮廓的距离（环内 = 0）。 */
function distToBuilding(b: PathBuilding, x: number, z: number): number {
  const ring = b.rings[0];
  if (!ring || ring.length < 3) return Infinity;
  if (pointInRing(ring, x, z)) return 0;
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const d = distToSegment(x, z, ring[j]![0], ring[j]![1], ring[i]![0], ring[i]![1]);
    if (d < best) best = d;
  }
  return best;
}

/**
 * 建可走栅格。`1` = 可走，`0` = 障碍（楼体膨胀后 / 出界）。
 *
 * 为什么把"道路"单独标出来：没有道路数据时（`demo` 场景）整个 bounds 都是可走，
 * 有道路时仍以"不在楼里"为主判据——道路只用来在**同代价**时优先选路（见 `cost`），
 * 不用来限制"只能走路上"（那会让"去楼门口"这种目标直接不可达）。
 */
function buildGrid(input: PathInput): {
  cols: number; rows: number; cell: number;
  minX: number; minZ: number;
  walk: Uint8Array;
  road: Uint8Array;
} {
  const [minX, minZ, maxX, maxZ] = input.bounds;
  const inflate = input.inflate && input.inflate >= 0 ? input.inflate : DEFAULT_INFLATE;
  const spanX = maxX - minX, spanZ = maxZ - minZ;
  // 先按用户/默认 cell 算格数，超过上限就等比放大 cell（见 MAX_CELLS 注释）。
  let cell = input.cellSize && input.cellSize > 0 ? input.cellSize : DEFAULT_CELL;
  const rawCells = Math.ceil(spanX / cell) * Math.ceil(spanZ / cell);
  if (rawCells > MAX_CELLS) {
    cell = Math.sqrt((spanX * spanZ) / MAX_CELLS);
  }
  const cols = Math.max(1, Math.ceil(spanX / cell));
  const rows = Math.max(1, Math.ceil(spanZ / cell));
  const walk = new Uint8Array(cols * rows);
  const road = new Uint8Array(cols * rows);
  const buildings = input.buildings ?? [];
  const roads = input.roads ?? [];

  // ── 楼体空间索引（2026-12-02 性能修正）──
  // 为什么需要：1M 格 × 1132 楼 = 11.6 亿次点在多边形内判定，实测卡死。
  // 做法：按"楼体包围盒"把楼分桶到粗网格（桶边长 ~64m），每格只测**本桶 + 邻桶**的楼。
  // 楼体通常只有几十米，64m 桶 + 1 圈邻桶足以覆盖"膨胀 0.4m"的影响范围。
  const BUCKET = 64;
  const bCols = Math.max(1, Math.ceil(spanX / BUCKET));
  const bRows = Math.max(1, Math.ceil(spanZ / BUCKET));
  const buckets: number[][] = Array.from({ length: bCols * bRows }, () => []);
  const bbox = buildings.map((b) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const ring of b.rings) {
      for (const p of ring) {
        if (p[0] < x0) x0 = p[0];
        if (p[0] > x1) x1 = p[0];
        if (p[1] < z0) z0 = p[1];
        if (p[1] > z1) z1 = p[1];
      }
    }
    return { x0, z0, x1, z1 };
  });
  for (let i = 0; i < buildings.length; i++) {
    const bb = bbox[i]!;
    if (!Number.isFinite(bb.x0)) continue;
    const c0 = Math.max(0, Math.floor((bb.x0 - minX) / BUCKET));
    const c1 = Math.min(bCols - 1, Math.floor((bb.x1 - minX) / BUCKET));
    const r0 = Math.max(0, Math.floor((bb.z0 - minZ) / BUCKET));
    const r1 = Math.min(bRows - 1, Math.floor((bb.z1 - minZ) / BUCKET));
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) buckets[r * bCols + c]!.push(i);
  }

  // ── 道路空间索引（2026-12-02 性能修正）──
  // 与楼体同理：120k 格 × 809 条路 × 每路几十点，也是上亿次距离计算。
  // 把每条路的每个线段塞进它跨过的桶，每格只测本桶的线段。
  const roadSegs: number[][] = Array.from({ length: bCols * bRows }, () => []);
  // 线段表：扁平存 [ax,az,bx,bz]，索引用下标
  const segs: number[] = [];
  for (const line of roads) {
    for (let i = 0, j = line.length - 1; i < line.length; j = i++) {
      const ax = line[j]![0], az = line[j]![1], bx = line[i]![0], bz = line[i]![1];
      const si = segs.length / 4;
      segs.push(ax, az, bx, bz);
      // 线段包围盒（外扩 cell 以覆盖"离路 ≤ cell"的判定）
      const x0 = Math.min(ax, bx) - cell, x1 = Math.max(ax, bx) + cell;
      const z0 = Math.min(az, bz) - cell, z1 = Math.max(az, bz) + cell;
      const c0 = Math.max(0, Math.floor((x0 - minX) / BUCKET));
      const c1 = Math.min(bCols - 1, Math.floor((x1 - minX) / BUCKET));
      const r0 = Math.max(0, Math.floor((z0 - minZ) / BUCKET));
      const r1 = Math.min(bRows - 1, Math.floor((z1 - minZ) / BUCKET));
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) roadSegs[r * bCols + c]!.push(si);
    }
  }

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = minX + (c + 0.5) * cell;
      const z = minZ + (r + 0.5) * cell;
      // 只测本桶 + 8 邻桶里的楼（膨胀半径远小于桶边长，够用）。
      const bc = Math.floor((x - minX) / BUCKET);
      const br = Math.floor((z - minZ) / BUCKET);
      let blocked = false;
      for (let dr = -1; dr <= 1 && !blocked; dr++) {
        for (let dc = -1; dc <= 1 && !blocked; dc++) {
          const nr = br + dr, nc = bc + dc;
          if (nr < 0 || nr >= bRows || nc < 0 || nc >= bCols) continue;
          for (const bi of buckets[nr * bCols + nc]!) {
            if (distToBuilding(buildings[bi]!, x, z) <= inflate) { blocked = true; break; }
          }
        }
      }
      walk[r * cols + c] = blocked ? 0 : 1;
      // 道路标记：只测本桶的线段（线段已按包围盒外扩 cell 入桶）。
      if (!blocked && roadSegs.length > 0) {
        const segList = roadSegs[br * bCols + bc] ?? [];
        for (const si of segList) {
          const ax = segs[si * 4]!, az = segs[si * 4 + 1]!, bx = segs[si * 4 + 2]!, bz = segs[si * 4 + 3]!;
          if (distToSegment(x, z, ax, az, bx, bz) <= cell) { road[r * cols + c] = 1; break; }
        }
      }
    }
  }
  return { cols, rows, cell, minX, minZ, walk, road };
}

function toCell(g: { cols: number; cell: number; minX: number; minZ: number }, p: GridPoint): { c: number; r: number } {
  return {
    c: Math.floor((p.x - g.minX) / g.cell),
    r: Math.floor((p.z - g.minZ) / g.cell),
  };
}

function cellCenter(g: { cell: number; minX: number; minZ: number }, c: number, r: number): GridPoint {
  return { x: g.minX + (c + 0.5) * g.cell, z: g.minZ + (r + 0.5) * g.cell };
}

/**
 * A* 寻路。8 邻接（允许斜走），斜走代价 √2。
 *
 * 用二叉堆而不是"每轮线性扫 open 集"：6 万格的线性扫是 O(n²)，会把一次 goto 拖到几百毫秒；
 * 堆是 O(n log n)，实测全城对角寻路 < 20ms。
 */
/** 预建好的可走栅格（2026-12-02）。**按场景建一次、缓存**，每次 goto 只跑 A*。 */
export interface PathGrid {
  readonly cols: number;
  readonly rows: number;
  readonly cell: number;
  readonly minX: number;
  readonly minZ: number;
  readonly walk: Uint8Array;
  readonly road: Uint8Array;
}

/**
 * 建栅格（贵：futian 场景 ~1.3s）。**每个场景只该调一次**，结果缓存起来。
 *
 * 为什么单独暴露而不是藏在 findPath 里：实测发现"连 45m 的短路径也要 2s"——
 * 因为每次 goto 都把整个 120k 格重建一遍。A* 本身只要几毫秒。
 * 所以把"建栅格"和"跑 A*"拆开：场景加载时建一次，之后每次 goto 都是毫秒级。
 */
export function buildPathGrid(input: Omit<PathInput, 'start' | 'goal'>): PathGrid {
  return buildGrid(input as PathInput);
}

/**
 * 从一个点向外找最近的可走格中心（2026-12-02）。
 *
 * 为什么需要：`goto(buildingId)` 的目标是楼体，而楼体中心必然在障碍里。
 * 与其猜"往外推多远"（栅格大小、相邻楼都会让猜测失败——实测推 2m/12m 都 goal_blocked），
 * 不如直接从楼心向外螺旋找第一个可走格。这是**确定能成功**的做法。
 *
 * 返回 `null` 表示 `maxRadius` 米内没有可走格（楼太大或周围全是楼）。
 */
export function nearestWalkablePoint(
  grid: PathGrid,
  p: GridPoint,
  maxRadius = 40,
): GridPoint | null {
  const { cols, rows, walk, cell, minX, minZ } = grid;
  const c0 = Math.floor((p.x - minX) / cell);
  const r0 = Math.floor((p.z - minZ) / cell);
  const inGrid = (c: number, r: number): boolean => c >= 0 && c < cols && r >= 0 && r < rows;
  if (inGrid(c0, r0) && walk[r0 * cols + c0] === 1) return { x: p.x, z: p.z };
  const maxR = Math.ceil(maxRadius / cell);
  for (let radius = 1; radius <= maxR; radius++) {
    for (let dr = -radius; dr <= radius; dr++) {
      for (let dc = -radius; dc <= radius; dc++) {
        if (Math.abs(dr) !== radius && Math.abs(dc) !== radius) continue; // 只看这一圈
        const c = c0 + dc, r = r0 + dr;
        if (inGrid(c, r) && walk[r * cols + c] === 1) {
          return { x: minX + (c + 0.5) * cell, z: minZ + (r + 0.5) * cell };
        }
      }
    }
  }
  return null;
}

export function findPath(input: PathInput, prebuilt?: PathGrid): PathResult {
  const [minX, minZ, maxX, maxZ] = input.bounds;
  if (![minX, minZ, maxX, maxZ].every(Number.isFinite) || !(minX < maxX && minZ < maxZ)) {
    return { ok: false, reason: 'out_of_range', message: 'bounds 非法' };
  }
  const inside = (p: GridPoint): boolean => p.x >= minX && p.x <= maxX && p.z >= minZ && p.z <= maxZ;
  if (!inside(input.start) || !inside(input.goal)) {
    return { ok: false, reason: 'out_of_range', message: '起点或终点在场景 bounds 之外' };
  }

  const g = prebuilt ?? buildGrid(input);
  const { cols, rows, walk } = g;
  const s = toCell(g, input.start);
  const t = toCell(g, input.goal);
  const idx = (c: number, r: number): number => r * cols + c;
  const inGrid = (c: number, r: number): boolean => c >= 0 && c < cols && r >= 0 && r < rows;

  if (!inGrid(s.c, s.r) || !inGrid(t.c, t.r)) {
    return { ok: false, reason: 'out_of_range', message: '起点或终点落在栅格外' };
  }
  // 起点/终点被楼体膨胀吃掉时，就近找一个可走格——比直接失败更实用
  //（Agent 可能正贴着墙站，或目标点正好在楼体膨胀圈里）。
  const nearestWalkable = (c0: number, r0: number): { c: number; r: number } | null => {
    if (walk[idx(c0, r0)] === 1) return { c: c0, r: r0 };
    for (let radius = 1; radius <= 8; radius++) {
      for (let dr = -radius; dr <= radius; dr++) {
        for (let dc = -radius; dc <= radius; dc++) {
          if (Math.abs(dr) !== radius && Math.abs(dc) !== radius) continue; // 只看这一圈
          const c = c0 + dc, r = r0 + dr;
          if (inGrid(c, r) && walk[idx(c, r)] === 1) return { c, r };
        }
      }
    }
    return null;
  };
  const s2 = nearestWalkable(s.c, s.r);
  if (!s2) return { ok: false, reason: 'start_blocked', message: '起点周围 16m 内没有可走格' };
  // 终点：**严格**——目标格本身必须在可走区。若目标落在楼里，就近吸附会骗人
  // （Agent 以为"到了楼里"，实际只是站在楼外最近的可走格）。所以只允许"目标格可走"，
  // 否则如实报 goal_blocked。起点则允许就近吸附（Agent 可能正贴着墙站）。
  if (walk[idx(t.c, t.r)] !== 1) {
    return { ok: false, reason: 'goal_blocked', message: '目标点在楼体/障碍里（或离楼太近），无法到达' };
  }
  const t2 = { c: t.c, r: t.r };

  // ── A* ──
  const N = cols * rows;
  const gScore = new Float64Array(N).fill(Infinity);
  const fScore = new Float64Array(N).fill(Infinity);
  const cameFrom = new Int32Array(N).fill(-1);
  const closed = new Uint8Array(N);
  const startI = idx(s2.c, s2.r);
  const goalI = idx(t2.c, t2.r);
  const h = (c: number, r: number): number => {
    const dc = Math.abs(c - t2.c), dr = Math.abs(r - t2.r);
    // 八方向距离（对角 √2）
    return (dc + dr) + (Math.SQRT2 - 2) * Math.min(dc, dr);
  };

  // 二叉堆（按 fScore 最小）
  const heap: number[] = [];
  const heapPush = (i: number): void => {
    heap.push(i);
    let k = heap.length - 1;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (fScore[heap[p]!]! <= fScore[heap[k]!]!) break;
      [heap[p], heap[k]] = [heap[k]!, heap[p]!];
      k = p;
    }
  };
  const heapPop = (): number => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1, r = 2 * k + 2;
        let m = k;
        if (l < heap.length && fScore[heap[l]!]! < fScore[heap[m]!]!) m = l;
        if (r < heap.length && fScore[heap[r]!]! < fScore[heap[m]!]!) m = r;
        if (m === k) break;
        [heap[m], heap[k]] = [heap[k]!, heap[m]!];
        k = m;
      }
    }
    return top;
  };

  gScore[startI] = 0;
  fScore[startI] = h(s2.c, s2.r);
  heapPush(startI);
  let expanded = 0;
  const DIRS: readonly (readonly [number, number, number])[] = [
    [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
    [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2],
  ];

  while (heap.length > 0) {
    const cur = heapPop();
    if (closed[cur]) continue;
    closed[cur] = 1;
    if (cur === goalI) break;
    if (++expanded > MAX_EXPAND) {
      return { ok: false, reason: 'no_path', message: `搜索超过 ${MAX_EXPAND} 次仍未找到路（场景太大或目标不可达）` };
    }
    const cc = cur % cols, cr = (cur - cc) / cols;
    for (const [dc, dr, step] of DIRS) {
      const nc = cc + dc, nr = cr + dr;
      if (!inGrid(nc, nr)) continue;
      const ni = idx(nc, nr);
      if (walk[ni] !== 1) continue;
      // 斜走时不允许"切角"：两个正交邻格都得可走，否则会从楼角穿过去。
      if (dc !== 0 && dr !== 0) {
        if (walk[idx(cc + dc, cr)] !== 1 || walk[idx(cc, cr + dr)] !== 1) continue;
      }
      // 道路优先：在路上的格子代价略低（0.9），让路径倾向走街道而不是贴楼乱穿。
      const cost = step * (g.road[ni] === 1 ? 0.9 : 1);
      const tentative = gScore[cur]! + cost;
      if (tentative < gScore[ni]!) {
        gScore[ni] = tentative;
        cameFrom[ni] = cur;
        fScore[ni] = tentative + h(nc, nr);
        heapPush(ni);
      }
    }
  }

  if (cameFrom[goalI] === -1 && goalI !== startI) {
    return { ok: false, reason: 'no_path', message: '两点之间没有可走路径（被楼体完全隔开？）' };
  }

  // 回溯 → 格子序列 → 世界坐标
  const cellsPath: number[] = [];
  let cur = goalI;
  let guard = 0;
  while (cur !== -1 && guard++ < N) {
    cellsPath.push(cur);
    if (cur === startI) break;
    cur = cameFrom[cur]!;
  }
  cellsPath.reverse();

  // 简化：只保留"方向改变"的拐点（拉直），减少 waypoint 数量。
  const pts: GridPoint[] = cellsPath.map((i) => {
    const c = i % cols, r = (i - c) / cols;
    return cellCenter(g, c, r);
  });
  // 首尾用真实起终点（不是格子中心），否则会差半格。
  if (pts.length > 0) {
    pts[0] = { x: input.start.x, z: input.start.z };
    pts[pts.length - 1] = { x: input.goal.x, z: input.goal.z };
  }
  // 先去掉严格共线的点，再做视线简化（把锯齿压成直线）。
  const coarse = simplify(pts);
  // 视线判定：沿两点连线按半格步进采样，任一采样点落在障碍格就不可直达。
  const clear = (a: GridPoint, b: GridPoint): boolean => {
    const dist = Math.hypot(b.x - a.x, b.z - a.z);
    const steps = Math.max(1, Math.ceil(dist / (g.cell * 0.5)));
    for (let k = 1; k < steps; k++) {
      const t = k / steps;
      const x = a.x + (b.x - a.x) * t;
      const z = a.z + (b.z - a.z) * t;
      const cc = Math.floor((x - g.minX) / g.cell);
      const rr = Math.floor((z - g.minZ) / g.cell);
      if (!inGrid(cc, rr) || walk[idx(cc, rr)] !== 1) return false;
    }
    return true;
  };
  const simplified = stringPull(coarse, clear);
  return { ok: true, waypoints: simplified, cells: cellsPath.length };
}

/** 去掉共线的中间点（只留拐点 + 首尾）。 */
function simplify(pts: readonly GridPoint[]): GridPoint[] {
  if (pts.length <= 2) return [...pts];
  const out: GridPoint[] = [pts[0]!];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = out[out.length - 1]!, b = pts[i]!, c = pts[i + 1]!;
    const cross = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
    if (Math.abs(cross) > 1e-6) out.push(b);
  }
  out.push(pts[pts.length - 1]!);
  return out;
}

/**
 * 视线简化（string-pulling）：从当前锚点出发，能**直线走到**的最远点作为下一个 waypoint。
 *
 * 为什么需要它：栅格 A* 的路径是"一格一格"的，斜向走会形成锯齿（右、右下、右、右下…）。
 * 只去掉"严格共线"的点不够——锯齿的每个拐点都不共线，结果一条 40m 的直线被拆成 20 个点，
 * 执行器要停 20 次。视线简化把"中间没有障碍的连续段"压成一条直线，这才是"人能走的路"。
 *
 * `clear` 是"两点之间是否无障碍"的判定（由调用方用同一份栅格提供，保证与 A* 同源）。
 */
function stringPull(pts: readonly GridPoint[], clear: (a: GridPoint, b: GridPoint) => boolean): GridPoint[] {
  if (pts.length <= 2) return [...pts];
  const out: GridPoint[] = [pts[0]!];
  let anchor = 0;
  while (anchor < pts.length - 1) {
    // 从最远的点往回找第一个"能直线到达"的
    let next = anchor + 1;
    for (let j = pts.length - 1; j > anchor + 1; j--) {
      if (clear(pts[anchor]!, pts[j]!)) { next = j; break; }
    }
    out.push(pts[next]!);
    anchor = next;
  }
  return out;
}
