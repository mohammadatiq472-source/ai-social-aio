/**
 * 场景边界收边（T-042，2026-11-26）。
 *
 * 现象（T-039 实测）：福田往南 550–600m 就到地面边缘，外面是深色虚空；南山出生点周围 350m 没有楼。
 *
 * 这一层给任意场景补三样东西，**只在 B 风格下挂**（A 风格保持原样做对照）：
 * 1. 大地面：bounds 外扩 3km，颜色同 B 地面，外圈 1km 渐隐进雾色；
 * 2. 远景体块：bounds 外 400–2500m 环带，按场景楼高分布撒低面数盒子（每块 12 三角），密度内密外疏，海面跳过；
 * 3. 雾参数：`horizonFog(bounds)` 按场景对角线算 near/far，走到边界时远景已融进雾里。
 *
 * 预算（任务给定）：≤ 8 万三角、≤ 3 个 drawCall（实现=1 地面 + 1 体块 = 2）。
 * 全部确定性（整数 hash），同输入同输出。不挂场景：挂载由 Lead 在 runtime.ts 做（见任务接口申请）。
 */

import * as THREE from 'three';
import type { CityData, Point2 } from '../city/data';
import type { SurfaceMaps } from '../city/materials';
import { B_PALETTE } from '../city/style-b';

export type SurfaceTextureSet = SurfaceMaps;

export interface HorizonOptions {
  granite?: SurfaceTextureSet;
}

export const HORIZON = {
  groundMargin: 3000,
  fadeBand: 1000,
  ringInner: 400,
  ringOuter: 2500,
  blockStep: 120,
  /**
   * 远景体块的目标总数（不是上限，用来反推步长）。
   *
   * 5km 样区按 `blockStep=120` 算出来约 1.7k 个；取 2000 让单场景结果**几乎不变**
   * （120m 步长仍然被 `Math.max` 保住），而 128km 的世界会把步长放大到 ~730m，
   * 盒子总数仍停在 2k 量级、三角 ~2.4 万，稳稳落在 8 万预算内。
   */
  blockTarget: 2000,
  blockMinHeight: 10,
  blockMaxHeight: 180,
  triangleBudget: 80_000,
  drawCallBudget: 3,
} as const;

const GROUND_Y = -0.15;

export interface HorizonFog { color: number; near: number; far: number }

export interface HorizonLayer {
  group: THREE.Group;
  triangles: number;
  drawCalls: number;
  fog: HorizonFog;
  /** 远景体块的中心点（供单测断言"没有落进海里"）。 */
  blockCentroids: Point2[];
  dispose(): void;
}

/** 雾按场景对角线：走到 bounds 边缘（≈ 对角线一半）时，2500m 外的体块已在 far 之内或之外被雾吃掉。 */
export function horizonFog(
  bounds: readonly [number, number, number, number],
  /**
   * 雾距倍率。默认 1（平地城市）。
   *
   * **山地场景要传 2–3**（2026-12-08 实测）：默认 `near = 对角线 × 0.35`，
   * 6km 的山就是 2.1km——站在 924m 山顶往下看，半座山落在雾里，
   * 整片山体发白发灰，看不出轮廓（截图实测）。
   * 山地的雾应该只吃"最远的山脊"，不该吃"脚下的山坡"。
   */
  scale = 1,
): HorizonFog {
  const diagonal = Math.hypot(bounds[2] - bounds[0], bounds[3] - bounds[1]);
  return { color: B_PALETTE.ridges, near: diagonal * 0.35 * scale, far: diagonal * 1.05 * scale };
}

/** 整数 hash（FNV-1a 变体）→ [0,1)。用于"确定性随机"，不用 Math.random。 */
function hash01(x: number, z: number, salt: number): number {
  let h = 2166136261 ^ salt;
  h = Math.imul(h, 16777619) ^ (x | 0);
  h = Math.imul(h, 16777619) ^ (z | 0);
  h ^= h >>> 13;
  h = Math.imul(h, 16777619);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function waterRings(data: Pick<CityData, 'water'>): Point2[][] {
  const rings = (data.water?.rings ?? []) as Point2[][];
  return rings.filter((ring) => ring.length >= 3);
}

/** 点是否在水面多边形内（射线法；海面是简单的凸/凹多边形，够用）。 */
export function inWater(x: number, z: number, rings: readonly Point2[][]): boolean {
  for (const ring of rings) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, zi] = ring[i]!;
      const [xj, zj] = ring[j]!;
      if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
    }
    if (inside) return true;
  }
  return false;
}

/** 到矩形边界的最近距离（矩形内为负）。 */
function rectDistance(x: number, z: number, bounds: readonly [number, number, number, number]): number {
  const dx = Math.max(bounds[0] - x, 0, x - bounds[2]);
  const dz = Math.max(bounds[1] - z, 0, z - bounds[3]);
  return Math.hypot(dx, dz);
}

/** 楼高 60 分位数（与 test 同一口径：排序后取 floor(0.6·(n-1))）。 */
export function heightP60(sorted: readonly number[]): number {
  return sorted.length ? sorted[Math.floor(0.6 * (sorted.length - 1))]! : 0;
}

/** 远景体块高度上限：400m 处 = 楼高 p60，线性升到 2500m 处 = blockMaxHeight。 */
export function horizonHeightCap(dist: number, p60: number): number {
  const t = THREE.MathUtils.clamp((dist - HORIZON.ringInner) / (HORIZON.ringOuter - HORIZON.ringInner), 0, 1);
  return p60 + (HORIZON.blockMaxHeight - p60) * t;
}

/** 按场景楼高分布取一个高度（确定性：用 hash 索引到排序后的高度表），再压到距离上限以下。 */
function heightFrom(heights: readonly number[], hash: number, cap: number): number {
  if (!heights.length) return Math.min(cap, HORIZON.blockMinHeight + hash * 30);
  const idx = Math.min(heights.length - 1, Math.floor(hash * heights.length));
  return Math.min(cap, Math.max(HORIZON.blockMinHeight, heights[idx]!));
}

/** 向合并的三角形缓冲追加一个盒子（12 三角，底面贴地 y0）。 */
function pushBox(out: number[], colors: number[], cx: number, cz: number, w: number, d: number, h: number, rgb: number, y0: number) {
  const x0 = cx - w / 2, x1 = cx + w / 2, z0 = cz - d / 2, z1 = cz + d / 2, y1 = y0 + h;
  const r = ((rgb >> 16) & 255) / 255, g = ((rgb >> 8) & 255) / 255, b = (rgb & 255) / 255;
  const quad = (a: number[], bb: number[], c: number[], dd: number[]) => {
    out.push(...a, ...bb, ...c, ...a, ...c, ...dd);
    for (let k = 0; k < 6; k++) colors.push(r, g, b);
  };
  quad([x0, y0, z0], [x0, y0, z1], [x1, y0, z1], [x1, y0, z0]); // 底
  quad([x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]); // 顶
  quad([x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]); // 前
  quad([x1, y0, z1], [x0, y0, z1], [x0, y1, z1], [x1, y1, z1]); // 后
  quad([x0, y0, z1], [x0, y0, z0], [x0, y1, z0], [x0, y1, z1]); // 左
  quad([x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0]); // 右
}

/**
 * 生成收边层。`data` 只读 bounds / buildings / water。
 * `densityScale` 只给验收调密度用（默认 1）。
 */
export function buildHorizon(
  data: Pick<CityData, 'bounds' | 'buildings' | 'water'>,
  options?: HorizonOptions,
): HorizonLayer;
export function buildHorizon(
  data: Pick<CityData, 'bounds' | 'buildings' | 'water'>,
  densityScale?: number,
  heightsOverride?: readonly number[],
  groundY?: number,
  fogScale?: number,
  options?: HorizonOptions,
): HorizonLayer;
export function buildHorizon(
  data: Pick<CityData, 'bounds' | 'buildings' | 'water'>,
  densityScaleOrOptions: number | HorizonOptions = 1,
  heightsOverride?: readonly number[],
  /**
   * 大地面所在高度。默认 `-0.15`（平地城市）。
   *
   * 山地场景必须传一个**低于该场景地形最低点**的值（2026-12-08 实测）：
   * 默认的 -0.15 在 858m 山顶往下看时，会变成一层盖住山体的灰面。
   * 传 `-1` 这类略低于 0 的值没有用——山脚本身就在 0 以上，
   * 平面必须低到任何山体都不会被它遮挡，或者干脆不建（见 runtime 的 hasTerrain 分支）。
   */
  groundY = GROUND_Y,
  /** 雾距倍率（透传给 `horizonFog`）。山地场景传 2.5。 */
  fogScale = 1,
  options?: HorizonOptions,
): HorizonLayer {
  const densityScale = typeof densityScaleOrOptions === 'number' ? densityScaleOrOptions : 1;
  const resolvedOptions = typeof densityScaleOrOptions === 'object' && densityScaleOrOptions !== null
    ? densityScaleOrOptions
    : options;
  const granite = resolvedOptions?.granite;
  const bounds = data.bounds;
  const [bx0, bz0, bx1, bz1] = bounds;
  const width = bx1 - bx0, depth = bz1 - bz0;
  const group = new THREE.Group();
  group.name = 'horizon';

  // ── 大地面：外扩 3km；提供 granite 时贴共享石材 PBR，否则外圈 1km 从地面色渐变到雾色 ──
  const gw = width + HORIZON.groundMargin * 2;
  const gd = depth + HORIZON.groundMargin * 2;
  const geo = new THREE.PlaneGeometry(gw, gd, 12, 12);
  geo.rotateX(-Math.PI / 2);
  let groundMat: THREE.Material;
  if (granite) {
    // 复用共享 surfaces.granite 纹理实例（不克隆、不改写 repeat，dispose() 也不释放它们）；
    // 直接按目标 ~2.5m/周期 缩放 PlaneGeometry UV（同时抵消纹理自身的 repeat 系数）。
    const uv = geo.getAttribute('uv');
    const rx = granite.color.repeat.x || 1;
    const ry = granite.color.repeat.y || 1;
    const scaleU = gw / (2.5 * rx);
    const scaleV = gd / (2.5 * ry);
    for (let i = 0; i < uv.count; i++) {
      uv.setXY(i, uv.getX(i) * scaleU, uv.getY(i) * scaleV);
    }
    uv.needsUpdate = true;
    groundMat = new THREE.MeshStandardMaterial({
      map: granite.color,
      normalMap: granite.normal,
      normalScale: new THREE.Vector2(0.45, 0.45),
      roughnessMap: granite.arm,
      aoMap: granite.arm,
      aoMapIntensity: 0.45,
      color: 0xaba69d,
      roughness: 1.0,
      metalness: 0.0,
      envMapIntensity: 0.22,
      fog: true,
    });
  } else {
    const pos = geo.getAttribute('position');
    const groundColor = new THREE.Color(B_PALETTE.paving);
    const fogColor = new THREE.Color(B_PALETTE.ridges);
    const colors: number[] = [];
    const tmp = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), z = pos.getZ(i);
      const edgeDist = rectDistance(x, z, [bx0, bz0, bx1, bz1]);
      const t = THREE.MathUtils.clamp(edgeDist / HORIZON.fadeBand, 0, 1);
      tmp.copy(groundColor).lerp(fogColor, t);
      colors.push(tmp.r, tmp.g, tmp.b);
    }
    geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    groundMat = new THREE.MeshBasicMaterial({ vertexColors: true, fog: true });
  }
  const ground = new THREE.Mesh(geo, groundMat);
  ground.name = 'horizon-ground';
  ground.position.set((bx0 + bx1) / 2, groundY, (bz0 + bz1) / 2);
  ground.receiveShadow = Boolean(granite);
  group.add(ground);

  // ── 远景体块：环带网格采样，内密外疏，跳过海面 ──
  const heights = (heightsOverride && heightsOverride.length ? [...heightsOverride] : data.buildings.map((b) => b.height)).sort((a, b) => a - b);
  const water = waterRings(data);
  const verts: number[] = [];
  const blockColors: number[] = [];
  const blockCentroids: Point2[] = [];
  // 步长随场景尺度缩放：`blockStep` 是**5km 样区**的取值（环带里约 1.7k 个盒子）。
  // 合并世界（128×78km）如果还用 120m，环带面积涨到 1055km² → 7.3 万个盒子、
  // 88 万三角，超 8 万预算 11 倍，装载时直接卡住（实测浏览器停在加载画面）。
  //
  // 按"环带面积 / 目标盒数"反推步长，让盒子总数与 5km 场景同量级。
  // 5km 场景环带 ≈ 1.7k 盒 → 目标 2000 盒；世界 1055km² → 步长约 730m。
  // 视觉上盒子仍在外圈 400–2500m 环带里，只是变稀变大——远景本来就在雾里，
  // 密度不是可读信息，**预算才是硬约束**。
  const bandArea = (width + 2 * HORIZON.ringOuter) * (depth + 2 * HORIZON.ringOuter) - width * depth;
  const step = Math.max(HORIZON.blockStep, Math.sqrt(bandArea / HORIZON.blockTarget));
  const hasBuildings = heights.length > 0;
  const p60 = heightP60(heights);
  const shade = [0xd9d5cc, 0xcfcbc2, 0xc4c0b7];
  const margin = HORIZON.ringOuter + 200;
  for (let gx = hasBuildings ? Math.floor((bx0 - margin) / step) * step : 0; hasBuildings && gx <= bx1 + margin; gx += step) {
    for (let gz = Math.floor((bz0 - margin) / step) * step; gz <= bz1 + margin; gz += step) {
      const dist = rectDistance(gx, gz, bounds);
      if (dist < HORIZON.ringInner || dist > HORIZON.ringOuter) continue;
      if (inWater(gx, gz, water)) continue;
      // 密度：内圈 90% → 外圈 20%
      const t = (dist - HORIZON.ringInner) / (HORIZON.ringOuter - HORIZON.ringInner);
      const keep = (0.9 - 0.7 * t) * densityScale;
      if (hash01(gx, gz, 7) > keep) continue;
      const w = step * (0.45 + hash01(gx, gz, 13) * 0.35);
      const d = step * (0.45 + hash01(gx, gz, 17) * 0.35);
      const cx = gx + (hash01(gx, gz, 19) - 0.5) * step * 0.4;
      const cz = gz + (hash01(gx, gz, 23) - 0.5) * step * 0.4;
      // 抖动后仍要检查一次：网格点在岸线外、抖进去就会有一个盒子浮在海上。
      if (inWater(cx, cz, water)) continue;
      // 上限按盒子实际中心算，不按网格点：抖动最多 0.2·step，网格点判断会让盒子顶超过自己的上限。
      const h = heightFrom(heights, hash01(gx, gz, 11), horizonHeightCap(rectDistance(cx, cz, bounds), p60));
      const rgb = shade[Math.floor(hash01(gx, gz, 29) * shade.length)]!;
      pushBox(verts, blockColors, cx, cz, w, d, h, rgb, groundY);
      blockCentroids.push([cx, cz]);
    }
  }
  const blockGeo = new THREE.BufferGeometry();
  blockGeo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  blockGeo.setAttribute('color', new THREE.Float32BufferAttribute(blockColors, 3));
  blockGeo.computeVertexNormals();
  const blockMat = new THREE.MeshBasicMaterial({ vertexColors: true, fog: true });
  const blocks = new THREE.Mesh(blockGeo, blockMat);
  blocks.name = 'horizon-blocks';
  group.add(blocks);

  const triangles = verts.length / 9;
  return {
    group,
    triangles,
    drawCalls: group.children.length,
    fog: horizonFog(bounds, fogScale),
    blockCentroids,
    dispose(): void {
      geo.dispose();
      groundMat.dispose();
      blockGeo.dispose();
      blockMat.dispose();
      group.clear();
    },
  };
}

/**
 * 南山出生点：在"路口"里选 500m 半径内楼最多的一个（T-042 第 2 条，**写成函数不要手填坐标**）。
 * 路口候选 = 所有道路折线的顶点（真实路口由多条路的端点重合而成，顶点集合是它的超集）。
 * 平手时取离当前出生点最近的，保证确定性。
 */
export function suggestSpawn(
  data: Pick<CityData, 'roads' | 'buildings' | 'spawn'>,
  radius = 500,
  within = Infinity,
): { x: number; z: number; buildings: number; candidates: number } {
  const [sx, , sz] = data.spawn;
  // 楼底质心网格
  const cell = 100;
  const grid = new Map<string, Point2[]>();
  const cents: Point2[] = [];
  for (const b of data.buildings) {
    const ring = (b.rings ?? [])[0];
    if (!ring || ring.length < 3) continue;
    let x = 0, z = 0;
    for (const p of ring) { x += p[0]; z += p[1]; }
    const c: Point2 = [x / ring.length, z / ring.length];
    cents.push(c);
    const key = `${Math.floor(c[0] / cell)},${Math.floor(c[1] / cell)}`;
    const list = grid.get(key);
    if (list) list.push(c);
    else grid.set(key, [c]);
  }
  const countNear = (x: number, z: number): number => {
    let n = 0, reach = Math.ceil(radius / cell);
    for (let ix = Math.floor(x / cell) - reach; ix <= Math.floor(x / cell) + reach; ix++) {
      for (let iz = Math.floor(z / cell) - reach; iz <= Math.floor(z / cell) + reach; iz++) {
        for (const c of grid.get(`${ix},${iz}`) ?? []) {
          if ((c[0] - x) ** 2 + (c[1] - z) ** 2 <= radius * radius) n++;
        }
      }
    }
    return n;
  };
  const seen = new Set<string>();
  let best = { x: sx, z: sz, buildings: -1, candidates: 0 };
  for (const road of data.roads) {
    for (const p of road.points) {
      if (Math.hypot(p[0] - sx, p[1] - sz) > within) continue;
      const key = `${Math.round(p[0])},${Math.round(p[1])}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const n = countNear(p[0], p[1]);
      const better = n > best.buildings
        || (n === best.buildings && Math.hypot(p[0] - sx, p[1] - sz) < Math.hypot(best.x - sx, best.z - sz));
      if (better) best = { x: p[0], z: p[1], buildings: n, candidates: seen.size };
    }
  }
  return { ...best, candidates: seen.size };
}