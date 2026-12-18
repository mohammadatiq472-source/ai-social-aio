/**
 * 沿道路的航点路线（v3.5）：雷达与"手机地图 App"共用。
 *
 * 为什么不用直线：GTA 的路线是一条条街折出来的；直线会横穿平安金融中心。
 * 这里在**预烘雷达地图**（`assets/city/nav/*.json`）的道路折线上建图：
 * 顶点量化到 0.5m 去重 → 相邻点连边（权重按"长度 × 道路等级系数"）→ Dijkstra。
 * 数据规模：南山 ~4100 条折线、~6 万个顶点；一次查询几十毫秒，只在设航点/走远 25m 时算。
 *
 * 只依赖纯数据，便于单测（不碰 canvas / DOM）。
 */

export interface RoutePoint { x: number; z: number }
export interface RouteResult {
  /** 起点→终点（含两端吸附点）。 */
  points: RoutePoint[];
  /** 折线总长（米）。 */
  length: number;
  /** 实际吸附到路网的两端（可能离请求点几十米）。 */
  from: RoutePoint;
  to: RoutePoint;
}

interface Edge { to: number; cost: number; distance: number }

export class RoadGraph {
  private readonly xs: number[] = [];
  private readonly zs: number[] = [];
  private readonly adjacency: Edge[][] = [];
  private readonly keyToIndex = new Map<string, number>();

  /**
   * 交叉口桥接半径（米）：OSM 里两条路"十字交叉"往往没有共享顶点（各画各的），
   * 只按坐标相同连边会让整张图断成一条条孤岛（实测福田 716 条路能一条都走不通）。
   * 建图后把 10m 内的顶点两两相连（代价略罚），走路导航不需要严格的"路口拓扑"。
   */
  private static readonly BRIDGE_RADIUS = 10;

  constructor(roads: readonly number[][], bridgeRadius = RoadGraph.BRIDGE_RADIUS) {
    for (const road of roads) {
      if (road.length < 5) continue;
      const width = Math.max(4, road[0] ?? 8);
      // 主干道便宜一点（GTA 的路线也偏好大路），系数 0.75–1.0。
      const grade = Math.max(0.75, Math.min(1, 8 / width));
      let previous = -1;
      for (let index = 1; index + 1 < road.length; index += 2) {
        const node = this.node(road[index]!, road[index + 1]!);
        if (previous >= 0 && previous !== node) {
          const distance = Math.hypot(this.xs[node]! - this.xs[previous]!, this.zs[node]! - this.zs[previous]!);
          if (distance > 0.01) {
            const cost = distance * grade;
            this.adjacency[previous]!.push({ to: node, cost, distance });
            this.adjacency[node]!.push({ to: previous, cost, distance });
          }
        }
        previous = node;
      }
    }
    if (bridgeRadius > 0) this.bridgeJunctions(bridgeRadius);
  }

  /** 空间哈希（16m 格）把近邻顶点互连，补上 OSM 十字路口缺的共享顶点。 */
  private bridgeJunctions(radius: number): void {
    const cell = 16;
    const grid = new Map<string, number[]>();
    for (let index = 0; index < this.xs.length; index++) {
      const key = `${Math.floor(this.xs[index]! / cell)}|${Math.floor(this.zs[index]! / cell)}`;
      const list = grid.get(key) ?? [];
      list.push(index);
      grid.set(key, list);
    }
    const linked = new Set<string>();
    for (const [key, nodes] of grid) {
      const [cx, cz] = key.split('|').map(Number) as [number, number];
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          const other = grid.get(`${cx + dx}|${cz + dz}`);
          if (!other) continue;
          for (const a of nodes) {
            for (const b of other) {
              if (a === b) continue;
              const distance = Math.hypot(this.xs[a]! - this.xs[b]!, this.zs[a]! - this.zs[b]!);
              if (distance > radius) continue;
              const pair = a < b ? `${a}|${b}` : `${b}|${a}`;
              if (linked.has(pair)) continue;
              linked.add(pair);
              const cost = distance * 1.6;
              this.adjacency[a]!.push({ to: b, cost, distance });
              this.adjacency[b]!.push({ to: a, cost, distance });
            }
          }
        }
      }
    }
  }

  get size(): number { return this.xs.length; }

  private node(x: number, z: number): number {
    const rx = Math.round(x * 2) / 2, rz = Math.round(z * 2) / 2;
    const key = `${rx}|${rz}`;
    let index = this.keyToIndex.get(key);
    if (index === undefined) {
      index = this.xs.length;
      this.xs.push(rx);
      this.zs.push(rz);
      this.adjacency.push([]);
      this.keyToIndex.set(key, index);
    }
    return index;
  }

  /** 最近的图顶点（线性扫；6 万点 × 两次，几十毫秒级）。 */
  nearest(x: number, z: number): number {
    let best = -1, bestDistance = Infinity;
    for (let index = 0; index < this.xs.length; index++) {
      const dx = this.xs[index]! - x, dz = this.zs[index]! - z;
      const distance = dx * dx + dz * dz;
      if (distance < bestDistance) { bestDistance = distance; best = index; }
    }
    return best;
  }

  point(index: number): RoutePoint { return { x: this.xs[index]!, z: this.zs[index]! }; }

  /** 最短路径（Dijkstra + 二叉堆）。`null` = 起终点不连通（跨海/断网数据）。 */
  route(fromX: number, fromZ: number, toX: number, toZ: number): RouteResult | null {
    if (!this.xs.length) return null;
    const start = this.nearest(fromX, fromZ);
    const goal = this.nearest(toX, toZ);
    const count = this.xs.length;
    const distances = new Float64Array(count).fill(Infinity);
    const previous = new Int32Array(count).fill(-1);
    const visited = new Uint8Array(count);
    distances[start] = 0;
    const heap = new MinHeap();
    heap.push(start, 0);
    while (heap.size) {
      const [node, cost] = heap.pop()!;
      if (visited[node]) continue;
      visited[node] = 1;
      if (node === goal) break;
      for (const edge of this.adjacency[node]!) {
        if (visited[edge.to]) continue;
        const next = cost + edge.cost;
        if (next < distances[edge.to]!) {
          distances[edge.to] = next;
          previous[edge.to] = node;
          heap.push(edge.to, next);
        }
      }
    }
    if (!Number.isFinite(distances[goal]!)) return null;
    const chain: number[] = [];
    for (let node = goal; node >= 0; node = previous[node]!) {
      chain.push(node);
      if (node === start) break;
    }
    chain.reverse();
    const points: RoutePoint[] = [{ x: fromX, z: fromZ }, ...chain.map(node => this.point(node)), { x: toX, z: toZ }];
    let length = 0;
    for (let index = 1; index < points.length; index++) {
      length += Math.hypot(points[index]!.x - points[index - 1]!.x, points[index]!.z - points[index - 1]!.z);
    }
    return { points, length, from: this.point(start), to: this.point(goal) };
  }
}

class MinHeap {
  private readonly nodes: number[] = [];
  private readonly costs: number[] = [];

  get size(): number { return this.nodes.length; }

  push(node: number, cost: number): void {
    this.nodes.push(node);
    this.costs.push(cost);
    let index = this.nodes.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.costs[parent]! <= this.costs[index]!) break;
      this.swap(index, parent);
      index = parent;
    }
  }

  pop(): [number, number] | null {
    if (!this.nodes.length) return null;
    const node = this.nodes[0]!, cost = this.costs[0]!;
    const lastNode = this.nodes.pop()!, lastCost = this.costs.pop()!;
    if (this.nodes.length) {
      this.nodes[0] = lastNode;
      this.costs[0] = lastCost;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1, right = left + 1;
        let smallest = index;
        if (left < this.nodes.length && this.costs[left]! < this.costs[smallest]!) smallest = left;
        if (right < this.nodes.length && this.costs[right]! < this.costs[smallest]!) smallest = right;
        if (smallest === index) break;
        this.swap(index, smallest);
        index = smallest;
      }
    }
    return [node, cost];
  }

  private swap(left: number, right: number): void {
    [this.nodes[left], this.nodes[right]] = [this.nodes[right]!, this.nodes[left]!];
    [this.costs[left], this.costs[right]] = [this.costs[right]!, this.costs[left]!];
  }
}