/**
 * 街面 kit 编译器（组件化第一步，2026-11-24）。
 *
 * 目标：**每一栋临街楼**的每一条临街边，都由模块拼出"店面层"——玻璃橱窗、雨棚、
 * 招牌、卷帘门、转角柱。不是逐栋手工建模，而是"按边选模块、按 hash 选变体"。
 *
 * 与现有层的关系：
 * - `groundBandGeometry()` 是 4.5m 高的整条玻璃带（每栋一条）；本层是**立面贴附的店面模块**
 *   （0.3–3.8m，突出墙面 0.05–1.2m），两者叠加读作"底商"而不是"玻璃围裙"。
 * - 只在 LOD0 建（瓦片模式随片挂/拆）；不碰撞（贴合外墙，碰撞仍是立面墙）。
 * - 模块几何全部走 `mesh-builder`（顶点色 0–255 字节 + `builderGeometry`），整城/整片合并 1 个 mesh。
 */
import type * as THREE from 'three';
import type { CityBuilding, CityData, CityRoad, Point2 } from './data';
import { builderGeometry, emptyGeometry, pushQuad, pushOrientedBox, type RoofBuilder } from './mesh-builder';
import { GROUND, buildMassingContext, facadeBay, groundPlan, type MassingContext, type StreetPlan } from './massing';
import { stableHash } from './materials';

export const STREETFRONT = {
  /** 店面模块的竖向范围（相对地面，米）。 */
  bottom: 0.3,
  top: 3.8,
  /** 招牌带高度与出挑（米）。 */
  signHeight: 0.55,
  signDepth: 0.18,
  /** 雨棚出挑深度与高度（米）。 */
  awningDepth: 1.1,
  awningY: 3.25,
  /** 转角柱宽（米）。 */
  pilaster: 0.45,
  /** 一条边两端留的余量（米）。 */
  edgeMargin: 1.2,
  /** 只给临街 30m 内的边做。 */
  streetRange: GROUND.streetRange,
  /** 单栋最多做几条边（转角楼两条，其余一条；防止异形楼刷三角）。 */
  maxEdgesPerBuilding: 2,
  /**
   * 整城预算（三角）：超出后按建筑体积从小到大丢弃。
   * 2026-11-24 从 6M 抬到 8M：店面模块从"一块玻璃 + 两根框"（约 32 三角/格）换成
   * 有窗格/卷帘/雨棚/壁柱的完整店铺（约 60 三角/格），全城估算翻倍；而**实际挂到
   * 场景里的**每场景 mesh 仍只有 17–60 万（瓦片只挂 3×3 LOD0），8M 只是病理保护线。
   */
  triangleBudget: 8_000_000,
} as const;

const COLORS = {
  frame: [0.16, 0.17, 0.19] as const,
  /** 玻璃压暗：0.30/0.40/0.46 在顶点色平光下读作"半透明塑料板"，不是玻璃。 */
  glass: [0.065, 0.095, 0.125] as const,
  glassLight: [0.10, 0.145, 0.19] as const,
  /** 店内墙色（3 选 1，按 hash）：整条街同一色会读成"一整条玻璃带"。 */
  interiors: [
    [0.46, 0.34, 0.22],
    [0.30, 0.30, 0.29],
    [0.18, 0.28, 0.30],
  ] as const,
  /** 亮铝窗框：深玻璃 + 亮框才有"分格"，否则整排糊成一块。 */
  aluminum: [0.52, 0.53, 0.52] as const,
  awning: [0.44, 0.20, 0.17] as const,
  sign: [0.80, 0.62, 0.32] as const,
  shutter: [0.21, 0.22, 0.24] as const,
  shutterRib: [0.15, 0.16, 0.18] as const,
  stone: [0.17, 0.17, 0.18] as const,
  fascia: [0.33, 0.31, 0.28] as const,
};

export interface StreetfrontStats {
  /** 有店面模块的楼数 / 临街楼数 / 覆盖率。 */
  buildings: number;
  frontage: number;
  coverage: number;
  bays: number;
  awnings: number;
  signs: number;
  triangles: number;
}

/** 每条边的中点与朝向（世界米制）。 */
interface EdgeInfo {
  a: Point2;
  b: Point2;
  length: number;
  nx: number;
  nz: number;
  /** 到最近道路距离（≤streetRange 才算临街）。 */
  roadDistance: number;
}

function signedArea(ring: readonly Point2[]): number {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x0, z0] = ring[i]!;
    const [x1, z1] = ring[(i + 1) % ring.length]!;
    area += x0 * z1 - x1 * z0;
  }
  return area / 2;
}

function polygonArea(rings: readonly Point2[][]): number {
  const outer = Math.abs(signedArea(rings[0] ?? []));
  const holes = rings.slice(1).reduce((sum, ring) => sum + Math.abs(signedArea(ring)), 0);
  return outer - holes;
}

/** 道路线段网格：50m 格子，用于"这条边 30m 内有没有路"。 */
class RoadGrid {
  private readonly cells = new Map<string, { a: Point2; b: Point2 }[]>();

  constructor(roads: readonly CityRoad[]) {
    for (const road of roads) {
      for (let i = 0; i < road.points.length - 1; i++) {
        const a = road.points[i]!, b = road.points[i + 1]!;
        const midX = (a[0] + b[0]) / 2, midZ = (a[1] + b[1]) / 2;
        const key = `${Math.floor(midX / 50)}|${Math.floor(midZ / 50)}`;
        const list = this.cells.get(key) ?? [];
        list.push({ a, b });
        this.cells.set(key, list);
        // 线段跨格时把相邻格也登记（近似即可：只用于 30m 邻域查询）
        const dx = Math.floor(Math.abs(b[0] - a[0]) / 50), dz = Math.floor(Math.abs(b[1] - a[1]) / 50);
        for (let ix = -dx; ix <= dx; ix++) {
          for (let iz = -dz; iz <= dz; iz++) {
            if (ix === 0 && iz === 0) continue;
            const k = `${Math.floor(midX / 50) + ix}|${Math.floor(midZ / 50) + iz}`;
            const arr = this.cells.get(k) ?? [];
            arr.push({ a, b });
            this.cells.set(k, arr);
          }
        }
      }
    }
  }

  distance(x: number, z: number): number {
    const cx = Math.floor(x / 50), cz = Math.floor(z / 50);
    let best = Infinity;
    for (let ix = -1; ix <= 1; ix++) {
      for (let iz = -1; iz <= 1; iz++) {
        for (const { a, b } of this.cells.get(`${cx + ix}|${cz + iz}`) ?? []) {
          const dx = b[0] - a[0], dz = b[1] - a[1];
          const lengthSquared = dx * dx + dz * dz;
          const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / lengthSquared));
          const distance = Math.hypot(x - (a[0] + t * dx), z - (a[1] + t * dz));
          if (distance < best) best = distance;
        }
      }
    }
    return best;
  }
}

function edgesFacingRoads(building: CityBuilding, grid: RoadGrid, street: StreetPlan): EdgeInfo[] {
  const ring = building.rings[0];
  if (!ring || ring.length < 3) return [];
  const sign = signedArea(ring) > 0 ? -1 : 1;
  // 质心：用面积质心（不是顶点均值），保证"外墙法线朝外"的符号判断稳。
  let cx = 0, cz = 0;
  for (const [x, z] of ring) { cx += x; cz += z; }
  cx /= ring.length; cz /= ring.length;
  const edges: EdgeInfo[] = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
    const dx = b[0] - a[0], dz = b[1] - a[1];
    const length = Math.hypot(dx, dz);
    if (length < 3) continue;
    const mx = (a[0] + b[0]) / 2, mz = (a[1] + b[1]) / 2;
    const roadDistance = grid.distance(mx, mz);
    if (roadDistance > STREETFRONT.streetRange) continue;
    let nx = sign * dz / length, nz = -sign * dx / length;
    // 绕序在不同数据里可能相反：用"边中点 - 质心"校正，保证法线永远朝外。
    if ((mx - cx) * nx + (mz - cz) * nz < 0) { nx = -nx; nz = -nz; }
    // 优先保证"最近的那条边"一定在（street.edge），其余按距离补到上限。
    edges.push({ a, b, length, nx, nz, roadDistance });
  }
  edges.sort((left, right) => {
    if (street.edge >= 0) {
      const leftEdge = ring[street.edge];
      if (leftEdge === left.a && ring[(street.edge + 1) % ring.length] === left.b) return -1;
    }
    return left.roadDistance - right.roadDistance;
  });
  return edges.slice(0, STREETFRONT.maxEdgesPerBuilding);
}

/** 把一条边按 bay 切成若干店面模块；返回新增三角数。 */
function addFrontage(out: RoofBuilder, building: CityBuilding, edge: EdgeInfo,
  entrance: { edge: number; width: number } | null, edgeIndex: number, stats: StreetfrontStats): void {
  const { a, b, length, nx, nz } = edge;
  const ux = (b[0] - a[0]) / length, uz = (b[1] - a[1]) / length;
  // 店面 bay 与幕墙 bay 分开：mall 的 6–9m 幕墙节奏套到店面上就是"一整块巨幅玻璃"。
  // 店面按 2.8–4.4m 切，窗宽不超过 4.4m（人眼尺度的店铺开间）。
  const bay = Math.max(2.8, Math.min(4.4, facadeBay(building) * 0.62));
  const usable = length - STREETFRONT.edgeMargin * 2;
  if (usable < 0.6) return;
  const bayWidth = Math.min(bay, usable);
  const count = Math.max(1, Math.floor(usable / bayWidth));
  const start = STREETFRONT.edgeMargin;
  const entranceMid = entrance ? usable / 2 + STREETFRONT.edgeMargin : -1;
  const entranceHalf = entrance ? entrance.width / 2 : 0;
  const base = stableHash(`${building.id}#sf${edgeIndex}`);
  const bottom = STREETFRONT.bottom, top = STREETFRONT.top;
  // 店面竖向分层（米，相对地面）。**必须传"中心高度"**：pushOrientedBox() 按中心 ± height/2 展开
  // （转角柱那里早就是这么写的 `(bottom+top)/2`）。以前招牌/檐口/店间壁柱/踢脚/卷帘/门框/雨棚垂板
  // 都把中心误传成 0，结果整城街面 28% 的顶点落到 y<0（minY=-1.75）：招牌（高 0.55）实际挂在
  // y∈[-0.275,0.275]，近景根本看不到店招——这正是"首层带/店招辨识度差"的真因。2026-12-15 D2 修正。
  // 层次：踢脚 0.3–0.62 / 玻璃 0.66–2.92 / 招牌 2.85–3.4 / 檐口 3.4–3.62。
  const baseY = 0.46;                     // 踢脚中心（0.3–0.62）
  const signY = 3.125;                    // 招牌中心（2.85–3.4，紧贴檐口下沿）
  const corniceY = 3.51;                  // 檐口中心（3.4–3.62）
  const pilasterY = (bottom + top) / 2;   // 店间壁柱中心（0.3–3.8）
  const p = (t: number, d: number, y: number): [number, number, number] => [
    a[0] + ux * t + nx * d, y, a[1] + uz * t + nz * d,
  ];
  const glassColor = (base + edgeIndex * 131) % 3 === 0 ? COLORS.glassLight : COLORS.glass;
  const before = out.positions.length;
  let emitted = 0;
  for (let index = 0; index < count; index++) {
    const from = start + index * bayWidth;
    const to = Math.min(start + usable, from + bayWidth);
    const mid = (from + to) / 2;
    // 入口门洞所在边：门洞段交给 groundBand 的凹进，这里跳过。
    if (entranceMid > 0 && Math.abs(mid - entranceMid) < entranceHalf) continue;
    // 6 选 1：门/雨棚/卷帘各占 1 格，其余 3 格是普通橱窗——整条街不该一半是拉下的卷帘。
    const variant = (base + index * 2654435761) % 6;
    const width = to - from;
    if (width < 1.2) continue;

    // ── 基座：0.3–0.62m 的深色石材踢脚（让玻璃"落地"而不是贴纸）──
    pushOrientedBox(out, ...p(mid, 0.10, baseY) as [number, number, number], ux, uz,
      width, 0.16, 0.32, COLORS.stone);

    // ── 玻璃：内凹 0.14m（窗洞进深），竖向分格 ≤2.6m ──
    const panes = Math.max(1, Math.round(width / 2.0));
    const paneWidth = width / panes;
    for (let pane = 0; pane < panes; pane++) {
      const paneFrom = from + pane * paneWidth + 0.06;
      const paneTo = from + (pane + 1) * paneWidth - 0.06;
      const paneColor = pane % 2 === 0 ? glassColor : COLORS.glassLight;
      pushQuad(out, ...p(paneFrom, 0.14, 0.66), ...p(paneTo, 0.14, 0.66),
        ...p(paneTo, 0.14, 2.92), ...p(paneFrom, 0.14, 2.92), nx, 0, nz, paneColor);
    }
    // 竖框：两端 + 每个分格线。窗框是 0.13m 宽的薄条，用**朝街单面**（2 三角/根）
    // 而不是实心盒子（12 三角/根）：南山 7.8k 条临街边，这一项就差 40 万三角。
    const jambs = new Set<number>();
    for (let k = 0; k <= panes; k++) jambs.add(from + k * paneWidth);
    for (const t of jambs) {
      pushQuad(out, ...p(t - 0.065, 0.16, 0.66), ...p(t + 0.065, 0.16, 0.66),
        ...p(t + 0.065, 0.16, 2.94), ...p(t - 0.065, 0.16, 2.94), nx, 0, nz, COLORS.aluminum);
    }
    // 横梁：窗台 / 2.3m 横档 / 窗楣（同样用薄片）
    for (const y of [0.68, 2.3, 2.94]) {
      pushQuad(out, ...p(from, 0.16, y - 0.05), ...p(to, 0.16, y - 0.05),
        ...p(to, 0.16, y + 0.05), ...p(from, 0.16, y + 0.05), nx, 0, nz, COLORS.aluminum);
    }
    // 店内内衬：玻璃背后 0.06m（只有橱窗/门，不挂卷帘），每格换色
    if (variant !== 3) {
      const interior = COLORS.interiors[(base + index * 7) % COLORS.interiors.length]!;
      pushQuad(out, ...p(from + 0.1, 0.06, 0.4), ...p(to - 0.1, 0.06, 0.4),
        ...p(to - 0.1, 0.06, 2.42), ...p(from + 0.1, 0.06, 2.42), nx, 0, nz, interior);
    }

    // ── 变体 0：入口（门框 + 门扇 + 台阶），其余保持橱窗 ──
    if (variant === 0 && width >= 2.2) {
      const half = Math.min(0.62, width * 0.18);
      const doorMid = mid;
      for (const t of [doorMid - half, doorMid + half]) {
        pushOrientedBox(out, ...p(t, 0.18, 1.45) as [number, number, number], ux, uz,
          0.14, 0.16, 2.3, COLORS.frame);
      }
      pushOrientedBox(out, ...p(doorMid, 0.18, 2.55) as [number, number, number], ux, uz,
        half * 2, 0.16, 0.10, COLORS.frame);
      pushQuad(out, ...p(doorMid - half + 0.07, 0.06, 0.34), ...p(doorMid + half - 0.07, 0.06, 0.34),
        ...p(doorMid + half - 0.07, 0.06, 2.42), ...p(doorMid - half + 0.07, 0.06, 2.42),
        nx, 0, nz, COLORS.glass);
      // 门前台阶（只出 0.5m，不碰撞）
      pushOrientedBox(out, ...p(doorMid, 0.34, 0.035) as [number, number, number], ux, uz,
        half * 2 + 0.5, 0.55, 0.07, COLORS.stone);
    }

    if (variant === 1 && width >= 2.6) {
      // 雨棚：斜挑 0.95m + 前檐垂板。宽度比窗洞小 0.5m，避免整条街连成一条布。
      const aw = width - 0.5;
      const frontY = 2.78;
      pushQuad(out, ...p(from + 0.25, 0.06, 3.0), ...p(to - 0.25, 0.06, 3.0),
        ...p(to - 0.25, 0.01 + 0.95, frontY), ...p(from + 0.25, 0.01 + 0.95, frontY), 0, 1, 0, COLORS.awning);
      pushOrientedBox(out, ...p(mid, 0.01 + 0.95, frontY) as [number, number, number], ux, uz,
        aw, 0.06, 0.18, COLORS.awning);
      stats.awnings += 1;
    }

    if (variant === 3) {
      // 卷帘门：卷帘盒 + 密集横向压条 + 两侧导轨；比橱窗窄 0.8m，不再连成一条围挡。
      const panelWidth = width - 0.8;
      const panelHeight = 2.1;
      pushOrientedBox(out, ...p(mid, 0.12, 1.15) as [number, number, number], ux, uz,
        panelWidth, 0.08, panelHeight, COLORS.shutter);
      const ribs = 8;
      for (let rib = 0; rib < ribs; rib++) {
        const y = 0.45 + (rib / (ribs - 1)) * (panelHeight - 0.35);
        pushOrientedBox(out, ...p(mid, 0.17, y) as [number, number, number], ux, uz,
          panelWidth - 0.06, 0.035, 0.035, COLORS.shutterRib);
      }
      pushOrientedBox(out, ...p(mid, 0.14, 2.62) as [number, number, number], ux, uz,
        panelWidth + 0.16, 0.16, 0.26, COLORS.frame);
      for (const t of [from + 0.34, to - 0.34]) {
        pushOrientedBox(out, ...p(t, 0.13, 1.325) as [number, number, number], ux, uz,
          0.06, 0.13, panelHeight + 0.35, COLORS.frame);
      }
    }

    // ── 店招：每 2 格一块（宽度跟格走，窄招牌是"分店"的最强信号）──
    if (index % 2 === 0 && width >= 2.0) {
      const signWidth = Math.min(width - 0.8, 2.7);
      pushOrientedBox(out, ...p(mid, STREETFRONT.signDepth / 2 + 0.05, signY) as [number, number, number], ux, uz,
        signWidth, STREETFRONT.signDepth, STREETFRONT.signHeight, COLORS.sign);
      // 招牌底板压一圈深色边框：只是同色系偏暗，不增加独立材质。
      stats.signs += 1;
    }
    // 店铺之间的石材壁柱（不是细窗框）：把"一整条玻璃带"切成一家家店。
    pushOrientedBox(out, ...p(to - 0.15, 0.11, pilasterY) as [number, number, number], ux, uz,
      0.30, 0.24, top - bottom, COLORS.fascia);

    stats.bays += 1;
    emitted += 1;
  }
  if (!emitted) {
    // 整条边都被门洞占掉（或极短）：补一个最小店面（玻璃 + 两根框 + 招牌），
    // 保证"每一栋临街楼都有街面"，而不是覆盖率 91%。
    const from = start + Math.max(0, (usable - 2.4) / 2);
    const to = Math.min(start + usable, from + Math.max(2.4, Math.min(usable, 4)));
    const mid = (from + to) / 2;
    pushQuad(out, ...p(from, 0.14, 0.66), ...p(to, 0.14, 0.66),
      ...p(to, 0.14, 2.92), ...p(from, 0.14, 2.92), nx, 0, nz, COLORS.glass);
    for (const t of [from, to]) {
      pushOrientedBox(out, ...p(t, 0.1, 1.75) as [number, number, number], ux, uz,
        0.12, 0.14, 2.4, COLORS.frame);
    }
    pushOrientedBox(out, ...p(mid, 0.1, baseY) as [number, number, number], ux, uz,
      to - from, 0.16, 0.32, COLORS.stone);
    const fbSign = p(mid, STREETFRONT.signDepth / 2 + 0.05, 0);
    pushOrientedBox(out, fbSign[0], signY, fbSign[2], ux, uz,
      Math.min(to - from - 0.4, 3.2), STREETFRONT.signDepth, STREETFRONT.signHeight, COLORS.sign);
    stats.bays += 1;
    stats.signs += 1;
  }
  // 转角柱：两端各一根（0.42m 宽、外凸 0.3m）
  for (const t of [0, length]) {
    const x = a[0] + ux * t + nx * 0.12, z = a[1] + uz * t + nz * 0.12;
    pushOrientedBox(out, x, (bottom + top) / 2, z, ux, uz,
      STREETFRONT.pilaster, STREETFRONT.pilaster + 0.24, top - bottom, COLORS.fascia);
  }
  // 檐口：整条边一道 3.4–3.62m 的深色横带（把各格店招收进同一条街的"上沿"）
  pushOrientedBox(out, ...p(length / 2, 0.12, corniceY) as [number, number, number], ux, uz,
    length, 0.3, 0.22, COLORS.fascia);
  stats.triangles += Math.round((out.positions.length - before) / 9);
}

/**
 * 整城街面 kit 几何。只对临街 & 够大的楼生成；超出预算时从最小的楼开始丢。
 */
export function streetfrontGeometry(data: CityData, context?: MassingContext, exclude?: ReadonlySet<string>): THREE.BufferGeometry {
  const grid = new RoadGrid(data.roads);
  const ctx = context ?? buildMassingContext(data.buildings, data.roads);
  const candidates = data.buildings
    .filter(building => building.height >= GROUND.minBandHeight && polygonArea(building.rings) >= GROUND.minBandArea)
    .filter(building => !exclude?.has(building.id))
    .map(building => ({ building, area: polygonArea(building.rings) }))
    .sort((left, right) => right.area - left.area);

  const out: RoofBuilder = { positions: [], normals: [], colors: [] };
  const stats: StreetfrontStats = { buildings: 0, frontage: 0, coverage: 0, bays: 0, awnings: 0, signs: 0, triangles: 0 };
  for (const { building } of candidates) {
    if (stats.triangles > STREETFRONT.triangleBudget) break;
    const street = ctx.street(building);
    const plan = groundPlan(building, street);
    const entrance = plan.entrance ? { edge: plan.entrance.edge, width: plan.entrance.width } : null;
    const edges = edgesFacingRoads(building, grid, street);
    if (!edges.length) continue;
    stats.frontage += 1;
    const before = stats.triangles;
    edges.forEach((edge, index) => addFrontage(out, building, edge, entrance, index, stats));
    if (stats.triangles > before) stats.buildings += 1;
  }
  stats.coverage = stats.frontage ? stats.buildings / stats.frontage : 0;
  const geometry = out.positions.length ? builderGeometry(out) : emptyGeometry();
  (geometry.userData as { streetfront?: StreetfrontStats }).streetfront = stats;
  return geometry;
}

/**
 * 店面摆放表（GLB kit 通道用）：与 `streetfrontGeometry()` 同一套边/格判定，
 * 只输出"每一格在哪里、朝哪、多宽"。
 *
 * 为什么不复用 `addFrontage()` 内部循环：那条循环直接把三角写进 builder，
 * 出不了数据。这里保持同样的取舍（临街 30m、每栋最多 2 条边、边两端留 1.2m、
 * 入口段跳过、min-store 兜底），改规则时**两边一起改**（有单测锁确定性）。
 */
export interface ShopPlacement {
  x: number;
  y: number;
  z: number;
  /** 模块正面朝 -Z；绕 Y 旋转到临街外法线。 */
  yaw: number;
  width: number;
  hash: number;
  /** T-130：这间店挂在哪栋楼上；只给外卖点选宿主用，几何/实例化忽略。 */
  buildingId?: string;
}

export function streetfrontPlacements(data: CityData, context?: MassingContext, exclude?: ReadonlySet<string>): ShopPlacement[] {
  const grid = new RoadGrid(data.roads);
  const ctx = context ?? buildMassingContext(data.buildings, data.roads);
  const placements: ShopPlacement[] = [];
  const candidates = data.buildings
    .filter(building => building.height >= GROUND.minBandHeight && polygonArea(building.rings) >= GROUND.minBandArea)
    .filter(building => !exclude?.has(building.id))
    .sort((left, right) => polygonArea(right.rings) - polygonArea(left.rings));
  for (const building of candidates) {
    const street = ctx.street(building);
    const plan = groundPlan(building, street);
    const entrance = plan.entrance ? { edge: plan.entrance.edge, width: plan.entrance.width } : null;
    const edges = edgesFacingRoads(building, grid, street);
    edges.forEach((edge, edgeIndex) => {
      const { a, b, length, nx, nz } = edge;
      const ux = (b[0] - a[0]) / length, uz = (b[1] - a[1]) / length;
      const bay = Math.max(2.8, Math.min(4.4, facadeBay(building) * 0.62));
      const usable = length - STREETFRONT.edgeMargin * 2;
      if (usable < 0.6) return;
      const bayWidth = Math.min(bay, usable);
      const count = Math.max(1, Math.floor(usable / bayWidth));
      const start = STREETFRONT.edgeMargin;
      const entranceMid = entrance ? usable / 2 + STREETFRONT.edgeMargin : -1;
      const entranceHalf = entrance ? entrance.width / 2 : 0;
      // 模块正面 -Z → 旋转后前向 = (-sin yaw, -cos yaw)，令其等于外法线。
      const yaw = Math.atan2(-nx, -nz);
      let emitted = 0;
      for (let index = 0; index < count; index++) {
        const from = start + index * bayWidth;
        const to = Math.min(start + usable, from + bayWidth);
        const mid = (from + to) / 2;
        if (entranceMid > 0 && Math.abs(mid - entranceMid) < entranceHalf) continue;
        pushPlacement(placements, building, a, ux, uz, nx, nz, mid, to - from, edgeIndex, index, yaw);
        emitted += 1;
      }
      if (!emitted) {
        const from = start + Math.max(0, (usable - 2.4) / 2);
        const to = Math.min(start + usable, from + Math.max(2.4, Math.min(usable, 4)));
        pushPlacement(placements, building, a, ux, uz, nx, nz, (from + to) / 2, to - from, edgeIndex, 0, yaw);
      }
    });
  }
  return placements;
}

function pushPlacement(placements: ShopPlacement[], building: CityBuilding, a: Point2,
  ux: number, uz: number, nx: number, nz: number, t: number, width: number,
  edgeIndex: number, index: number, yaw: number): void {
  if (width < 1.2) return;
  placements.push({
    x: a[0] + ux * t + nx * 0.14,
    y: STREETFRONT.bottom,
    z: a[1] + uz * t + nz * 0.14,
    yaw,
    width,
    hash: stableHash(`${building.id}#sf${edgeIndex}#${index}`),
    buildingId: building.id,
  });
}

/** 覆盖统计（验收脚本用）：只算"临街且够大"的楼。 */
export function streetfrontStats(data: CityData, context?: MassingContext): StreetfrontStats {
  const geometry = streetfrontGeometry(data, context);
  const stats = (geometry.userData as { streetfront?: StreetfrontStats }).streetfront;
  geometry.dispose();
  return stats ?? { buildings: 0, frontage: 0, coverage: 0, bays: 0, awnings: 0, signs: 0, triangles: 0 };
}
