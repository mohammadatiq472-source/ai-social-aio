/**
 * 山地景区设施：步道 / 石阶 / 护栏 / 峰标 / 观景台 / 亭子 / 解说牌。
 *
 * ## 为什么单独一个文件
 *
 * 景区设施的数据（`facilities.json`）由 `world/tools/terrain/place_features.py` 生成，
 * 里面**已经算好了每个点的世界坐标 y**（按地形双线性采样，与
 * `terrain.ts#sampleTerrainHeight()` 同一个公式）。这个文件只做"数据 → 三角面"，
 * 不重新采样地形——那样路和地形会各算一次，误差累积后石阶浮空或陷进山里。
 *
 * 为什么是独立文件而不是塞进 `tiles.ts`：`tiles.ts` 是公共脊柱（Lead 独占），
 * 而这个能力只服务山地场景。独立文件 + 一个显式入口，脊柱只需一行调用。
 *
 * ## 关键约束
 *
 * 1. **贴地来自数据**：`points[i].y` 就是地形高度，这里直接抬 `LIFT_M` 压在地面上。
 *    不做"取最近顶点"或"运行时采样"——数据侧已经算好，这里只信它。
 * 2. **石阶不是整条路**：`stepsCoverage` 说这条路有多少比例是台阶（见
 *    `place_features.py` 的说明）。陡段出真实踏板（每级 0.15 × 0.3m），
 *    缓段铺平面带。整条都做成台阶会在缓处变成"假楼梯"。
 * 3. **纯视觉，不进碰撞**：步道是视觉引导线，玩家脚下仍然是地形 trimesh。
 *    这与城市里"人行道不进碰撞"是同一个取舍（`SIDEWALK_HEIGHT` 的注释）。
 * 4. **合并成少数 mesh**：一条 4km 的步道有上千个点，每条一个 mesh 会有上千 draw call。
 *    按类别（台阶 / 平路 / 护栏 / 设施）合并。
 */
import * as THREE from 'three';

/** 步道压在地面上的抬升（米）：够躲开地形三角面的精度误差，又不至于浮空。 */
export const TRAIL_LIFT_M = 0.06;
/** 护栏相对路面的高度与立柱间距。 */
export const RAIL_HEIGHT_M = 0.9;
export const RAIL_POST_SPACING_M = 4;
/** 石阶规格（与 `place_features.py` 一致，来自 Lead 给定值）。 */
export const STEP_RISE_M = 0.15;
export const STEP_TREAD_M = 0.3;

/**
 * 每片石阶的**级数预算**。
 *
 * 为什么需要（2026-12-08 实测）：梧桐山有 236 条石阶路，按真实规格
 * （每级 0.3m 踏面、0.15m 抬升）逐级生成是 **418,348 三角**，
 * 单场景设施合计 628,745 三角，超 40 万预算 57%。
 *
 * 真实登山道的台阶本来就有几万级（梧桐山好汉坡就有 1,000+ 级），
 * 但游戏里不需要每一级都是独立三角面——超过这个预算后，
 * 后面的石阶路退化成**平滑坡面**（仍有铺装带与护栏，只是不出踏板）。
 * 视觉差别在 100m 外几乎看不出（0.15m 高的踏板在 100m 处只有 0.09° 视角）。
 */
export const STEP_TRIANGLE_BUDGET = 120_000;

/** 一条路最多画多少级台阶（防止单条超长石阶吃掉整个预算）。 */
export const STEP_LEVELS_PER_TRAIL = 1_200;

/** 顶点色：步道按类型分带（与地形的绿/褐拉开对比，但不刺眼）。 */
const TRAIL_COLORS: Record<string, readonly [number, number, number]> = {
  steps: [0.62, 0.56, 0.48],     // 石阶：浅石灰
  path: [0.52, 0.44, 0.32],      // 山路：土黄
  footway: [0.58, 0.55, 0.46],   // 步道：浅灰
  track: [0.45, 0.40, 0.30],     // 土路：深土
};
const RAIL_COLOR: readonly [number, number, number] = [0.40, 0.42, 0.38];
const PEAK_COLOR: readonly [number, number, number] = [0.80, 0.30, 0.24];
const SHELTER_COLOR: readonly [number, number, number] = [0.55, 0.38, 0.26];
const VIEWPOINT_COLOR: readonly [number, number, number] = [0.55, 0.58, 0.60];
const SIGN_COLOR: readonly [number, number, number] = [0.30, 0.38, 0.30];

/** 一条贴地折线（世界坐标，y 已是地形高度）。 */
export interface FacilityTrailPoint {
  x: number; y: number; z: number;
}

/**
 * 地形高度采样器（可选）。
 *
 * 生产环境传 `sampleTerrainHeight` 的绑定版本：
 * `(x, z) => sampleTerrainHeight(terrain, x, z)`。
 *
 * **为什么需要它**（尽管数据里已经有 y）：数据里的 y 只是**中心线**高度。
 * 路面有宽度（1.4–2.2m），边缘横向偏出 ±1.1m；在 30° 横坡上
 * 地形在这 1.1m 内就抬升 0.64m。只用中心线高度会让上坡侧地形穿出路面、
 * 下坡侧路面浮空（验收实测陷进地形 0.58m）。
 *
 * 不传时退回"整条带用中心线高度"的旧行为（平地场景无差别）。
 */
export type TerrainSampler = (x: number, z: number) => number | null;

/** 与 `place_features.py` 输出的 `trails[]` 条目一一对应（只列渲染要用的）。 */
export interface FacilityTrail {
  id: string;
  kind: 'steps' | 'path' | 'footway' | 'track';
  osmKind: string;
  name: string;
  lengthM: number;
  climbM: number;
  gradeDeg: number;
  points: [number, number, number][];
  stepsCount?: number;
  treadM?: number;
  riseM?: number;
  /** 台阶占整条路的比例（0–1）；缺省时按 kind==='steps' 视为整条。 */
  stepsCoverage?: number;
}

/** 设施点（峰/观景台/亭子/解说牌/塔/景点），`y` 已是地形高度。 */
export interface FacilityPoint {
  id: string;
  kind: string;
  name: string;
  x: number; y: number; z: number;
  ele?: number;
}

export interface Facilities {
  scene: string;
  trails: FacilityTrail[];
  peaks: FacilityPoint[];
  viewpoints: FacilityPoint[];
  shelters: FacilityPoint[];
  guideposts: FacilityPoint[];
  towers: FacilityPoint[];
  attractions: FacilityPoint[];
}

/**
 * 生成结果：按类别合并好的几何。空几何不返回（调用方不用判空数组）。
 *
 * ## 为什么只有 4 个几何而不是 7 个
 *
 * 每个几何 = 一个 mesh = 一个 drawCall。单场景 4–8 片 × 7 类 = 28–56 drawCall，
 * 而整座山可能只有 77 条步道 + 5 个峰标——这些设施加起来不到 20 万三角，
 * 却被拆成几十次绘制，是纯粹的浪费。
 *
 * 所以除**材质语义确实不同**的三类外，其余全部并进 `props`：
 * - `paths`：铺装带（平路/缓段），需要「贴地薄带」的读图
 * - `steps`：石阶踏板，需要更亮的颜色与水平踏面
 * - `rails`：护栏，细窄竖直面
 * - `props`：峰标 / 亭子 / 观景台 / 解说牌 / 塔 / 景点，**合并成一个**
 *
 * 三者都用同一个顶点色材质，所以合并后外观完全不变。
 */
export interface FacilityGeometry {
  /** 平路/缓段铺装带（含山路、步道、土路的非台阶部分）。 */
  paths: THREE.BufferGeometry | null;
  /** 石阶踏板（真实台阶几何）。 */
  steps: THREE.BufferGeometry | null;
  /** 护栏（两侧，沿路外扩）。 */
  rails: THREE.BufferGeometry | null;
  /** 峰标 / 亭子 / 观景台 / 解说牌 / 塔 / 景点，合并成一个几何。 */
  props: THREE.BufferGeometry | null;
}

/**
 * 三角总数（预算检查用）。
 *
 * **为什么不放进 `FacilityGeometry`**：`tiles.ts#buildFacilities()` 用
 * `Object.entries(geometry)` 遍历并逐个 `hasVertices()`，一个 number 字段
 * 会在那里抛 `geometry.getAttribute is not a function`（2026-12-08 实测 pageerror）。
 * 接口里只放几何，计数走独立函数。
 */
export function facilityTriangleCount(geometry: FacilityGeometry): number {
  return [geometry.paths, geometry.steps, geometry.rails, geometry.props]
    .reduce((sum, part) => sum + triangleCount(part), 0);
}

type Builder = { positions: number[]; colors: number[] };

function pushTri(
  out: Builder,
  a: [number, number, number],
  b: [number, number, number],
  c: [number, number, number],
  color: readonly [number, number, number],
): void {
  // 逆时针（+Y 朝上）。法线由 computeVertexNormals 算。
  out.positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  for (let i = 0; i < 3; i++) out.colors.push(color[0], color[1], color[2]);
}

function pushQuad(
  out: Builder,
  a: [number, number, number], b: [number, number, number],
  c: [number, number, number], d: [number, number, number],
  color: readonly [number, number, number],
): void {
  pushTri(out, a, b, c, color);
  pushTri(out, a, c, d, color);
}

function finish(out: Builder): THREE.BufferGeometry | null {
  if (!out.positions.length) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(out.positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(out.colors, 3));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

function triangleCount(geometry: THREE.BufferGeometry | null): number {
  if (!geometry) return 0;
  const position = geometry.getAttribute('position');
  return position ? position.count / 3 : 0;
}

/** 路径的水平方向单位向量与左法线。 */
function segmentFrame(
  a: [number, number, number], b: [number, number, number],
): { ux: number; uz: number; nx: number; nz: number; length: number } {
  const dx = b[0] - a[0], dz = b[2] - a[2];
  const length = Math.hypot(dx, dz) || 1;
  const ux = dx / length, uz = dz / length;
  return { ux, uz, nx: -uz, nz: ux, length };
}

/**
 * 铺装带：沿中心线左右各 `halfWidth` 出四边形，**每个顶点用它自己的 y**。
 *
 * 为什么逐顶点用自己的 y 而不是整段用一个高度：山路是斜的，
 * 整段同高会让路面在山坡上"悬空"或"切入"（尤其是 20° 以上的坡）。
 */
/**
 * 铺装带：沿中心线左右各 `halfWidth` 出四边形。
 *
 * ## 为什么边缘顶点必须**重新采样地形**（2026-12-08 实测 bug）
 *
 * 第一版让左右边缘直接用中心线的 y。在平地上看不出问题，
 * 但山路是**横坡**的：路面宽 2.2m，边缘横向偏 1.1m；
 * 30° 坡上地形在这 1.1m 里就抬升了 `1.1 × tan30° = 0.64m`。
 * 结果上坡侧地形从路面里穿出来（像被切进山体），下坡侧路面浮空 0.64m。
 *
 * 验收脚本实测到 `-0.58m`（陷进地形），就是这个问题。
 *
 * 所以：**给了 `terrain` 就按边缘位置真实采样**；没给就退回中心线高度
 * （旧行为，平地场景不受影响）。
 */
function addRibbon(
  out: Builder,
  points: readonly [number, number, number][],
  halfWidth: number,
  lift: number,
  color: readonly [number, number, number],
  terrain?: TerrainSampler | null,
): void {
  /** 取 (x,z) 处的地形高度；没地形或越界时退回 `fallback`。 */
  const ground = (x: number, z: number, fallback: number): number => {
    if (!terrain) return fallback;
    const value = terrain(x, z);
    return value === null ? fallback : value;
  };
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!, b = points[i + 1]!;
    const { nx, nz } = segmentFrame(a, b);
    const axL = a[0] + nx * halfWidth, azL = a[2] + nz * halfWidth;
    const axR = a[0] - nx * halfWidth, azR = a[2] - nz * halfWidth;
    const bxL = b[0] + nx * halfWidth, bzL = b[2] + nz * halfWidth;
    const bxR = b[0] - nx * halfWidth, bzR = b[2] - nz * halfWidth;
    const aL: [number, number, number] = [axL, ground(axL, azL, a[1]) + lift, azL];
    const aR: [number, number, number] = [axR, ground(axR, azR, a[1]) + lift, azR];
    const bL: [number, number, number] = [bxL, ground(bxL, bzL, b[1]) + lift, bzL];
    const bR: [number, number, number] = [bxR, ground(bxR, bzR, b[1]) + lift, bzR];
    pushQuad(out, aL, aR, bR, bL, color);
  }
}

/**
 * 石阶踏板：沿路径每 `tread` 米切一级，踏板水平、踢面竖直。
 *
 * 为什么踏板要**水平**：真实台阶的踏面是平的（人能站住），
 * 直接沿坡铺斜面就变成"滑梯"，走上去视觉上也不像台阶。
 *
 * `coverage` 限制台阶只铺前 `coverage` 比例的路段（见模块注释第 2 条）。
 */
function addSteps(
  out: Builder,
  points: readonly [number, number, number][],
  width: number,
  tread: number,
  rise: number,
  coverage: number,
  color: readonly [number, number, number],
  terrain?: TerrainSampler | null,
  maxLevels: number = STEP_LEVELS_PER_TRAIL,
): number {
  // 先算总长，决定台阶铺到哪
  let total = 0;
  const lengths: number[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!, b = points[i + 1]!;
    const length = Math.hypot(b[0] - a[0], b[2] - a[2]);
    lengths.push(length);
    total += length;
  }
  if (total < tread) return 0;
  // 单条路的级数上限：超长石阶（好汉坡 1000+ 级）按上限截断，
  // 剩下的路段由 `addRibbon` 铺成平滑坡面（路面不断，只是不出踏板）
  const limit = Math.min(total * Math.max(0, Math.min(1, coverage)), maxLevels * tread);

  let travelled = 0;
  let emitted = 0;
  const half = width / 2;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!, b = points[i + 1]!;
    const segmentLength = lengths[i]!;
    if (segmentLength < 1e-6) continue;
    if (travelled >= limit) break;
    const { nx, nz } = segmentFrame(a, b);
    // 这一段里切多少级
    const usable = Math.min(segmentLength, limit - travelled);
    const count = Math.floor(usable / tread);
    for (let k = 0; k < count; k++) {
      const t0 = k * tread / segmentLength;
      const t1 = Math.min(1, (k + 1) * tread / segmentLength);
      const p0: [number, number, number] = [
        a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0, a[2] + (b[2] - a[2]) * t0,
      ];
      const p1: [number, number, number] = [
        a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1, a[2] + (b[2] - a[2]) * t1,
      ];
      const axL = p0[0] + nx * half, azL = p0[2] + nz * half;
      const axR = p0[0] - nx * half, azR = p0[2] - nz * half;
      const bxL = p1[0] + nx * half, bzL = p1[2] + nz * half;
      const bxR = p1[0] - nx * half, bzR = p1[2] - nz * half;
      // 踏面必须**水平**（人能站住），但高度要取四个角的**地形最高点**：
      // 只按中心线会让上坡侧地形从踏面里穿出来（横坡 30° 时边缘高 0.4m）。
      let base = Math.max(p0[1], p1[1]);
      if (terrain) {
        for (const [gx, gz] of [[axL, azL], [axR, azR], [bxL, bzL], [bxR, bzR]] as const) {
          const value = terrain(gx, gz);
          if (value !== null) base = Math.max(base, value);
        }
      }
      const treadY = base + TRAIL_LIFT_M;
      const aL: [number, number, number] = [axL, treadY, azL];
      const aR: [number, number, number] = [axR, treadY, azR];
      const bL: [number, number, number] = [bxL, treadY, bzL];
      const bR: [number, number, number] = [bxR, treadY, bzR];
      pushQuad(out, aL, aR, bR, bL, color);
      // 踢面：从上一级高度到本级高度（竖直）
      const prevY = Math.max(p0[1], treadY - rise) + TRAIL_LIFT_M;
      if (treadY - prevY > 0.005) {
        const upL: [number, number, number] = [bxL, prevY, bzL];
        const upR: [number, number, number] = [bxR, prevY, bzR];
        pushQuad(out, upL, upR, bR, bL, [color[0] * 0.82, color[1] * 0.82, color[2] * 0.82]);
      }
      emitted++;
    }
    travelled += segmentLength;
  }
  return emitted;
}

/**
 * 护栏：沿路两侧每 `spacing` 米一根立柱 + 上下两道横杆。
 *
 * 只在**陡坡**（`gradeDeg ≥ 12`）与观景台边缘加，缓坡步道不加——
 * 真实登山道在缓处没有栏杆，全加会让整座山像高架桥。
 */
function addRails(
  out: Builder,
  points: readonly [number, number, number][],
  offset: number,
  spacing: number,
  color: readonly [number, number, number],
  terrain?: TerrainSampler | null,
): void {
  /** 护栏立柱/横杆的落脚高度：优先按**实际位置**采样地形。 */
  const ground = (x: number, z: number, fallback: number): number => {
    if (!terrain) return fallback;
    const value = terrain(x, z);
    return value === null ? fallback : value;
  };
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!, b = points[i + 1]!;
    const { nx, nz, length } = segmentFrame(a, b);
    const count = Math.max(1, Math.floor(length / spacing));
    for (const side of [1, -1] as const) {
      for (let k = 0; k < count; k++) {
        const t = k / count;
        const px = a[0] + (b[0] - a[0]) * t + nx * offset * side;
        const pz = a[2] + (b[2] - a[2]) * t + nz * offset * side;
        const py = ground(px, pz, a[1] + (b[1] - a[1]) * t) + TRAIL_LIFT_M;
        // 立柱：细四棱柱（用两个交叉四边形近似，省三角）
        const w = 0.06;
        const top: [number, number, number] = [px, py + RAIL_HEIGHT_M, pz];
        pushQuad(out,
          [px - w, py, pz - w], [px + w, py, pz - w],
          [top[0] + w, top[1], top[2] - w], [top[0] - w, top[1], top[2] - w], color);
        pushQuad(out,
          [px - w, py, pz + w], [top[0] - w, top[1], top[2] + w],
          [top[0] + w, top[1], top[2] + w], [px + w, py, pz + w], color);
      }
      // 横杆：沿这一段连一条高 0.9m 的窄带
      const ax = a[0] + nx * offset * side, az = a[2] + nz * offset * side;
      const bx = b[0] + nx * offset * side, bz = b[2] + nz * offset * side;
      const y0 = ground(ax, az, a[1]) + TRAIL_LIFT_M + RAIL_HEIGHT_M;
      const y1 = ground(bx, bz, b[1]) + TRAIL_LIFT_M + RAIL_HEIGHT_M;
      const aL: [number, number, number] = [ax, y0, az];
      const bL: [number, number, number] = [bx, y1, bz];
      pushQuad(out,
        [aL[0], aL[1] - 0.12, aL[2]], [bL[0], bL[1] - 0.12, bL[2]], bL, aL, color);
    }
  }
}

/** 峰标：基座方台 + 三角锥（一眼能看出"这是山顶标记"）。 */
function addPeakMarker(
  out: Builder, point: FacilityPoint, size: number,
  color: readonly [number, number, number],
): void {
  const { x, y, z } = point;
  const half = size / 2;
  const baseH = 0.5;
  // 基座
  const corners: [number, number][] = [
    [x - half, z - half], [x + half, z - half], [x + half, z + half], [x - half, z + half],
  ];
  for (let i = 0; i < 4; i++) {
    const a = corners[i]!, b = corners[(i + 1) % 4]!;
    pushQuad(out,
      [a[0], y, a[1]], [b[0], y, b[1]], [b[0], y + baseH, b[1]], [a[0], y + baseH, a[1]],
      [color[0] * 0.7, color[1] * 0.7, color[2] * 0.7]);
  }
  pushQuad(out,
    [corners[0]![0], y + baseH, corners[0]![1]], [corners[1]![0], y + baseH, corners[1]![1]],
    [corners[2]![0], y + baseH, corners[2]![1]], [corners[3]![0], y + baseH, corners[3]![1]], color);
  // 三角锥（四个侧面）
  const apex: [number, number, number] = [x, y + baseH + size * 1.6, z];
  for (let i = 0; i < 4; i++) {
    const a = corners[i]!, b = corners[(i + 1) % 4]!;
    pushTri(out, [a[0], y + baseH, a[1]], [b[0], y + baseH, b[1]], apex, color);
  }
}

/** 亭子：四柱 + 攒尖顶（山地凉亭的典型形态，程序化不追求写实）。 */
function addShelter(
  out: Builder, point: FacilityPoint, size: number,
  color: readonly [number, number, number],
): void {
  const { x, y, z } = point;
  const half = size / 2;
  const postH = 2.6;
  const post = 0.12;
  const corners: [number, number][] = [
    [x - half, z - half], [x + half, z - half], [x + half, z + half], [x - half, z + half],
  ];
  for (const [cx, cz] of corners) {
    for (const [dx, dz] of [[-post, -post], [post, -post], [post, post], [-post, post]] as const) {
      const nx = cx + dx, nz = cz + dz;
      pushQuad(out, [nx, y, nz], [nx + 0.02, y, nz], [nx + 0.02, y + postH, nz], [nx, y + postH, nz], color);
    }
  }
  // 攒尖顶：四个三角面聚到中心上方
  const apex: [number, number, number] = [x, y + postH + size * 0.55, z];
  for (let i = 0; i < 4; i++) {
    const a = corners[i]!, b = corners[(i + 1) % 4]!;
    pushTri(out, [a[0], y + postH, a[1]], [b[0], y + postH, b[1]], apex,
      [color[0] * 1.25, color[1] * 1.15, color[2] * 1.05]);
  }
}

/** 观景台：圆形平台 + 一圈栏杆。 */
function addViewpoint(
  out: Builder, point: FacilityPoint, radius: number,
  color: readonly [number, number, number],
): void {
  const { x, y, z } = point;
  const sides = 12;
  const ring: [number, number][] = [];
  for (let i = 0; i < sides; i++) {
    const angle = (i / sides) * Math.PI * 2;
    ring.push([x + Math.cos(angle) * radius, z + Math.sin(angle) * radius]);
  }
  // 平台面（扇形三角）
  const center: [number, number, number] = [x, y + TRAIL_LIFT_M, z];
  for (let i = 0; i < sides; i++) {
    const a = ring[i]!, b = ring[(i + 1) % sides]!;
    pushTri(out, center, [a[0], center[1], a[1]], [b[0], center[1], b[1]], color);
  }
  // 栏杆：一圈竖直窄带
  const railH = 1.0;
  for (let i = 0; i < sides; i++) {
    const a = ring[i]!, b = ring[(i + 1) % sides]!;
    pushQuad(out,
      [a[0], center[1], a[1]], [b[0], center[1], b[1]],
      [b[0], center[1] + railH, b[1]], [a[0], center[1] + railH, a[1]],
      RAIL_COLOR);
  }
}

/** 解说牌：立柱 + 斜面板（有文字的面朝路，但这里只出几何，文字留给贴图阶段）。 */
function addSign(
  out: Builder, point: FacilityPoint,
  color: readonly [number, number, number],
): void {
  const { x, y, z } = point;
  const postH = 1.1;
  // 立柱
  pushQuad(out, [x - 0.06, y, z], [x + 0.06, y, z], [x + 0.06, y + postH, z], [x - 0.06, y + postH, z], color);
  // 板面（0.8 x 0.5，稍微倾斜）
  const w = 0.4, h = 0.25;
  const top = y + postH + 0.1;
  pushQuad(out,
    [x - w, top - h, z], [x + w, top - h, z], [x + w, top + h, z], [x - w, top + h, z],
    [color[0] * 1.3, color[1] * 1.25, color[2] * 1.2]);
}

/**
 * 主入口：把 `facilities.json` 的内容转成可挂到场景里的几何。
 *
 * 调用方（`tiles.ts` 的 `buildLod0`）只需要：
 * ```ts
 * const built = buildFacilityGeometry(payload.facilities);
 * if (built.paths) group.add(new THREE.Mesh(built.paths, trailMaterial()));
 * ...
 * ```
 *
 * 为什么按类别返回而不是一个 mesh：台阶/铺装/护栏/设施要不同材质
 * （台阶偏亮、护栏偏灰），混在一个 mesh 里只能用一个材质。
 */
export function buildFacilityGeometry(
  facilities: Facilities,
  terrain?: TerrainSampler | null,
): FacilityGeometry {
  const paths: Builder = { positions: [], colors: [] };
  const steps: Builder = { positions: [], colors: [] };
  const rails: Builder = { positions: [], colors: [] };
  // 峰标/亭子/观景台/解说牌合并成一个几何（见 FacilityGeometry 的注释）
  const props: Builder = { positions: [], colors: [] };

  // 石阶三角预算：逐条累加，用完后面的石阶退化成平滑坡面。
  //
  // 为什么按"条"而不是按"级"全局截断：按级截断会让某一条路画到一半停住
  // （前半段是台阶、后半段突然变平坡，接缝处看得见）。按条截断是
  // "这条完整有台阶、下一条整条是坡"，读图更自然。
  // 排序：先画长的（主线登山道），后画短的（支路），保证重要的先得到台阶。
  let stepBudget = STEP_TRIANGLE_BUDGET;
  const trailOrder = [...(facilities.trails ?? [])].sort((a, b) => {
    const stepsA = a.kind === 'steps' ? 1 : 0;
    const stepsB = b.kind === 'steps' ? 1 : 0;
    if (stepsA !== stepsB) return stepsB - stepsA;   // 石阶优先
    return (b.lengthM ?? 0) - (a.lengthM ?? 0);      // 长的优先
  });

  for (const trail of trailOrder) {
    const points = trail.points ?? [];
    if (points.length < 2) continue;
    const color = TRAIL_COLORS[trail.kind] ?? TRAIL_COLORS.footway!;
    // 宽度：石阶窄（1.4m），步道 1.8m，山路 2.2m（真实登山道的量级）
    const width = trail.kind === 'steps' ? 1.4 : trail.kind === 'path' ? 2.2 : 1.8;
    const coverage = trail.kind === 'steps'
      ? (trail.stepsCoverage ?? 1)
      : 0;
    const tread = trail.treadM ?? STEP_TREAD_M;
    const rise = trail.riseM ?? STEP_RISE_M;

    if (coverage > 0.02 && stepBudget > 0) {
      // 台阶段：踏板几何。台阶之外的路段仍铺平（否则路面会断）
      const levels = addSteps(steps, points, width, tread, rise, coverage, color, terrain);
      // 每级最多 4 三角（踏面 2 + 踢面 2）
      stepBudget -= levels * 4;
      addRibbon(paths, points, width / 2, TRAIL_LIFT_M, color, terrain);
    } else {
      addRibbon(paths, points, width / 2, TRAIL_LIFT_M, color, terrain);
    }
    // 护栏只给陡坡（真实登山道缓处没有栏杆）
    if (trail.gradeDeg >= 12) {
      addRails(rails, points, width / 2 + 0.25, RAIL_POST_SPACING_M, RAIL_COLOR, terrain);
    }
  }

  for (const peak of facilities.peaks ?? []) {
    // 只给有名字的峰立标（无名的 6610 个峰里大部分是测绘点，立标会满山锥子）
    if (!peak.name) continue;
    addPeakMarker(props, peak, 2.0, PEAK_COLOR);
  }
  for (const shelter of facilities.shelters ?? []) {
    addShelter(props, shelter, 3.2, SHELTER_COLOR);
  }
  for (const viewpoint of facilities.viewpoints ?? []) {
    addViewpoint(props, viewpoint, 4.0, VIEWPOINT_COLOR);
  }
  for (const guidepost of facilities.guideposts ?? []) {
    addSign(props, guidepost, SIGN_COLOR);
  }

  return {
    paths: finish(paths),
    steps: finish(steps),
    rails: finish(rails),
    props: finish(props),
  };
}

/** 顶点色材质（与地形同一个思路：不用贴图，验证阶段先看清结构）。 */
export function createFacilityMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.9,
    metalness: 0,
    // 台阶踢面与护栏是竖直面，从上方看是背面——双面才不会"镂空"
    side: THREE.DoubleSide,
  });
}

let sharedMaterial: THREE.MeshStandardMaterial | null = null;

/** 共享材质单例：7 类几何共用一份，避免 7 个 shader program。 */
export function facilityMaterial(): THREE.MeshStandardMaterial {
  if (!sharedMaterial) sharedMaterial = createFacilityMaterial();
  return sharedMaterial;
}
