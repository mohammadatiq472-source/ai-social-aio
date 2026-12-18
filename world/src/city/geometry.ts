import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { CityBuilding, CityData, CityRoad, CityShell, Point2 } from './data';
import { buildingBounds, landmarkScale, PING_AN_ID, PING_AN_PROFILE, type LandmarkProfile } from './landmark';
import { emptyGeometry, pushBox, pushQuad, type RoofBuilder } from './mesh-builder';
import {
  buildMassingContext,
  footprintScale,
  renderedBay,
  groundPlan,
  hasExplicitMassing,
  massingPlan,
  roofPlan,
  roofTopPlan,
  topScaleOf,
  type GroundPlan,
  type MassingContext,
  type MassingPlan,
  type MassingRing,
} from './massing';
import { facadeStyle, facadeTint, stableHash, RIDGE_COLOR, windowSeed, WINDOW_SEED_ATTRIBUTE, WINDOW_SEED_ROOF, FACADE_MODULE, type FacadeStyle, type FacadeTint } from './materials';

/**
 * 数据声明的地标 id → 收分曲线。
 *
 * `landmark`（福田单地标写法）与 `landmarks[]`（南山多核验地标）合并；同一 id 先到先得，
 * 不改数据的优先级。**没有任何声明就是空表**，普通建筑照旧是 1 段直筒。
 *
 * 壳体地标（`kind: 'shell'`，如春茧）**没有楼体收分曲线**，不进这张表：
 * 它由 `shellGeometry()` 单独生成，不能被 `buildingGeometry()` 当成塔楼收分。
 */
export function landmarkProfiles(data: CityData): Map<string, LandmarkProfile> {
  const profiles = new Map<string, LandmarkProfile>();
  if (data.landmark?.profile) profiles.set(data.landmark.id, data.landmark.profile);
  for (const landmark of data.landmarks ?? []) {
    if (landmark.profile && !profiles.has(landmark.id)) profiles.set(landmark.id, landmark.profile);
  }
  return profiles;
}

/**
 * 数据声明的壳体（`landmarks[].kind === 'shell'`），同 id 去重、保持数据顺序。
 *
 * 没有声明 = 空表 = 不建壳；壳体是**纯视觉层**，不进 `colliderArrays()`（见 runtime.ts）。
 */
export function shellSpecs(data: CityData): CityShell[] {
  const specs: CityShell[] = [];
  const seen = new Set<string>();
  const declared = [...(data.landmark ? [data.landmark] : []), ...(data.landmarks ?? [])];
  for (const landmark of declared) {
    if (seen.has(landmark.id)) continue;
    seen.add(landmark.id);
    if (landmark.kind === 'shell' && landmark.shell) specs.push(landmark.shell);
  }
  return specs;
}

/** 点是否在壳体平面椭圆内（含边界；`eps` 只吸收浮点误差，不放过真的在壳外的点）。 */
function insideShellPlan(spec: CityShell, x: number, z: number, eps = 1e-6): boolean {
  const dx = (x - spec.center[0]) / spec.radii[0];
  const dz = (z - spec.center[1]) / spec.radii[1];
  return dx * dx + dz * dz <= 1 + eps;
}

/**
 * 壳体覆盖的体量 id（壳内体量）：轮廓整体落在壳体平面椭圆内、且不高于壳顶。
 *
 * **为什么需要这份清单**：壳顶 40m 与两馆 40m 同高，任何"落到地面"的壳面在两馆的
 * 边角处都低于 40m，方盒会从壳里戳出来。地标数据里的说法是"两馆作为壳内体量"，
 * 所以在 LOD0 由**壳体本身**表达这 251 万 m³ 体量，不再重复绘制方盒；
 * 数据/计数/瓦片全部不动，LOD1（600m 外）仍然画盒子（那时不加载壳）。
 */
export function shellCoveredBuildingIds(data: CityData): Set<string> {
  const ids = new Set<string>();
  const shells = shellSpecs(data);
  if (!shells.length) return ids;
  for (const building of data.buildings) {
    for (const spec of shells) {
      if (building.height > spec.height) continue;
      let inside = true;
      for (const ring of building.rings) {
        for (const [x, z] of ring) {
          if (!insideShellPlan(spec, x, z)) { inside = false; break; }
        }
        if (!inside) break;
      }
      if (inside) { ids.add(building.id); break; }
    }
  }
  return ids;
}

/**
 * 形体语法已经从 `geometry.ts` 抽到 `massing.ts`（2026-11-23，用途感知 + 数据驱动）。
 *
 * 这里**只做转出**，保证既有的 import 路径（`geometry.ts#MASSING` / `massingTiers` /
 * `footprintScale` / `SLENDERNESS`）继续可用；真正的规则与参数在 `massing.ts`。
 * 不要在这边再抄一份——上一版就是"按顶点高度查比例"的方式把 24m 以上的楼整栋缩成
 * 塔冠比例（见 `buildingGeometry()` 的注释），两份实现迟早继续漂。
 */
export {
  MASSING,
  SLENDERNESS,
  massingPlan,
  massingTiers,
  footprintScale,
  buildMassingContext,
  hasExplicitMassing,
  topScaleOf,
  roofPlan,
  buildingKind,
  kindProfile,
  type MassingContext,
  type MassingPlan,
  type MassingRing,
  type MassingTier,
  type CrownForm,
  type RoofPlan,
} from './massing';

const DEG = Math.PI / 180;

/** 平面环的 (x,z) 有向面积：判断绕序，从而决定墙面法线是朝外还是朝里。 */
function signedArea(loop: readonly Point2[]): number {
  let area = 0;
  for (let i = 0; i < loop.length; i++) {
    const [x0, z0] = loop[i]!;
    const [x1, z1] = loop[(i + 1) % loop.length]!;
    area += x0 * z1 - x1 * z0;
  }
  return area / 2;
}

type P3 = [number, number, number];

/** 写一个三角形：绕序与目标法线相反时自动翻，避免凹轮廓/内院把法线写反。 */
function pushTriangle(out: number[], a: P3, b: P3, c: P3, nx: number, ny: number, nz: number): void {
  const e1x = b[0] - a[0], e1y = b[1] - a[1], e1z = b[2] - a[2];
  const e2x = c[0] - a[0], e2y = c[1] - a[1], e2z = c[2] - a[2];
  const cx = e1y * e2z - e1z * e2y;
  const cy = e1z * e2x - e1x * e2z;
  const cz = e1x * e2y - e1y * e2x;
  if (cx * nx + cy * ny + cz * nz >= 0) out.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  else out.push(a[0], a[1], a[2], c[0], c[1], c[2], b[0], b[1], b[2]);
}

/** 按目标法线写出一个四边形（两个三角），绕反了自动翻。 */
/** 地面带用的彩色四边形：沿用 `pushQuadOriented` 的绕序纠正，再补 6 个顶点色（0–255 字节）。 */
function pushQuadColored(out: number[], colors: number[], p0: P3, p1: P3, p2: P3, p3: P3,
  nx: number, ny: number, nz: number, color: readonly [number, number, number]): void {
  pushQuadOriented(out, p0, p1, p2, p3, nx, ny, nz);
  const r = Math.round(color[0] * 255), g = Math.round(color[1] * 255), b = Math.round(color[2] * 255);
  for (let index = 0; index < 6; index++) colors.push(r, g, b);
}

function pushQuadOriented(out: number[], p0: P3, p1: P3, p2: P3, p3: P3, nx: number, ny: number, nz: number): void {
  const e1x = p1[0] - p0[0], e1y = p1[1] - p0[1], e1z = p1[2] - p0[2];
  const e2x = p2[0] - p0[0], e2y = p2[1] - p0[1], e2z = p2[2] - p0[2];
  const cx = e1y * e2z - e1z * e2y;
  const cy = e1z * e2x - e1x * e2z;
  const cz = e1x * e2y - e1y * e2x;
  if (cx * nx + cy * ny + cz * nz >= 0) {
    pushTriangle(out, p0, p1, p2, nx, ny, nz);
    pushTriangle(out, p0, p2, p3, nx, ny, nz);
  } else {
    pushTriangle(out, p0, p3, p2, nx, ny, nz);
    pushTriangle(out, p0, p2, p1, nx, ny, nz);
  }
}

/**
 * 某一环上、所有环（外轮廓 + 内院孔洞）缩放旋转后的平面点。
 *
 * 为什么绕**包围盒中心**旋转/缩放：与旧版 `footprintScale()` 和
 * `landmarkScale()` 的中心一致；围绕形心会让细长板的旋转位移过大、贴到邻居身上。
 */
function ringPoints(building: CityBuilding, ring: MassingRing, footprint: number, center: { x: number; z: number }): Point2[][] {
  const yaw = (ring.rotate ?? 0) * DEG;
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  const scale = footprint * ring.scale;
  const points: Point2[][] = [];
  for (const loop of building.rings) {
    const mapped: Point2[] = [];
    for (const [x, z] of loop) {
      const dx = (x - center.x) * scale, dz = (z - center.z) * scale;
      mapped.push([center.x + dx * cos - dz * sin, center.z + dx * sin + dz * cos]);
    }
    points.push(mapped);
  }
  return points;
}

/** 顶盖：用 earcut 三角化（含内院孔洞），按目标法线朝上/朝下。 */
function pushCap(out: number[], points: Point2[][], y: number, up: boolean): void {
  const contour = points[0];
  if (!contour || contour.length < 3) return;
  // 与旧版 ExtrudeGeometry 一致的 2D 约定：(x, -z) 平面。
  // `triangulateShape()` 会就地去掉重复的闭合点，所以顶点数组必须在调用之后才拼。
  const outer = contour.map(([x, z]) => new THREE.Vector2(x, -z));
  const holes = points.slice(1).map(loop => loop.map(([x, z]) => new THREE.Vector2(x, -z)));
  let faces: number[][] = [];
  try {
    faces = THREE.ShapeUtils.triangulateShape(outer, holes);
  } catch {
    faces = [];
  }
  const all = [...outer, ...holes.flat()];
  const normalY = up ? 1 : -1;
  for (const face of faces) {
    if (face.length !== 3) continue;
    const [i0, i1, i2] = face as [number, number, number];
    const p0 = all[i0], p1 = all[i1], p2 = all[i2];
    if (!p0 || !p1 || !p2) continue;
    pushTriangle(out, [p0.x, y, -p0.y], [p1.x, y, -p1.y], [p2.x, y, -p2.y], 0, normalY, 0);
  }
}

/**
 * 竖鳍（汉京中心/深圳能源大厦这类）：沿塔身外皮等距竖立的薄板。
 *
 * 每片 3 个四边形（两面侧壁 + 外侧壁）= 6 个三角。只在数据显式给了 `fin`
 * （或办公塔楼的 hash 加成）时生成，不是每栋楼都加。
 */
function pushFins(
  out: number[],
  building: CityBuilding,
  plan: MassingPlan,
  rings: readonly MassingRing[],
  points: Point2[][][],
): void {
  const fin = plan.fins;
  if (!fin || fin.count <= 0 || fin.depth <= 0) return;
  // 用 `from` 高度附近的那一环做定位轮廓（塔身在这里的平面形状才有意义）。
  let index = 0, best = Infinity;
  rings.forEach((ring, i) => {
    const distance = Math.abs(ring.y - fin.from);
    if (distance < best) { best = distance; index = i; }
  });
  const loop = points[index]?.[0];
  if (!loop || loop.length < 3) return;
  const orientation = signedArea(loop);
  const y0 = Math.max(0, Math.min(fin.from, building.height));
  const y1 = Math.max(0, Math.min(fin.to, building.height));
  if (y1 - y0 < 4) return;

  const edges: { ax: number; az: number; bx: number; bz: number; length: number }[] = [];
  let total = 0;
  for (let k = 0; k < loop.length; k++) {
    const a = loop[k]!, b = loop[(k + 1) % loop.length]!;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (length < 1e-3) continue;
    edges.push({ ax: a[0], az: a[1], bx: b[0], bz: b[1], length });
    total += length;
  }
  if (!edges.length || total <= 0) return;

  for (let f = 0; f < fin.count; f++) {
    const target = (f + 0.5) / fin.count * total;
    let acc = 0;
    let edge = edges[0]!;
    for (const candidate of edges) {
      if (acc + candidate.length >= target) { edge = candidate; break; }
      acc += candidate.length;
    }
    const t = edge.length > 0 ? Math.min(0.9, Math.max(0.1, (target - acc) / edge.length)) : 0.5;
    const px = edge.ax + (edge.bx - edge.ax) * t;
    const pz = edge.az + (edge.bz - edge.az) * t;
    const dx = edge.bx - edge.ax, dz = edge.bz - edge.az;
    const length = Math.hypot(dx, dz) || 1;
    const sign = orientation > 0 ? 1 : -1;
    const nx = sign * dz / length, nz = -sign * dx / length;
    const half = Math.min(1.2, edge.length * 0.2);
    const tx = dx / length * half, tz = dz / length * half;
    const ox = nx * fin.depth, oz = nz * fin.depth;
    const A: P3 = [px + tx, y0, pz + tz];
    const B: P3 = [px - tx, y0, pz - tz];
    const C: P3 = [px - tx, y1, pz - tz];
    const D: P3 = [px + tx, y1, pz + tz];
    const A2: P3 = [A[0] + ox, A[1], A[2] + oz];
    const B2: P3 = [B[0] + ox, B[1], B[2] + oz];
    const C2: P3 = [C[0] + ox, C[1], C[2] + oz];
    const D2: P3 = [D[0] + ox, D[1], D[2] + oz];
    // 两面侧壁（法线 ±切向）与外侧壁（法线 = 外法线）。
    pushQuadOriented(out, A, A2, D2, D, tx, 0, tz);
    pushQuadOriented(out, B2, B, C, C2, -tx, 0, -tz);
    pushQuadOriented(out, A2, B2, C2, D2, nx, 0, nz);
  }
}

/**
 * 形体 loft：逐个环建墙面，环之间同高不同比例时出一圈水平退台平台。
 *
 * 为什么不用 `ExtrudeGeometry` + `steps`：`steps` 只能在**同一轮廓**上等比缩，
 * 而退台/扭转/塔冠是"每段一个比例 + 可带 yaw"，同高还要有两个环才形成台阶。
 * 自己 loft 还有两个副作用是想要的：三角数可控（每段 2n，不细分），以及
 * 顶点顺序完全确定（验收截图与碰撞调试可复现）。
 */
function loftGeometry(building: CityBuilding, plan: MassingPlan): THREE.BufferGeometry {
  const out: number[] = [];
  const footprint = footprintScale(building);
  const center = buildingBounds(building);
  const rings = plan.rings.length >= 2
    ? plan.rings
    : [{ y: 0, scale: 1, rotate: 0 }, { y: building.height, scale: 1, rotate: 0 }];
  const points = rings.map(ring => ringPoints(building, ring, footprint, center));
  const orientation = building.rings.map(loop => signedArea(loop));

  for (let i = 0; i < rings.length - 1; i++) {
    const lower = rings[i]!, upper = rings[i + 1]!;
    const y0 = lower.y, y1 = upper.y;
    const horizontal = Math.abs(y1 - y0) < 1e-4;
    // 水平环带的朝向由"这一圈是往里收还是往外挑"决定：
    // 收进（上层比例更小）= 退台平台，朝上；外挑（例如大屋顶下沿）= 挑檐底面，朝下。
    const normalY = upper.scale <= lower.scale + 1e-6 ? 1 : -1;
    const below = points[i]!, above = points[i + 1]!;
    for (let l = 0; l < below.length; l++) {
      const from = below[l]!, to = above[l]!;
      const count = Math.min(from.length, to.length);
      for (let k = 0; k < count; k++) {
        const k2 = (k + 1) % count;
        const a0 = from[k]!, a1 = from[k2]!, b0 = to[k]!, b1 = to[k2]!;
        if (horizontal) {
          pushQuadOriented(out,
            [a0[0], y0, a0[1]], [b0[0], y1, b0[1]], [b1[0], y1, b1[1]], [a1[0], y0, a1[1]],
            0, normalY, 0);
          continue;
        }
        const dx = a1[0] - a0[0], dz = a1[1] - a0[1];
        const length = Math.hypot(dx, dz) || 1;
        const sign = (orientation[l] ?? 1) > 0 ? 1 : -1;
        const nx = sign * dz / length, nz = -sign * dx / length;
        pushQuadOriented(out,
          [a0[0], y0, a0[1]], [a1[0], y0, a1[1]], [b1[0], y1, b1[1]], [b0[0], y1, b0[1]],
          nx, 0, nz);
      }
    }
  }

  // 只封顶盖：楼坐在地面上，底盖永远看不见，省 2n−2 个三角/栋（12k 栋是 8 万级）。
  pushCap(out, points[points.length - 1]!, rings[rings.length - 1]!.y, true);
  pushFins(out, building, plan, rings, points);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * 供远景层（`skyline.ts`）复用：按同一套形体语法把一栋"类建筑"loft 成几何。
 *
 * 为什么不复制一份 loft：远景楼和样区内楼必须长得像（同一套退台/塔冠规则），
 * 两份实现一定会漂。返回值**不带** uv / windowSeed / 顶点色（远景层自己加），
 * 也**不进碰撞**（`colliderArrays()` 的调用方只拿 `buildingGeometry()` 的结果）。
 */
export function massingSolidGeometry(building: CityBuilding, plan: MassingPlan): THREE.BufferGeometry {
  return loftGeometry(building, plan);
}

/** 收分曲线（数据给了 `profile` 的地标）：ExtrudeGeometry 60 段 + 按 y 查比例。 */
function taperGeometry(building: CityBuilding, taper: LandmarkProfile): THREE.BufferGeometry {
  const paths = building.rings.map(ring => new THREE.Path(ring.map(([x, z]) => new THREE.Vector2(x, -z))));
  const outline = new THREE.Shape(paths[0]!.getPoints());
  outline.holes = paths.slice(1);
  const geometry = new THREE.ExtrudeGeometry(outline, { depth: building.height, bevelEnabled: false, steps: 60, curveSegments: 1 });
  geometry.rotateX(-Math.PI / 2);
  const positions = geometry.getAttribute('position');
  const center = buildingBounds(building);
  for (let i = 0; i < positions.count; i++) {
    const scale = landmarkScale(taper, positions.getY(i));
    positions.setX(i, center.x + (positions.getX(i) - center.x) * scale);
    positions.setZ(i, center.z + (positions.getZ(i) - center.z) * scale);
  }
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * 立面顶点属性：米制 UV、屋顶/墙面色差、逐窗亮的 seed。
 *
 * 三条路径（loft / 收分 / 旧方盒）共用这一段，避免"某条路径漏了 windowSeed
 * 导致那批楼的窗永远不亮"这种只有夜里才发现的 bug。
 */
function decorateFacade(geometry: THREE.BufferGeometry, building: CityBuilding): THREE.BufferGeometry {
  const positions = geometry.getAttribute('position');
  const normals = geometry.getAttribute('normal'), uv = geometry.getAttribute('uv');
  const colors = new Float32Array(positions.count * 3);
  // 逐窗亮的 seed：同一栋楼所有墙面顶点同一个 0..1 hash，屋顶/底面写 -1（永不亮）。
  const seeds = new Float32Array(positions.count).fill(windowSeed(building.id));
  const tint = 0.88 + [...building.id].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 13 / 100;
  // 幕墙节奏（v3.1）：同一张 atlas，靠 UV 缩放把模块宽从固定 3.2m 变成按用途的 bay
  // （办公 3.0–4.5、住宅 3.6–5.4、商场 6–9…）。**不新增材质/批次**，只是同一张贴图重复得更疏或更密。
  // 数据给了 `facade.bay` 就用数据的基准（参考图量的），再按 id 抖 ±8%：
  // pipeline 目前只给两种基准值，不抖的话同一条街上所有楼是同一个节奏。
  const bay = renderedBay(building);
  const uScale = FACADE_MODULE.width / bay;
  const colorAttribute = new THREE.BufferAttribute(colors, 3);
  const seedAttribute = new THREE.BufferAttribute(seeds, 1);
  for (let i = 0; i < positions.count; i++) {
    const roof = Math.abs(normals.getY(i)) > 0.9;
    if (uv) {
      uv.setXY(i,
        roof ? 0 : (Math.abs(normals.getX(i)) > Math.abs(normals.getZ(i)) ? positions.getZ(i) : positions.getX(i)) * uScale,
        roof ? 0 : positions.getY(i));
    }
    colors.set(roof ? [0.65, 0.7, 0.7] : [tint, tint, tint], i * 3);
    if (roof) seeds[i] = WINDOW_SEED_ROOF;
  }
  // loft 几何没有 uv（省顶点属性），这里补一份：面的 UV 由世界米制 X/Z + 高度决定。
  if (!uv) {
    const values = new Float32Array(positions.count * 2);
    for (let i = 0; i < positions.count; i++) {
      const roof = Math.abs(normals.getY(i)) > 0.9;
      values[i * 2] = roof ? 0 : (Math.abs(normals.getX(i)) > Math.abs(normals.getZ(i)) ? positions.getZ(i) : positions.getX(i)) * uScale;
      values[i * 2 + 1] = roof ? 0 : positions.getY(i);
    }
    geometry.setAttribute('uv', new THREE.BufferAttribute(values, 2));
  }
  geometry.setAttribute('color', colorAttribute);
  geometry.setAttribute(WINDOW_SEED_ATTRIBUTE, seedAttribute);
  geometry.clearGroups();
  return geometry;
}

/**
 * 单栋楼的挤出体块。
 *
 * 三条路径，按优先级：
 * 1. **数据驱动的形体**（`building.massing.tiers`，地标）：逐段 loft，支持扭转/塔冠。
 *    它**压过** `profile` 收分曲线（照片分析比旧的单轴收分更可信）。
 * 2. **收分曲线**（`profile`，或只有平安 id 的旧签名兜底）：60 段平滑收分。
 * 3. **hash 形体**（其余全部楼，12,194 栋走这条）：同一套 loft，环来自 `massingPlan()`。
 *
 * **为什么不再"按顶点高度查比例"**：`ExtrudeGeometry(steps=1)` 只在 `y=0` 与
 * `y=height` 各有一圈顶点，中间的分段根本没有顶点可查；而 `rotateX(-90°)` 出来的
 * 底面 y 是 `-0.000`（负零），`y >= tier.bottom` 一律判假，于是**整栋楼套用了最后一段
 * （塔冠）的比例**——2026-11-23 的 `9537558` 就是把福田所有 24m+ 的楼缩到了 0.4–0.7 倍，
 * 连 `kit.test.ts` 的"走到楼墙前会停住"都因此变红（楼缩进去了，人走到了平安外墙）。
 * loft 按环建面，不再依赖顶点抽稀。
 *
 * `context` 是邻居净空（裙房外扩的护栏），`facadeChunks()` 会传；单楼调用可不传。
 */
export function buildingGeometry(building: CityBuilding, profile?: LandmarkProfile, context?: MassingContext): THREE.BufferGeometry {
  // 数据给了曲线就用曲线的；没给才回落到旧的平安 id 判断（福田行为不变）。
  const taper = profile ?? (building.id === PING_AN_ID ? PING_AN_PROFILE : undefined);
  const explicit = hasExplicitMassing(building);
  const geometry = taper && !explicit
    ? taperGeometry(building, taper)
    : loftGeometry(building, massingPlan(building, context));
  return decorateFacade(geometry, building);
}

/* ───────────────────── 首层带 / 入口（v3.1） ───────────────────── */

/**
 * 首层带 + 入口的**独立视觉几何**（mesh 名 `city-groundband`，1 个 draw call）。
 *
 * 为什么单独一组、不塞进 `facadeChunks()`：
 * 1. 立面是 9 批（3 样式 × 3 色调）共享 atlas 的材质，首层要的是**另一种**材质
 *    （低粗糙度、高反射的通透玻璃 + 深色框），混进去要么多 27 批，要么等于没做；
 * 2. 首层带只给**临街**的楼做（30m 内有路），全城合并成一份几何比按楼塞进桶更省；
 * 3. 入口是**几何凹进**（1.2m 深），放在这里就不会改动立面的 9 批 UV/顶点属性。
 *
 * 碰撞取舍（必须写明，否则下一个 agent 会当成 bug）：
 * - 首层带**外扩 0.12m**（沿轮廓等比），是"店面框"挑出墙面的一条薄边；
 *   立面碰撞仍然在它后面 12cm，玩家撞到的是立面墙——**没有看不见的墙**，也不会卡住。
 * - 入口凹槽**不进碰撞**：门洞宽 6–10m、深 1.2m、无台阶无收窄，碰撞保持外墙平齐，
 *   玩家最多"贴到玻璃前 1.2m"。这比维护第二份碰撞几何安全（AGENTS 硬规则：渲染与碰撞同源）。
 * - 单 JSON 路径会把这份几何**也 bake 进碰撞**（与立面同一套 trimesh 规则），
 *   只是瓦片路径为了 250m 碰撞环的预算不 bake（见 runtime.ts 的注释）。
 */
export function groundBandGeometry(data: CityData, context?: MassingContext, exclude?: ReadonlySet<string>): THREE.BufferGeometry {
  const ctx = context ?? buildMassingContext(data.buildings, data.roads);
  const out: number[] = [];
  const colors: number[] = [];
  for (const building of data.buildings) {
    if (exclude?.has(building.id)) continue;
    const plan = groundPlan(building, ctx.street(building));
    if (!plan.band) continue;
    pushGroundBand(out, colors, building, plan);
  }
  if (!out.length) return emptyGeometry();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
  // 顶点色：玻璃深、竖梃浅。没有分格的单色大面在平光下就是一块"黑板/围挡"，
  // 分格靠几何 + 两种颜色一起读出来（材质见 `groundBandMaterial()`）。
  geometry.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(colors), 3, true));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

/** 首层带外扩（米）：店面框比墙面挑出一道，避免与立面共面 z-fighting。 */
export const GROUND_BAND_PROUD = 0.12;
/** 首层带顶面高度容差：挖门洞时门洞顶到带顶之间至少留这么一条墙。 */
const GROUND_DOOR_GAP = 0.2;

const BAND_COLORS = {
  glass: [0.20, 0.25, 0.28] as const,
  mullion: [0.47, 0.49, 0.50] as const,
  doorGlass: [0.09, 0.12, 0.14] as const,
  canopy: [0.26, 0.28, 0.29] as const,
};

function pushGroundBand(out: number[], colors: number[], building: CityBuilding, plan: GroundPlan): void {
  const center = buildingBounds(building);
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const loop of building.rings) {
    for (const [x, z] of loop) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  const radius = Math.max(maxX - minX, maxZ - minZ) / 2;
  if (!(radius > 0)) return;
  const footprint = footprintScale(building);
  const bandScale = footprint * (1 + GROUND_BAND_PROUD / radius);
  const eaveScale = bandScale + plan.eaveDepth / radius;
  const top = Math.min(plan.bandHeight, Math.max(0, building.height));
  if (top < 1) return;
  const eaveVisible = plan.eaveY > 0.5 && plan.eaveY < top - 0.15;

  const yaw = 0;
  const bandPoints = ringPoints(building, { y: 0, scale: bandScale, rotate: yaw }, 1, center);
  const eavePoints = ringPoints(building, { y: 0, scale: eaveScale, rotate: yaw }, 1, center);
  const orientation = building.rings.map(loop => signedArea(loop));
  const entrance = plan.entrance;
  const doorTop = entrance ? Math.min(entrance.height, top - GROUND_DOOR_GAP) : 0;

  for (let l = 0; l < bandPoints.length; l++) {
    const loop = bandPoints[l]!;
    const eaveLoop = eavePoints[l]!;
    const count = Math.min(loop.length, eaveLoop.length);
    // 挑檐只做"临街的那几面"，不做整圈（Lead：临街三面即可，不必四面）。
    // 为什么按高度收：南山 7.6k 栋临街楼里一大半是 <18m 的低层，整圈挑檐会白烧 5 万+ 三角；
    // 低层只在入口那一面做，一条檐口线就够读。
    const eaveEdges = new Set<number>();
    if (eaveVisible && l === 0 && building.height >= 10) {
      const centerEdge = plan.entrance ? plan.entrance.edge : 0;
      const span = building.height >= 60 ? 1 : 0;
      for (let d = -span; d <= span; d++) eaveEdges.add(((centerEdge + d) % count + count) % count);
    } else if (eaveVisible && l > 0) {
      // 内院孔洞不做挑檐（看不见，还会在院内多一道亮边）。
    }
    for (let k = 0; k < count; k++) {
      const k2 = (k + 1) % count;
      const a = loop[k]!, b = loop[k2]!;
      const ea = eaveLoop[k]!, eb = eaveLoop[k2]!;
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const length = Math.hypot(dx, dz) || 1;
      const uxEdge = dx / length, uzEdge = dz / length;
      const sign = (orientation[l] ?? 1) > 0 ? 1 : -1;
      const nx = sign * dz / length, nz = -sign * dx / length;
      const carve = entrance && l === 0 && k === entrance.edge && doorTop > 0.5;

      if (!carve) {
        // 首层墙面（0 → top）
        pushQuadColored(out, colors,
          [a[0], 0, a[1]], [b[0], 0, b[1]], [b[0], top, b[1]], [a[0], top, a[1]],
          nx, 0, nz, BAND_COLORS.glass);
      } else {
        pushDoorway(out, colors, a, b, { nx, nz }, plan.entrance!, doorTop, top);
      }
      // 竖梃 + 横档（只做外轮廓）：把整条带切成幕墙分格，否则近距离就是一块黑板。
      // 支出墙面 0.03m、宽 0.12m；间距按本楼 bay（2.5–8m）。
      if (l === 0 && length > 2.5) {
        const step = Math.max(2.5, Math.min(8, plan.bay));
        const mullions = Math.max(1, Math.floor(length / step));
        for (let m = 1; m < mullions; m++) {
          const t = (m / mullions) * length;
          const x0 = a[0] + uxEdge * t, z0 = a[1] + uzEdge * t;
          pushQuadColored(out, colors,
            [x0 - uxEdge * 0.06 + nx * 0.03, 0.15, z0 - uzEdge * 0.06 + nz * 0.03],
            [x0 + uxEdge * 0.06 + nx * 0.03, 0.15, z0 + uzEdge * 0.06 + nz * 0.03],
            [x0 + uxEdge * 0.06 + nx * 0.03, top - 0.1, z0 + uzEdge * 0.06 + nz * 0.03],
            [x0 - uxEdge * 0.06 + nx * 0.03, top - 0.1, z0 - uzEdge * 0.06 + nz * 0.03],
            nx, 0, nz, BAND_COLORS.mullion);
        }
        const transomY = top * 0.62;
        pushQuadColored(out, colors,
          [a[0] + nx * 0.03, transomY - 0.06, a[1] + nz * 0.03],
          [b[0] + nx * 0.03, transomY - 0.06, b[1] + nz * 0.03],
          [b[0] + nx * 0.03, transomY + 0.06, b[1] + nz * 0.03],
          [a[0] + nx * 0.03, transomY + 0.06, a[1] + nz * 0.03],
          nx, 0, nz, BAND_COLORS.mullion);
      }

      // 4.2m 出挑薄檐：单面朝下的水平环带（从街上看是首层上方的一条阴影线）。
      if (eaveEdges.has(k)) {
        pushQuadColored(out, colors,
          [a[0], plan.eaveY, a[1]], [b[0], plan.eaveY, b[1]],
          [eb[0], plan.eaveY, eb[1]], [ea[0], plan.eaveY, ea[1]],
          0, -1, 0, BAND_COLORS.canopy);
      }
    }
  }
}

/**
 * 门洞：把墙上一段挖成 1.2m 深的凹槽，并加 3.5m 高的雨棚薄板。
 *
 * 几何（全部在首层带这份几何里，**不进碰撞**）：
 * - 门洞两侧的墙垛（a→p0、p1→b）与门洞上方的墙（p0→p1，doorTop→bandTop）；
 * - 凹槽后墙（在 p0/p1 内缩 depth 处），朝向街道；
 * - 两侧门洞壁（jamb）与门楣底面（朝下）；
 * - 雨棚：门洞高度处向街外挑 canopyDepth 的单面板（朝下）。
 * 三角数：2+2+2+2+4+2+2 = 16。
 */
function pushDoorway(
  out: number[],
  colors: number[],
  a: readonly [number, number],
  b: readonly [number, number],
  normal: { nx: number; nz: number },
  door: NonNullable<GroundPlan['entrance']>,
  doorTop: number,
  bandTop: number,
): void {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const length = Math.hypot(dx, dz);
  if (!(length > 0.1)) return;
  const ux = dx / length, uz = dz / length;
  // 门洞沿边居中：左右各留 (length − width)/2 的墙垛。
  const half = Math.min(door.width, length - 1) / 2;
  const midX = (a[0] + b[0]) / 2, midZ = (a[1] + b[1]) / 2;
  const p0: [number, number] = [midX - ux * half, midZ - uz * half];
  const p1: [number, number] = [midX + ux * half, midZ + uz * half];
  const { nx, nz } = normal;
  // 内缩方向 = 外法线的反向。
  const inX = -nx * door.depth, inZ = -nz * door.depth;
  const q0: [number, number] = [p0[0] + inX, p0[1] + inZ];
  const q1: [number, number] = [p1[0] + inX, p1[1] + inZ];

  // 左/右墙垛（整段首层高）。
  pushQuadColored(out, colors, [a[0], 0, a[1]], [p0[0], 0, p0[1]], [p0[0], bandTop, p0[1]], [a[0], bandTop, a[1]], nx, 0, nz, BAND_COLORS.glass);
  pushQuadColored(out, colors, [p1[0], 0, p1[1]], [b[0], 0, b[1]], [b[0], bandTop, b[1]], [p1[0], bandTop, p1[1]], nx, 0, nz, BAND_COLORS.glass);
  // 门洞上方墙。
  pushQuadColored(out, colors, [p0[0], doorTop, p0[1]], [p1[0], doorTop, p1[1]], [p1[0], bandTop, p1[1]], [p0[0], bandTop, p0[1]], nx, 0, nz, BAND_COLORS.glass);
  // 凹槽后墙（朝街）。
  pushQuadColored(out, colors, [q0[0], 0, q0[1]], [q1[0], 0, q1[1]], [q1[0], doorTop, q1[1]], [q0[0], doorTop, q0[1]], nx, 0, nz, BAND_COLORS.doorGlass);
  // 两侧门洞壁：法线沿边方向（一正一负）。
  pushQuadColored(out, colors, [p0[0], 0, p0[1]], [q0[0], 0, q0[1]], [q0[0], doorTop, q0[1]], [p0[0], doorTop, p0[1]], ux, 0, uz, BAND_COLORS.mullion);
  pushQuadColored(out, colors, [q1[0], 0, q1[1]], [p1[0], 0, p1[1]], [p1[0], doorTop, p1[1]], [q1[0], doorTop, q1[1]], -ux, 0, -uz, BAND_COLORS.mullion);
  // 门楣底面（朝下）。
  pushQuadColored(out, colors, [p0[0], doorTop, p0[1]], [q0[0], doorTop, q0[1]], [q1[0], doorTop, q1[1]], [p1[0], doorTop, p1[1]], 0, -1, 0, BAND_COLORS.canopy);
  // 雨棚：向街外挑的薄板，单面朝下（贴图/灯光都不参与，远景只是一条横线）。
  const cw = half + 0.6;
  const co = door.canopyDepth;
  pushQuadColored(out, colors,
    [midX - ux * cw, doorTop, midZ - uz * cw],
    [midX + ux * cw, doorTop, midZ + uz * cw],
    [midX + ux * cw + nx * co, doorTop, midZ + uz * cw + nz * co],
    [midX - ux * cw + nx * co, doorTop, midZ - uz * cw + nz * co],
    0, -1, 0, BAND_COLORS.canopy);
}

export interface FacadeChunk {
  geometry: THREE.BufferGeometry;
  style: FacadeStyle;
  tint: FacadeTint;
}

/**
 * 立面分桶：`样式 × 色调`，最多 3×3 = 9 批。
 *
 * 为什么不再按四象限分：色调分桶已经让批次从 3 涨到 9，再叠四象限会到 36 批；
 * 36 批虽然仍在预算内，但**合并成 9 批的 draw call 更少、且每批仍然只有一种材质**。
 * 视锥剔除的粒度换 draw call 数量，这个交易在 2~4km 的城市尺度上是划算的。
 * （`buildingChunks()` 仍保留四象限分桶，给低层几何/碰撞测试用。）
 */
export function facadeChunks(data: CityData, exclude?: ReadonlySet<string>): FacadeChunk[] {
  const profiles = landmarkProfiles(data);
  const landmarkIds = new Set(profiles.keys());
  // 裙房外扩的护栏：整份场景建一次净空索引（见 `massing.ts#buildMassingContext`）。
  // 福田/南山的楼间距常常只有 2–4m，没有这一步 1.12× 的裙房会压进隔壁楼体。
  const context = buildMassingContext(data.buildings, data.roads);
  // 壳内体量在 LOD0 由壳体表达（见 `shellCoveredBuildingIds`）：这里跳过它们的方盒，
  // 但 buildings[]/counts 一个不动，LOD1 的 `lod1Geometry()` 也照旧画盒子。
  const covered = shellCoveredBuildingIds(data);
  const buckets = new Map<string, { style: FacadeStyle; tint: FacadeTint; parts: THREE.BufferGeometry[] }>();
  for (const building of data.buildings) {
    if (covered.has(building.id) || exclude?.has(building.id)) continue;
    const style = facadeStyle(building, landmarkIds);
    const tint = facadeTint(building.id);
    const key = `${style}:${tint}`;
    const bucket = buckets.get(key) ?? { style, tint, parts: [] };
    bucket.parts.push(buildingGeometry(building, profiles.get(building.id), context));
    buckets.set(key, bucket);
  }
  const chunks: FacadeChunk[] = [];
  for (const { style, tint, parts } of buckets.values()) {
    if (!parts.length) continue;
    const geometry = mergeParts(parts);
    if (!hasPositions(geometry)) { geometry.dispose(); continue; }
    chunks.push({ geometry, style, tint });
  }
  return chunks;
}

export function buildingChunks(data: CityData): THREE.BufferGeometry[] {
  const profiles = landmarkProfiles(data);
  const context = buildMassingContext(data.buildings, data.roads);
  const buckets = new Map<string, THREE.BufferGeometry[]>();
  for (const building of data.buildings) {
    const ring = building.rings[0]!;
    const x = ring.reduce((sum, p) => sum + p[0], 0) / ring.length;
    const z = ring.reduce((sum, p) => sum + p[1], 0) / ring.length;
    const key = `${x < 0 ? 0 : 1}:${z < 0 ? 0 : 1}`;
    const bucket = buckets.get(key) ?? [];
    bucket.push(buildingGeometry(building, profiles.get(building.id), context));
    buckets.set(key, bucket);
  }
  return [...buckets.values()].map(parts => mergeParts(parts));
}

export function roadGeometry(roads: CityRoad[]): THREE.BufferGeometry {
  const positions: number[] = [];
  for (const road of roads) {
    for (let i = 1; i < road.points.length; i++) {
      const a = road.points[i - 1]!;
      const b = road.points[i]!;
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const length = Math.hypot(dx, dz);
      if (length < 0.01) continue;
      const nx = -dz / length * road.width / 2, nz = dx / length * road.width / 2;
      const corners = [[a[0] + nx, a[1] + nz], [b[0] + nx, b[1] + nz],
        [b[0] - nx, b[1] - nz], [a[0] - nx, a[1] - nz]];
      for (const index of [0, 1, 2, 0, 2, 3]) {
        const p = corners[index]!;
        positions.push(p[0]!, road.walkway ? 0.018 : 0.012, p[1]!);
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const uv: number[] = [];
  for (let i = 0; i < positions.length; i += 3) uv.push(positions[i]!, positions[i + 2]!);
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

/** 人行道抬高 0.035m：高于沥青(0.012)/步道(0.018)，低于铺装顶(0.12)，不参与碰撞。 */
export const SIDEWALK_HEIGHT = 0.035;

/** 人行道宽度 1.2–1.8m：按道路 id 稳定取（同一条路每次一样，不是运行时随机）。 */
export function sidewalkWidth(roadId: string): number {
  return 1.2 + (stableHash(roadId) % 7) * 0.1;
}

/**
 * 道路两侧的人行道条带（合并成一个 mesh）。
 *
 * 只铺**车行道**（`walkway=false` 且宽度 ≥7m）：步道本身就是铺装，再加一条会重叠。
 * 只贴浅灰面、不进碰撞——人行道是视觉层，玩家脚下还是原来的地面/铺装。
 */
export function sidewalkGeometry(roads: CityRoad[]): THREE.BufferGeometry {
  const positions: number[] = [], uvs: number[] = [];
  const quad = (a: Point2, b: Point2, c: Point2, d: Point2): void => {
    for (const [x, z] of [a, b, c, a, c, d]) {
      positions.push(x, SIDEWALK_HEIGHT, z);
      uvs.push(x, z);
    }
  };
  for (const road of roads) {
    if (road.walkway || road.width < 7) continue;
    const width = sidewalkWidth(road.id);
    for (let i = 1; i < road.points.length; i++) {
      const a = road.points[i - 1]!, b = road.points[i]!;
      const dx = b[0] - a[0], dz = b[1] - a[1], length = Math.hypot(dx, dz);
      if (length < 0.5) continue;
      const nx = -dz / length, nz = dx / length;
      const inner = road.width / 2, outer = inner + width;
      for (const side of [1, -1] as const) {
        const aIn: Point2 = [a[0] + nx * inner * side, a[1] + nz * inner * side];
        const bIn: Point2 = [b[0] + nx * inner * side, b[1] + nz * inner * side];
        const bOut: Point2 = [b[0] + nx * outer * side, b[1] + nz * outer * side];
        const aOut: Point2 = [a[0] + nx * outer * side, a[1] + nz * outer * side];
        // 绕序按边侧翻转，保证法线朝上（否则从上方看是背面，直接消失）。
        // 判据：u×v 的 y 分量 = u_z·v_x − u_x·v_z > 0。
        if (side > 0) quad(aIn, aOut, bOut, bIn);
        else quad(aIn, bIn, bOut, aOut);
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

/** 画在车行道上的车辆数（8–12 辆；候选不足时按实际数量）。 */
export const CAR_COUNT = 10;
const CAR_SURFACE = 0.012;
const CAR_COLORS = [0xb9c2c7, 0x2f3d4a, 0x8a2f2f, 0xd8d8d2, 0x35505e, 0x7a7f86];

export interface CarPlacement {
  x: number;
  z: number;
  yaw: number;
  color: number;
}

function distanceToSegment(px: number, pz: number, a: Point2, b: Point2): number {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const lengthSq = dx * dx + dz * dz;
  const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / lengthSq));
  return Math.hypot(px - (a[0] + dx * t), pz - (a[1] + dz * t));
}

interface BuildingBox { minX: number; maxX: number; minZ: number; maxZ: number }

/** 一次预处理所有建筑的包围盒：车辆净空检查要扫几百个候选 × 几千栋楼，不能每次都重算轮廓。 */
function buildingBoxes(buildings: CityBuilding[]): BuildingBox[] {
  return buildings.map(building => {
    const ring = building.rings[0]!;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const [x, z] of ring) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    return { minX, maxX, minZ, maxZ };
  });
}

/** 车心到最近建筑轮廓的净空是否足够（包围盒粗筛 + 只在附近算精确距离）。 */
function clearOfBuildings(buildings: CityBuilding[], boxes: BuildingBox[], x: number, z: number, clearance: number): boolean {
  for (let index = 0; index < buildings.length; index++) {
    const box = boxes[index]!;
    if (x < box.minX - clearance || x > box.maxX + clearance || z < box.minZ - clearance || z > box.maxZ + clearance) continue;
    for (const ring of buildings[index]!.rings) {
      for (let i = 0; i < ring.length; i++) {
        if (distanceToSegment(x, z, ring[i]!, ring[(i + 1) % ring.length]!) <= clearance) return false;
      }
    }
  }
  return true;
}

/**
 * 静态低模车的位置：只挑车行道里最长的路段中点，按 id 排序后等距取 `count` 辆。
 *
 * 不随机、不逐帧更新。车心离最近楼墙至少 `半路宽 + 4m`，避免车头插进建筑；
 * 水面/超出 bbox 的路段不在候选里（道路本身已裁到 bbox，海面在 bbox 之外）。
 * `count` 可覆盖：整城（单 JSON）取 10 辆，瓦片如果想按片撒车就传 1–2。
 */
export function carPlacements(data: CityData, count = CAR_COUNT): CarPlacement[] {
  const candidates: { id: string; x: number; z: number; yaw: number }[] = [];
  const boxes = buildingBoxes(data.buildings);
  for (const road of data.roads) {
    if (road.walkway || road.width < 10) continue;
    let best = { length: 0, x: 0, z: 0, yaw: 0 };
    for (let i = 1; i < road.points.length; i++) {
      const a = road.points[i - 1]!, b = road.points[i]!;
      const dx = b[0] - a[0], dz = b[1] - a[1], length = Math.hypot(dx, dz);
      if (length <= best.length) continue;
      best = { length, x: (a[0] + b[0]) / 2, z: (a[1] + b[1]) / 2, yaw: Math.atan2(dx, dz) };
    }
    if (best.length < 40) continue;
    if (!clearOfBuildings(data.buildings, boxes, best.x, best.z, road.width / 2 + 4)) continue;
    candidates.push({ id: road.id, x: best.x, z: best.z, yaw: best.yaw });
  }
  // 按 id 排：id 是 OSM 实体编号，稳定且与文件顺序无关。
  candidates.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const pick = Math.min(count, candidates.length);
  if (!pick) return [];
  const step = candidates.length / pick;
  const placements: CarPlacement[] = [];
  for (let i = 0; i < pick; i++) {
    const candidate = candidates[Math.floor(i * step)]!;
    placements.push({ x: candidate.x, z: candidate.z, yaw: candidate.yaw, color: CAR_COLORS[i % CAR_COLORS.length]! });
  }
  return placements;
}

function paint(geometry: THREE.BufferGeometry, color: number): THREE.BufferGeometry {
  const count = geometry.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  const c = new THREE.Color(color);
  for (let i = 0; i < colors.length; i += 3) colors.set([c.r, c.g, c.b], i);
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geometry;
}

/**
 * 把一组静态车（位置/朝向/颜色）合并成一个几何：车身 + 车顶两个盒子，每辆 24 三角。
 *
 * 单 JSON 路径一次给 10 辆；瓦片路径由 `TileStreamer` 收集**已加载 LOD0 片**的候选后
 * 调这个函数，全局仍然只有 **1 个 `city-cars` mesh**（不是每片 +1 批，否则 9 片会到 126）。
 */
export function carGeometryFromPlacements(placements: readonly CarPlacement[]): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (const placement of placements) {
    const body = paint(new THREE.BoxGeometry(1.85, 0.62, 4.3).translate(0, CAR_SURFACE + 0.18 + 0.31, 0), placement.color);
    const roofColor = new THREE.Color(placement.color).multiplyScalar(0.82).getHex();
    const roof = paint(new THREE.BoxGeometry(1.6, 0.5, 2.4).translate(0, CAR_SURFACE + 0.18 + 0.62 + 0.25, -0.2), roofColor);
    for (const part of [body, roof]) {
      part.rotateY(placement.yaw);
      part.translate(placement.x, 0, placement.z);
      parts.push(part);
    }
  }
  return mergeParts(parts);
}

/** 车身 + 车顶两个盒子的低模车，全部合并成一个静态 mesh；不参与碰撞。 */
export function carGeometry(data: CityData, count = CAR_COUNT): THREE.BufferGeometry {
  return carGeometryFromPlacements(carPlacements(data, count));
}

// ───────────────────────────── 程序化壳体（春茧） ─────────────────────────────

/**
 * 壳体网格参数。壳体本身的中心/半径/高度来自数据（`CityLandmark.shell`），
 * 这里只放"怎么分格、肋条多粗"的程序化参数——换街区/换地标不用改代码。
 */
export const SHELL = {
  /** 环向分段（θ）：128 段在 350m 壳上约 9m 一段。 */
  segments: 128,
  /** 径向分段（v 从壳顶到壳沿）。 */
  rings: 24,
  /** 每族肋条数默认 28 → 两族共 56 条交叉成菱形网格。 */
  ribs: 28,
  /** 肋条截面：宽 0.9m、厚 0.5m。远景里细于 0.5m 的肋条会糊进面板。 */
  ribWidth: 0.9,
  ribThickness: 0.5,
  /** 肋条整体外移：共面会 z-fighting，浮起来才像"肋"而不是画在膜上的线。 */
  ribLift: 0.28,
  /** 肋条折线步长（米）：12m 一段在 350m 壳上看不出棱角，也不把三角形堆满。 */
  ribStep: 12,
  /** 两瓣之间的凹槽：深度按壳顶比例、半宽按 rx 比例（0.24 ≈ 43m 宽的浅槽）。 */
  valleyDepth: 0.28,
  valleyWidth: 0.24,
  /** 法线用有限差分（米）；斜率上限（≈80°）挡住壳沿的无穷梯度。 */
  normalStep: 1.5,
  normalMaxSlope: 6,
} as const;

/**
 * 凹槽系数让壳面矮了 `(1 - valleyDepth)`：这里求"高度因子"的实际最大值，
 * 用它把整片壳归一——**数据里的 `height` 就是真实壳顶高度**，而不是一个被凹槽
 * 偷偷削掉 20% 的名义值。
 *
 * 为什么最大值一定落在 z=0 那条线上：凹槽只随 x 变化，固定 dx 时
 * `√(1-v²)` 在 dz=0 取最大；所以对 u=dx/rx 采样 200 点即可（只算一次）。
 */
const SHELL_CREST = ((): number => {
  let max = 0;
  for (let i = 0; i <= 200; i++) {
    const u = i / 200;
    const factor = Math.sqrt(Math.max(0, 1 - u * u)) *
      (1 - SHELL.valleyDepth * Math.exp(-((u / SHELL.valleyWidth) ** 2)));
    if (factor > max) max = factor;
  }
  return max;
})();

/**
 * 壳面高度（米）。`v² = ((x-cx)/rx)² + ((z-cz)/rz)²`：
 *
 * - `y = H·√(1-v²)`：椭球的**上半壳**，壳沿 y=0（不是球、也不是半球盖在地面上）；
 * - 再乘一条沿 x 的浅凹槽：把"两馆"读成**两瓣相连**，而不是一个大圆包。
 *   凹槽是连续函数（高斯），所以壳面没有折痕，肋条跨过去也是平滑的；
 * - 最后按 `SHELL_CREST` 归一：壳顶（两瓣的脊）正好等于 `height`，凹槽处的鞍部约 0.8H。
 *
 * `v ≥ 1` 返回 0：调用方拿到的点一定在 y≥0 的上半壳里。
 */
export function shellHeightAt(spec: CityShell, x: number, z: number): number {
  const dx = (x - spec.center[0]) / spec.radii[0];
  const dz = (z - spec.center[1]) / spec.radii[1];
  const v2 = dx * dx + dz * dz;
  if (v2 >= 1) return 0;
  const valley = 1 - SHELL.valleyDepth * Math.exp(-((dx / SHELL.valleyWidth) ** 2));
  return spec.height * Math.sqrt(1 - v2) * valley / SHELL_CREST;
}

/**
 * 壳面法线（**朝外朝上**）：高度场 `y = h(x,z)` 的梯度方向。
 *
 * 为什么用有限差分而不是解析式：凹槽是高斯、壳沿是 √ 的无穷梯度，解析式要分好几段；
 * 差分只要 4 次取值，且斜率上限天然把壳沿的奇点压住（否则壳沿法线会是 NaN）。
 */
function shellNormalAt(spec: CityShell, x: number, z: number, out: [number, number, number]): void {
  const step = SHELL.normalStep;
  let gx = (shellHeightAt(spec, x + step, z) - shellHeightAt(spec, x - step, z)) / (2 * step);
  let gz = (shellHeightAt(spec, x, z + step) - shellHeightAt(spec, x, z - step)) / (2 * step);
  const slope = Math.hypot(gx, gz);
  if (slope > SHELL.normalMaxSlope) {
    const k = SHELL.normalMaxSlope / slope;
    gx *= k; gz *= k;
  }
  const length = Math.hypot(gx, 1, gz);
  out[0] = -gx / length; out[1] = 1 / length; out[2] = -gz / length;
}

/**
 * 壳体面板：极点扇形 + 环带四边形，索引化、**平滑法线**、无 uv（材质是纯色半透明）。
 *
 * 为什么是椭圆极坐标而不是高度场方格：壳沿必须正好落在数据给的椭圆上（方格会在
 * 壳沿留锯齿）；壳顶退化成一个点，用扇形收口比一堆退化四边形干净。
 */
export function shellPanelGeometry(spec: CityShell): THREE.BufferGeometry {
  const { segments, rings } = SHELL;
  const [cx, cz] = spec.center;
  const [rx, rz] = spec.radii;
  const positions: number[] = [], normals: number[] = [];
  const normal: [number, number, number] = [0, 1, 0];
  const push = (x: number, y: number, z: number): number => {
    const index = positions.length / 3;
    positions.push(x, y, z);
    shellNormalAt(spec, x, z, normal);
    normals.push(normal[0], normal[1], normal[2]);
    return index;
  };
  const ringStart: number[] = [];
  const apex = push(cx, shellHeightAt(spec, cx, cz), cz);
  for (let j = 1; j <= rings; j++) {
    ringStart[j] = positions.length / 3;
    const v = j / rings;
    for (let i = 0; i < segments; i++) {
      const theta = (i / segments) * Math.PI * 2;
      const x = cx + rx * v * Math.cos(theta);
      const z = cz + rz * v * Math.sin(theta);
      push(x, shellHeightAt(spec, x, z), z);
    }
  }
  const at = (j: number, i: number): number => ringStart[j]! + (i % segments);
  const index: number[] = [];
  for (let i = 0; i < segments; i++) index.push(apex, at(1, i), at(1, i + 1));
  for (let j = 1; j < rings; j++) {
    for (let i = 0; i < segments; i++) {
      index.push(at(j, i), at(j, i + 1), at(j + 1, i + 1), at(j, i), at(j + 1, i + 1), at(j + 1, i));
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setIndex(index);
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * 一条肋条在椭圆平面里的位置：`sign` 是族（+1 斜向 `/`、−1 斜向 `\`），
 * `s` 是法向偏移（米），`t0/t1` 是沿线方向的起止参数（米）。
 */
export interface ShellRibSpan {
  sign: 1 | -1;
  s: number;
  t0: number;
  t1: number;
}

/**
 * 把两条 ±45° 的等值线族裁到椭圆平面里（纯数学，可单独断言）。
 *
 * 直线 `(dx ± dz)/√2 = s` 与椭圆 `(dx/rx)²+(dz/rz)²=1` 联立得到一元二次方程：
 * `A·t² + B·t + C = 0`，`A = 1/(2rx²)+1/(2rz²)`、`B = s·(1/rx²−1/rz²)`、`C = s²A−1`。
 * 两族的 A/B 相同，差别只在切向/法向，所以先算一次再各建一遍几何。
 * 判别式 ≤0 或弦长 <6m 的线直接丢掉（退化成切点的线只会留一个点，画不出肋）。
 */
export function shellRibSpans(spec: CityShell): ShellRibSpan[] {
  const ribs = Math.max(2, Math.round(spec.ribs ?? SHELL.ribs));
  const [rx, rz] = spec.radii;
  const halfSpan = Math.hypot(rx, rz) * Math.SQRT1_2;
  const quadraticA = 0.5 / (rx * rx) + 0.5 / (rz * rz);
  const quadraticB = 1 / (rx * rx) - 1 / (rz * rz);
  const spans: ShellRibSpan[] = [];
  const step = 2 * halfSpan / ribs;
  for (const sign of [1, -1] as const) {
    for (let k = 0; k < ribs; k++) {
      // 0.5 偏移：避免 s=±halfSpan 的退化切线（只在椭圆上切一个点）。
      const s = -halfSpan + (k + 0.5) * step;
      const b = s * quadraticB;
      const c = s * s * quadraticA - 1;
      const discriminant = b * b - 4 * quadraticA * c;
      if (discriminant <= 0) continue;
      const root = Math.sqrt(discriminant);
      const t0 = (-b - root) / (2 * quadraticA), t1 = (-b + root) / (2 * quadraticA);
      if (t1 - t0 < 6) continue;
      spans.push({ sign, s, t0, t1 });
    }
  }
  return spans;
}

/**
 * 壳体肋条：两族 ±45° 的等值线（`(dx±dz)/√2 = s`），裁到数据给的椭圆平面内，沿壳面起伏。
 *
 * 为什么是两族斜线而不是经纬线：经纬线会全部收在壳顶一个点上，看着像雷达罩；
 * 斜向交叉的菱形网格才是"蚕茧/编织壳"的读法。每条肋的起止参数来自 `shellRibSpans()`，
 * 端点正好落在壳沿（y=0），不会悬在半空中。
 *
 * 每段是 4 个侧面组成的细方条（8 三角），沿法线外移 `ribLift`，平直法线保证棱角清楚。
 * **纯视觉**：不进 `colliderArrays()`，也不 bake。
 */
export function shellRibGeometry(spec: CityShell): THREE.BufferGeometry {
  const [cx, cz] = spec.center;
  const a = Math.SQRT1_2;
  const positions: number[] = [], normals: number[] = [];
  const normal: [number, number, number] = [0, 1, 0];
  const lift = SHELL.ribLift + SHELL.ribThickness / 2;
  const halfWidth = SHELL.ribWidth / 2, halfThickness = SHELL.ribThickness / 2;

  const triangle = (ax: number, ay: number, az: number, bx: number, by: number, bz: number,
    dx: number, dy: number, dz: number): void => {
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = dx - ax, e2y = dy - ay, e2z = dz - az;
    let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const length = Math.hypot(nx, ny, nz) || 1;
    nx /= length; ny /= length; nz /= length;
    positions.push(ax, ay, az, bx, by, bz, dx, dy, dz);
    normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  };
  /** 一个四边形（4 个角，各 3 个数）拆两个三角；绕序无所谓（材质 DoubleSide，法线由几何算）。 */
  const quad = (q: readonly number[]): void => {
    triangle(q[0]!, q[1]!, q[2]!, q[3]!, q[4]!, q[5]!, q[6]!, q[7]!, q[8]!);
    triangle(q[0]!, q[1]!, q[2]!, q[6]!, q[7]!, q[8]!, q[9]!, q[10]!, q[11]!);
  };
  /** 一个采样点的 4 个截面角（外/内 × 左右），12 个数。 */
  const section = (x: number, y: number, z: number, tx: number, tz: number): number[] => {
    shellNormalAt(spec, x, z, normal);
    const nx = normal[0], ny = normal[1], nz = normal[2];
    // 横向 = 壳面法线 × 肋条的水平走向：与壳面相切、垂直于肋条，宽度方向才不会穿面。
    let bx = ny * tz, by = nz * tx - nx * tz, bz = -ny * tx;
    const length = Math.hypot(bx, by, bz) || 1;
    bx /= length; by /= length; bz /= length;
    const ox = x + nx * lift, oy = y + ny * lift, oz = z + nz * lift;
    return [
      ox + bx * halfWidth + nx * halfThickness, oy + by * halfWidth + ny * halfThickness, oz + bz * halfWidth + nz * halfThickness,
      ox - bx * halfWidth + nx * halfThickness, oy - by * halfWidth + ny * halfThickness, oz - bz * halfWidth + nz * halfThickness,
      ox - bx * halfWidth - nx * halfThickness, oy - by * halfWidth - ny * halfThickness, oz - bz * halfWidth - nz * halfThickness,
      ox + bx * halfWidth - nx * halfThickness, oy + by * halfWidth - ny * halfThickness, oz + bz * halfWidth - nz * halfThickness,
    ];
  };

  for (const { sign, s, t0, t1 } of shellRibSpans(spec)) {
    // sign=+1：`(dx+dz)/√2 = s` 的等值线；sign=-1：`(dx-dz)/√2 = s`。两族方向互为镜像。
    const px = a, pz = sign * a;        // 法向：这条线离中心多远
    const tx = a, tz = -sign * a;       // 沿线方向
    const span = t1 - t0;
    const steps = Math.max(2, Math.ceil(span / SHELL.ribStep));
    let previous: number[] | null = null;
    for (let i = 0; i <= steps; i++) {
      const t = t0 + span * i / steps;
      const x = cx + s * px + t * tx;
      const z = cz + s * pz + t * tz;
      const current = section(x, shellHeightAt(spec, x, z), z, tx, tz);
      if (previous) {
        for (let side = 0; side < 4; side++) {
          const next = (side + 1) % 4;
          quad([
            previous[side * 3]!, previous[side * 3 + 1]!, previous[side * 3 + 2]!,
            previous[next * 3]!, previous[next * 3 + 1]!, previous[next * 3 + 2]!,
            current[next * 3]!, current[next * 3 + 1]!, current[next * 3 + 2]!,
            current[side * 3]!, current[side * 3 + 1]!, current[side * 3 + 2]!,
          ]);
        }
      }
      previous = current;
    }
  }
  if (!positions.length) return emptyGeometry();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.computeBoundingSphere();
  return geometry;
}

/** 一个壳体的两层几何：半透明面板 + 白色肋条（两个 mesh、两个材质 = 2 draw call）。 */
export interface ShellParts {
  panels: THREE.BufferGeometry;
  ribs: THREE.BufferGeometry;
}

export function shellGeometry(spec: CityShell): ShellParts {
  return { panels: shellPanelGeometry(spec), ribs: shellRibGeometry(spec) };
}

// ───────────────────────────── 双塔连廊（腾讯滨海） ─────────────────────────────

/**
 * 连廊网格参数。跨度/朝向/高度全部由两栋楼的真实轮廓算（见 `bridgeSpans`），
 * 这里只放"桥面多厚、栏杆多高、往楼里咬多深"这类纯视觉参数。
 */
export const BRIDGE = {
  /** 桥面板厚（米）：真实连廊是两层通高的体量，这里按"看得见的楼板"取 2.4m。 */
  deckThickness: 2.4,
  /** 栏杆高（米）：没有栏杆的桥面在 100m 高空像一块飘着的板。 */
  railHeight: 1.1,
  /** 栏杆外沿相对桥面宽的收进（米），让桥面边沿露出来一条。 */
  railInset: 0.35,
  /** 两端咬进楼体的深度（米）：只贴外墙会在轮廓凹凸处露出缝隙。 */
  embedDepth: 6,
  /** 桥面分段（沿跨度）：弯曲轮廓下分段才贴合，直轮廓 1 段就够。 */
  segments: 12,
  /** 桥面离楼顶的最小净空（米）：桥不能顶穿楼顶。 */
  roofClearance: 6,
} as const;

/** 一座连廊在世界坐标里的实际跨度：两端点、朝向、高度、长度。 */
export interface BridgeSpan {
  /** 起点（`from` 那栋楼的外墙内侧点）。 */
  start: [number, number, number];
  /** 终点（`to` 那栋楼的外墙内侧点）。 */
  end: [number, number, number];
  /** 连廊水平朝向的单位向量 [ux, uz]（从 start 指向 end）。 */
  direction: [number, number];
  /** 桥面宽（米）。 */
  width: number;
  /** 桥面中心线高度（米）。 */
  height: number;
  /** 两墙之间的净跨度（米）。 */
  span: number;
  /** 名称，原样带出方便测试定位。 */
  name: string;
  /** 公开资料给的楼层区间 [首层, 末层]，原样带出（测试核对高度与楼层的关系）。 */
  levels: [number, number];
}

function buildingById(buildings: readonly CityBuilding[], id: string): CityBuilding | undefined {
  return buildings.find(building => building.id === id);
}

/** 轮廓质心（面积加权不是必须：连廊只用它定"楼内一点"，外接中心足够稳且便宜）。 */
function ringCentroid(ring: readonly Point2[]): [number, number] {
  let x = 0, z = 0;
  for (const [px, pz] of ring) { x += px; z += pz; }
  return [x / ring.length, z / ring.length];
}

/** 射线与线段求交，返回参数 t（0..1）或 null；用于"从楼内一点射出，打到哪面墙"。 */
function raySegmentT(px: number, pz: number, ux: number, uz: number,
  ax: number, az: number, bx: number, bz: number): number | null {
  const ex = bx - ax, ez = bz - az;
  const denominator = ux * ez - uz * ex;
  if (Math.abs(denominator) < 1e-9) return null;
  const qx = ax - px, qz = az - pz;
  const t = (qx * ez - qz * ex) / denominator;
  const s = (qx * uz - qz * ux) / denominator;
  if (t <= 0 || s < 0 || s > 1) return null;
  return t;
}

/**
 * 从楼内一点沿 `(ux, uz)` 射出，返回打到自己轮廓上的最近距离。
 *
 * 为什么不用"包围盒半边长"：腾讯滨海两塔的轮廓是斜的（11 点、非轴对齐），
 * 用包围盒会让连廊端点落在墙外或穿进楼里好几米。
 */
function exitDistance(building: CityBuilding, px: number, pz: number, ux: number, uz: number): number {
  let best = Infinity;
  for (const ring of building.rings) {
    for (let i = 0; i < ring.length; i++) {
      const [ax, az] = ring[i]!;
      const [bx, bz] = ring[(i + 1) % ring.length]!;
      const t = raySegmentT(px, pz, ux, uz, ax, az, bx, bz);
      if (t !== null && t < best) best = t;
    }
  }
  return best;
}

/**
 * 数据声明的连廊 → 世界坐标跨度。
 *
 * 三条硬约束（都在这里挡住，不留给运行时）：
 * 1. 两端建筑必须存在，否则**跳过这一座**（不静默画到原点）；
 * 2. 高度按两塔各自层高换算，取**较低那栋**的顶面再减净空——桥不能比矮塔还高；
 * 3. 两端点各往楼内咬 `embedDepth`，只贴外墙会在斜轮廓上留缝。
 *
 * 返回空表 = 没有可画的桥（缺楼/数据异常），调用方按"无连廊"处理。
 */
export function bridgeSpans(data: CityData): BridgeSpan[] {
  const spans: BridgeSpan[] = [];
  const declared = [...(data.landmark ? [data.landmark] : []), ...(data.landmarks ?? [])];
  const seen = new Set<string>();
  for (const landmark of declared) {
    if (seen.has(landmark.id)) continue;
    seen.add(landmark.id);
    if (landmark.kind !== 'towers' || !landmark.bridges?.length) continue;
    // 瓦片路径没有逐楼清单：用索引带的 `ends` 补齐两端轮廓（单 JSON 用 buildings[] 即可）。
    const ends = new Map((landmark.ends ?? []).map(end => [end.id, end]));
    /** 一端楼体的几何 + 真实楼层数（`levels` 只有 `ends` 带，`CityBuilding` 是冻结 schema）。 */
    interface End {
      building: CityBuilding;
      levels?: number;
    }
    const lookup = (id: string): End | undefined => {
      const building = buildingById(data.buildings, id);
      const end = ends.get(id);
      // `levels` 优先取 `ends`：单 JSON 的 `buildings[]` 不带楼层数，
      // 而按 4.9m 通用层高反推会把北塔（38 层）算成 40 层，三座桥的高度全部偏高。
      if (building) return { building, levels: end?.levels };
      if (end) {
        return {
          building: { id: end.id, name: end.name, height: end.height, heightSource: 'ctbuh', rings: end.rings },
          levels: end.levels,
        };
      }
      return undefined;
    };
    for (const bridge of landmark.bridges) {
      const from = lookup(bridge.from);
      const to = lookup(bridge.to);
      if (!from || !to) continue;
      const fromRing = from.building.rings[0];
      const toRing = to.building.rings[0];
      if (!fromRing?.length || !toRing?.length) continue;
      const [fx, fz] = ringCentroid(fromRing);
      const [tx, tz] = ringCentroid(toRing);
      const length = Math.hypot(tx - fx, tz - fz);
      // 两栋楼重叠或完全同心：没有可跨的"之间"，跳过而不是画一条零长桥。
      if (length < 1) continue;
      const ux = (tx - fx) / length, uz = (tz - fz) / length;
      const outFrom = exitDistance(from.building, fx, fz, ux, uz);
      const outTo = exitDistance(to.building, tx, tz, -ux, -uz);
      if (!Number.isFinite(outFrom) || !Number.isFinite(outTo)) continue;
      const span = length - outFrom - outTo;
      if (span <= 0) continue;
      // 楼层 → 高度：各塔按**自己的真实层数**换算（`ends.levels`，OSM building:levels），
      // 缺省才退回 4.9m 通用层高；取两端里更矮的那个顶面，桥不能比矮塔还高。
      const floorOf = (end: End, floor: number): number => {
        const levels = end.levels ?? Math.max(1, Math.round(end.building.height / 4.9));
        return Math.min(end.building.height, floor * (end.building.height / levels));
      };
      const mid = (bridge.floors[0] + bridge.floors[1]) / 2;
      const height = Math.min(
        floorOf(from, mid), floorOf(to, mid),
        Math.min(from.building.height, to.building.height) - BRIDGE.roofClearance,
      );
      if (height <= 0) continue;
      spans.push({
        start: [fx + ux * (outFrom - BRIDGE.embedDepth), height, fz + uz * (outFrom - BRIDGE.embedDepth)],
        end: [tx - ux * (outTo - BRIDGE.embedDepth), height, tz - uz * (outTo - BRIDGE.embedDepth)],
        direction: [ux, uz],
        width: bridge.width,
        height,
        span,
        name: bridge.name,
        levels: bridge.floors,
      });
    }
  }
  return spans;
}

/**
 * 一座连廊的几何：桥面板 + 两侧栏杆，合并成一个 mesh（1 draw call）。
 *
 * 为什么桥面用"分段梯形"而不是一个盒子：两塔轮廓是斜的，桥的两端截面不一定平行，
 * 分段能让桥面沿跨度收放；同时给桥面一点竖向中拱（`arch`），远看才像连廊而不是悬空板。
 *
 * **纯视觉**：不进 `colliderArrays()`，也不 bake（本版没有室内，桥不该挡住玩家）。
 */
export function bridgeGeometry(span: BridgeSpan): THREE.BufferGeometry {
  const builder: RoofBuilder = { positions: [], normals: [], colors: [] };
  const [ux, uz] = span.direction;
  // 横向（水平、垂直于跨度）：把 (ux,uz) 逆时针转 90°。
  const wx = -uz, wz = ux;
  const halfWidth = span.width / 2;
  const total = Math.hypot(span.end[0] - span.start[0], span.end[2] - span.start[2]);
  const segments = Math.max(1, Math.min(BRIDGE.segments, Math.ceil(total / 8)));
  const deck = BRIDGE.deckThickness;
  const at = (t: number): [number, number, number] => [
    span.start[0] + (span.end[0] - span.start[0]) * t,
    span.start[1] + (span.end[1] - span.start[1]) * t,
    span.start[2] + (span.end[2] - span.start[2]) * t,
  ];
  // 桥面顶/底两条折线，逐段拼四个侧面 + 顶底面。
  const top: [number, number, number][] = [];
  const bottom: [number, number, number][] = [];
  for (let i = 0; i <= segments; i++) {
    const [x, y, z] = at(i / segments);
    top.push([x, y, z]);
    bottom.push([x, y - deck, z]);
  }
  for (let i = 0; i < segments; i++) {
    const a = top[i]!, b = top[i + 1]!;
    const c = bottom[i]!, d = bottom[i + 1]!;
    // 顶面（法线朝上）
    pushQuad(builder,
      a[0] - wx * halfWidth, a[1], a[2] - wz * halfWidth,
      a[0] + wx * halfWidth, a[1], a[2] + wz * halfWidth,
      b[0] + wx * halfWidth, b[1], b[2] + wz * halfWidth,
      b[0] - wx * halfWidth, b[1], b[2] - wz * halfWidth,
      0, 1, 0, BRIDGE_COLORS.deck);
    // 底面（法线朝下）
    pushQuad(builder,
      c[0] + wx * halfWidth, c[1], c[2] + wz * halfWidth,
      c[0] - wx * halfWidth, c[1], c[2] - wz * halfWidth,
      d[0] - wx * halfWidth, d[1], d[2] - wz * halfWidth,
      d[0] + wx * halfWidth, d[1], d[2] + wz * halfWidth,
      0, -1, 0, BRIDGE_COLORS.soffit);
    // 两侧立面（法线沿 ±横向）
    pushQuad(builder,
      a[0] + wx * halfWidth, a[1], a[2] + wz * halfWidth,
      b[0] + wx * halfWidth, b[1], b[2] + wz * halfWidth,
      d[0] + wx * halfWidth, d[1], d[2] + wz * halfWidth,
      c[0] + wx * halfWidth, c[1], c[2] + wz * halfWidth,
      wx, 0, wz, BRIDGE_COLORS.fascia);
    pushQuad(builder,
      b[0] - wx * halfWidth, b[1], b[2] - wz * halfWidth,
      a[0] - wx * halfWidth, a[1], a[2] - wz * halfWidth,
      c[0] - wx * halfWidth, c[1], c[2] - wz * halfWidth,
      d[0] - wx * halfWidth, d[1], d[2] - wz * halfWidth,
      -wx, 0, -wz, BRIDGE_COLORS.fascia);
  }
  // 两端封口：桥咬进楼里，这一面通常被墙挡住，但缺了会在斜轮廓缝隙里看到"空心"。
  const first = top[0]!, last = top[segments]!;
  const firstB = bottom[0]!, lastB = bottom[segments]!;
  pushQuad(builder,
    first[0] - wx * halfWidth, first[1], first[2] - wz * halfWidth,
    first[0] + wx * halfWidth, first[1], first[2] + wz * halfWidth,
    firstB[0] + wx * halfWidth, firstB[1], firstB[2] + wz * halfWidth,
    firstB[0] - wx * halfWidth, firstB[1], firstB[2] - wz * halfWidth,
    -ux, 0, -uz, BRIDGE_COLORS.fascia);
  pushQuad(builder,
    last[0] + wx * halfWidth, last[1], last[2] + wz * halfWidth,
    last[0] - wx * halfWidth, last[1], last[2] - wz * halfWidth,
    lastB[0] - wx * halfWidth, lastB[1], lastB[2] - wz * halfWidth,
    lastB[0] + wx * halfWidth, lastB[1], lastB[2] + wz * halfWidth,
    ux, 0, uz, BRIDGE_COLORS.fascia);
  // 两侧栏杆：两条细长条，浮在桥面边沿上方。
  const rail = BRIDGE.railHeight;
  const inset = Math.max(0, halfWidth - BRIDGE.railInset);
  for (const side of [1, -1] as const) {
    for (let i = 0; i < segments; i++) {
      const a = top[i]!, b = top[i + 1]!;
      const ax = a[0] + wx * inset * side, az = a[2] + wz * inset * side;
      const bx = b[0] + wx * inset * side, bz = b[2] + wz * inset * side;
      pushQuad(builder,
        ax, a[1], az, bx, b[1], bz, bx, b[1] + rail, bz, ax, a[1] + rail, az,
        -wx * side, 0, -wz * side, BRIDGE_COLORS.rail);
    }
  }
  if (!builder.positions.length) return emptyGeometry();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(builder.positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(builder.normals, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(builder.colors), 3, true));
  geometry.computeBoundingSphere();
  return geometry;
}

/** 连廊顶点色：桥面浅、底板深、侧板中间调、栏杆亮——远看要能读出"两层高的连廊"。 */
export const BRIDGE_COLORS = {
  deck: [0.62, 0.66, 0.68] as const,
  soffit: [0.26, 0.30, 0.33] as const,
  fascia: [0.44, 0.49, 0.52] as const,
  rail: [0.82, 0.85, 0.86] as const,
} as const;

/** 全部连廊合并成一个几何（1 draw call）；没有连廊时返回空几何。 */
export function bridgeGeometryAll(spans: readonly BridgeSpan[]): THREE.BufferGeometry {
  const parts = spans.map(span => bridgeGeometry(span));
  if (!parts.length) return emptyGeometry();
  return mergeParts(parts);
}

/**
 * 水面多边形（局部坐标，米）。
 *
 * `rings` 每个环是一个填充多边形；逐环绕序归一到逆时针后再三角化，
 * 这样 ShapeGeometry 法线一定朝上（朝下会在 FrontSide 材质上直接消失）。
 * 只渲染，不产生碰撞几何。
 */
export function waterGeometry(rings: Point2[][], level = -0.1): THREE.BufferGeometry {
  const shapes = rings.filter(ring => ring.length >= 3).map(ring => {
    const points = ring.map(([x, z]) => new THREE.Vector2(x, -z));
    let area = 0;
    for (let i = 0; i < points.length; i++) {
      const a = points[i]!, b = points[(i + 1) % points.length]!;
      area += a.x * b.y - b.x * a.y;
    }
    if (area < 0) points.reverse();
    return new THREE.Shape(points);
  });
  if (!shapes.length) return emptyGeometry();
  const geometry = new THREE.ShapeGeometry(shapes);
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(0, level, 0);
  const positions = geometry.getAttribute('position'), uvs = geometry.getAttribute('uv');
  for (let i = 0; i < positions.count; i++) uvs.setXY(i, positions.getX(i), positions.getZ(i));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

// ───────────────────────────── 岸线泡沫/沙线 ─────────────────────────────

/** 岸线亮带宽度（米）：从水岸往水里铺，太长会变成"河堤"，太短看不见。 */
export const SHORE_WIDTH = 7;
/** 亮带比水面高 0.02m：共面会 z-fighting，抬一点又不会被看成台阶。 */
export const SHORE_LIFT = 0.02;

/**
 * 岸线泡沫/沙线：沿每个水环的内侧铺一条亮带（纯色几何，不用贴图）。
 *
 * 为什么逐边铺四边形而不是"往内缩一圈的环"：水环可能自交/凹进（OSM 岸线），
 * 环的向内偏移会翻折；逐边 + 顶点补一块三角形，任何形状都不会裂开。
 * 内侧方向由水环绕序决定（与 `waterGeometry` 同一套 (x,-z) 逆时针约定）。
 */
export function shoreGeometry(rings: Point2[][], level = -0.1, width = SHORE_WIDTH): THREE.BufferGeometry {
  const positions: number[] = [];
  /**
   * 朝上的三角形：绕序按几何法线判一次，保证 FrontSide 从上往下看是正面。
   * 手写顺序很容易在某条边上反掉，整条带子就"消失"（背面剔除）——比性能更值得防。
   */
  const triangle = (a: Point2, b: Point2, c: Point2, y: number): void => {
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const order = cross < 0 ? [a, c, b] : [a, b, c];
    for (const [x, z] of order) positions.push(x, y, z);
  };
  const y = level + SHORE_LIFT;
  for (const ring of rings) {
    if (ring.length < 3) continue;
    const points = ring.map(([x, z]) => new THREE.Vector2(x, -z));
    let area = 0;
    for (let i = 0; i < points.length; i++) {
      const a = points[i]!, b = points[(i + 1) % points.length]!;
      area += a.x * b.y - b.x * a.y;
    }
    if (area < 0) points.reverse();
    // 关键：几何顶点必须用**归一化后**的环。反向后的 points 与原始 ring 下标不同，
    // 混用会让法线与顶点错位（带子跑到岸外）。
    const outline: Point2[] = points.map(point => [point.x, -point.y]);
    const normals: Point2[] = [];
    for (let i = 0; i < points.length; i++) {
      const a = points[i]!, b = points[(i + 1) % points.length]!;
      // (x,-z) 平面里逆时针多边形的左侧是内部；换回 XZ 后内法线 = (dz, -dx)，其中 dz=-dv。
      const dx = b.x - a.x, dv = b.y - a.y, length = Math.hypot(dx, dv) || 1;
      normals.push([-dv / length, -dx / length]);
    }
    for (let i = 0; i < points.length; i++) {
      const a = outline[i]!, b = outline[(i + 1) % outline.length]!;
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.5) continue;
      const n = normals[i]!;
      const aIn: Point2 = [a[0] + n[0] * width, a[1] + n[1] * width];
      const bIn: Point2 = [b[0] + n[0] * width, b[1] + n[1] * width];
      triangle(a, b, bIn, y);
      triangle(a, bIn, aIn, y);
      // 转角补片：在下一条边的起点 b 用"下一条边的内法线"再内移一段。
      // 两条边的内移带各自是平行条，转角处会留一个缺口；补片把缺口填上，且不会伸出水环。
      const m = normals[(i + 1) % normals.length]!;
      const corner: Point2 = [b[0] + m[0] * width, b[1] + m[1] * width];
      triangle(b, bIn, corner, y);
    }
  }
  if (!positions.length) return emptyGeometry();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const normals = new Float32Array(positions.length);
  for (let i = 1; i < normals.length; i += 3) normals[i] = 1;
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.computeBoundingSphere();
  return geometry;
}

// ───────────────────────────── 远山剪影 + 远景地坪 ─────────────────────────────

/**
 * 远山参数。**相对城市 bounds 计算，不写死任何街区坐标**（换街区/换城市照旧成立）。
 *
 * 高度上限 260m 是有意的：春笋 392.5m 是唯一核验地标，远山不能把它压掉。
 *
 * 距离 2000m 而不是"边界外 3–5km"：**相机远裁剪面是 6000m**（`main.ts` 公共脊柱里
 * `camera.camera.far = 6000`）。南山 5.5km 南北，山脚再往外 3km 会离出生点 4.1km；
 * 取 2000m 后：南山南岸（水面尽头 z=4768）正好接山脚，从出生点看约 2.9km，
 * 相对**城市中心**仍是 4.8km（符合"城市 3–5km 外"的尺度感）。
 */
export const RIDGE = {
  /** 山脚离城市边界多远（米）。见上面为什么是 2000 而不是 3000+。 */
  distance: 2000,
  /** 山脚到山脊顶点的后退（米）：给剪影一点坡度，不是一堵竖墙。 */
  slope: 260,
  /** 山脊高度区间（米）。 */
  minHeight: 90,
  maxHeight: 260,
  /**
   * 北/东侧上限（米）：比南/西低一档。羊台山/梧桐山方向的天际线不能高过
   * 腾讯滨海（约 245m）与春笋（392.5m），否则从城里看会把真实地标"压"进山影里。
   */
  northEastMaxHeight: 230,
  /** 每条边的基准分段数（另两侧按长度等比缩放，保持三角形尺度一致）。 */
  segments: 56,
  /** 远景地坪（补掉"水面尽头与山脚之间"的空白）比水面低这么多米。 */
  apronDrop: 2.0,
} as const;

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = Math.max(0, Math.min(1, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * 沿环位置的"高度上限"：南/西 = `maxHeight`，北/东 = `northEastMaxHeight`，
 * 四个角用一段过渡带平滑换挡（直接按边切换会在角上留一道高度台阶）。
 */
function ridgeCap(t: number, options: typeof RIDGE): number {
  const blend = 0.06;
  // t=0 是东南角；0..0.5 是南+西，0.5..1 是北+东；两头各自淡入淡出，环闭合处连续。
  const weight = Math.min(1, 1 - smoothstep(0.5 - blend, 0.5, t) + smoothstep(1 - blend, 1, t));
  return options.northEastMaxHeight + (options.maxHeight - options.northEastMaxHeight) * weight;
}

/**
 * 山脊高度：沿折线位置 t（0..1）的**平滑**起伏。
 *
 * 为什么不是每个顶点各取一次 hash：那样得到的是"锯齿梳子"，远看像一堵碎掉的高墙；
 * 山脊是低频起伏，用两个正整数频率的正弦叠加（相位由固定常量给，不依赖场景），
 * 再叠 5% 的 hash 细节，才有"山"的轮廓而不失确定性。
 */
function ridgeHeight(t: number, options: typeof RIDGE, cap?: number): number {
  const top = cap ?? options.maxHeight;
  const broad = Math.sin(t * Math.PI * 3.1 + 0.7) * 0.62 + Math.sin(t * Math.PI * 7.7 + 2.1) * 0.38;
  const detail = ((stableHash(`ridge-detail:${Math.round(t * 4096)}`) & 0xff) / 0xff - 0.5) * 0.1;
  const clamped = Math.max(-1, Math.min(1, broad + detail));
  // clipped: 0.5..1 的起伏 → 高度区间；谷底不会压到 0（那一带是海湾/滩涂）。
  return options.minHeight + (0.5 + clamped * 0.5) * (top - options.minHeight);
}

/**
 * 城市外一圈的低模山脊（南山/塘朗山/羊台山剪影）+ 远景地坪（P2 从南/西扩到北/东）。
 *
 * 三条硬要求，改这里要同时复查：
 * 1. **只渲染**：不建碰撞、不 bake（`mount` 只把它当视觉层挂在 group 上）；
 * 2. **不挡地标**：山脊全在 `bounds` 之外、南/西 ≤260m、北/东 ≤230m（低于腾讯滨海/春笋），
 *    且被雾吃掉（Basic + fog）；
 * 3. **闭环**：四条边首尾相接，不能只画南/西——从城东/城北看会露出两堵墙的断头。
 *
 * 地坪（`apron`）不是装饰：南山的水面只铺到 bounds 南沿外 2km，再往南就是"没有几何"，
 * 不补一层远景地坪，海尽头与山脚之间会露出一条背景色带（看起来像倒置的地平线）。
 * 北/东侧同理：山脊绕过去以后，山脚与城市边缘之间也要有地坪，否则同样露背景色。
 */
export function ridgeGeometry(bounds: readonly [number, number, number, number], options: typeof RIDGE = RIDGE): THREE.BufferGeometry {
  const positions: number[] = [], colors: number[] = [];
  const base = new THREE.Color(RIDGE_COLOR);
  /** 顶点色只做很轻的亮度扰动 + 上下渐变；远山靠雾和轮廓，不靠细节。 */
  const tint = (level: number, variation: number): void => {
    colors.push(base.r * level * variation, base.g * level * variation, base.b * level * variation);
  };
  const [minX, minZ, maxX, maxZ] = bounds;
  // ── 远景地坪：城市外一圈（四面 + 四个角），轴对齐、互不重叠。
  // 以前的矩形从 minZ 一直铺到 farZ，等于在整座城市下面又铺了一层 y=-0.25 的板，
  // 鸟瞰时和 ground/water 叠出大片条纹；现在按"外圈环"铺，绝不盖住城市本体。
  // 北/东侧也必须铺：山脊绕到那边以后，山脚与城市边缘之间同样会露出背景色。
  const reach = options.distance + options.slope + 400;
  const farX = minX - reach, farZ = maxZ + reach, farEastX = maxX + reach, farNorthZ = minZ - reach;
  const apronY = -options.apronDrop;
  const apronQuads: [Point2, Point2, Point2, Point2][] = [
    [[minX, maxZ], [farEastX, maxZ], [farEastX, farZ], [minX, farZ]],
    [[minX, farNorthZ], [farEastX, farNorthZ], [farEastX, minZ], [minX, minZ]],
    [[farX, minZ], [minX, minZ], [minX, maxZ], [farX, maxZ]],
    [[maxX, minZ], [farEastX, minZ], [farEastX, maxZ], [maxX, maxZ]],
    [[farX, farNorthZ], [minX, farNorthZ], [minX, minZ], [farX, minZ]],
    [[farX, maxZ], [minX, maxZ], [minX, farZ], [farX, farZ]],
  ];
  for (const corners of apronQuads) {
    // 绕序让法线朝上（XZ 里 (p1-p0)×(p2-p0) 的 +Y 分量
    // 对应 (x,-z) 逆时针，所以第二个三角要反向写：[0,2,1] 与 [0,3,2]）。
    for (const index of [0, 2, 1, 0, 3, 2]) {
      const [x, z] = corners[index]!;
      positions.push(x, apronY, z);
      tint(0.95, 1);
    }
  }

  // ── 山脊折线：绕城市边界一整圈（南 → 西 → 北 → 东 → 闭合）。
  // 只做南/西时，从城东/城北看过去会看到两堵墙的断头；闭环把四个角接上，
  // 北/东用更低的上限（`ridgeCap`），不压腾讯滨海/春笋的轮廓。
  // 每条边按长度等比给分段，短边不会堆出过密的三角形。
  const southZ = maxZ + options.distance, northZ = minZ - options.distance;
  const westX = minX - options.distance, eastX = maxX + options.distance;
  const baseSegments = Math.max(8, options.segments);
  const corners: Point2[] = [[eastX, southZ], [westX, southZ], [westX, northZ], [eastX, northZ], [eastX, southZ]];
  const path: Point2[] = [];
  const perimeter = Math.hypot(eastX - westX, 0) * 2 + Math.hypot(0, southZ - northZ) * 2;
  for (let side = 0; side < 4; side++) {
    const a = corners[side]!, b = corners[side + 1]!;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const count = Math.max(8, Math.round(baseSegments * length / (perimeter / 4)));
    for (let i = 0; i < count; i++) {
      const t = i / count;
      path.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  // 闭合点与首点重合：环采样连续，不会在第 4 条边结尾留缺口。
  path.push([corners[4]![0], corners[4]![1]]);
  const height = path.map((_, index) => {
    const t = index / (path.length - 1);
    return ridgeHeight(t, options, ridgeCap(t, options));
  });
  const centerX = (minX + maxX) / 2, centerZ = (minZ + maxZ) / 2;
  // 顶点级的"后退"偏移：相邻两段共用同一个顶点，否则每段各按自己的外法线后退，
  // 接缝处会裂出一条条白缝（看起来像山脊被切成一排板子）。
  const tops: Point2[] = path.map(([x, z]) => {
    const length = Math.hypot(x - centerX, z - centerZ) || 1;
    return [x + (x - centerX) / length * options.slope, z + (z - centerZ) / length * options.slope] as Point2;
  });
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i]!, b = path[i + 1]!;
    const topA = tops[i]!, topB = tops[i + 1]!;
    const ha = height[i]!, hb = height[i + 1]!;
    // 每段两片三角：山脚（贴地坪）→ 山脊顶（后退 slope 米），等价于一条倾斜的剪影。
    const quad: { p: Point2; y: number; variation: number }[] = [
      { p: a, y: -0.5, variation: 0.82 },
      { p: b, y: -0.5, variation: 0.82 },
      { p: topB, y: hb, variation: 1.02 },
      { p: topA, y: ha, variation: 1.02 },
    ];
    for (const index of [0, 1, 2, 0, 2, 3]) {
      const { p, y, variation } = quad[index]!;
      positions.push(p[0], y, p[1]);
      tint(variation, 1);
    }
  }
  if (!positions.length) return emptyGeometry();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeBoundingSphere();
  return geometry;
}

// ───────────────────────────── LOD0 屋顶细节 ─────────────────────────────

/**
 * 女儿墙参数。高度按 `building.id` 稳定取 0.5–0.8m（不是运行时随机）；
 * 厚度 0.28m 只是为了让顶面有一条可见的"帽沿"，不是构造尺寸。
 */
export const ROOF_PARAPET = {
  minHeight: 0.5,
  maxHeight: 0.8,
  thickness: 0.28,
  /** 短于这个长度的墙段不做（碎片轮廓上的 0.3m 小边只会制造破面）。 */
  minEdge: 3,
  /** 轮廓包围盒任一方向小于这个尺寸就不做屋顶细节（太小放不下设备盒）。 */
  minFootprint: 6,
} as const;
/** 超过这个高度的楼才有屋顶设备盒（空调机组/电梯机房/水箱）。 */
export const ROOF_EQUIPMENT_MIN_HEIGHT = 60;
/** 每栋楼最多几个设备盒（1–3，按 id hash）。 */
export const ROOF_EQUIPMENT_MAX = 3;
/** 屋顶细节的顶点色：比立面深一档（立面 roof 面是 0.65/0.70/0.70）。 */
export const ROOF_COLORS = {
  parapet: [0.30, 0.35, 0.38] as const,
  cap: [0.38, 0.43, 0.46] as const,
  equipment: [0.60, 0.65, 0.66] as const,
  /** 金属细件（桅杆/擦窗机横臂）：冷亮一点，远景里能读出一条竖线。 */
  metal: [0.72, 0.76, 0.78] as const,
} as const;

/**
 * LOD0 屋顶细节：女儿墙（每栋楼）+ 屋顶设备盒（>60m 的楼，1–3 个）。
 *
 * 三条边界，动它之前先读：
 * 1. **不参与碰撞**：返回值由 `mount`/`TileStreamer` 单独挂成 `city-roofs` mesh，
 *    绝不放进 `facadeChunks()` 的几何（那份几何会进 `colliderArrays()` → `bakeTrimesh`）。
 * 2. **只给 LOD0**：LOD1 是 600m 外的盒子，加屋顶细节纯属浪费三角形。
 * 3. **确定性**：高度/设备数量/位置全部来自 `stableHash(id)`，同一栋楼每次加载一样。
 *
 * `profiles` 是数据声明的收分曲线（春笋这类地标）：屋顶轮廓必须按顶部比例缩，
 * 否则女儿墙会悬在收分后的塔冠外面。
 */
export function roofGeometry(
  buildings: readonly CityBuilding[],
  profiles?: ReadonlyMap<string, LandmarkProfile>,
  exclude?: ReadonlySet<string>,
): THREE.BufferGeometry {
  const builder: RoofBuilder = { positions: [], normals: [], colors: [] };
  for (const building of buildings) {
    // T-048：城中村换 uv_ 屋顶件后要把默认屋顶细节排除；不传 exclude 时输出逐字节不变。
    if (exclude?.has(building.id)) continue;
    const ring = building.rings[0];
    if (!ring || ring.length < 3 || building.height <= 0) continue;
    // 轮廓绕序统一到 (x,-z) 逆时针：内/外侧方向由绕序决定，混着来会把女儿墙修到楼里去。
    // 这里用扁平 [x, z, ...] 复用同一份点序，避免每栋楼建一遍 Vector2 数组。
    const flat: number[] = [];
    for (const [x, z] of ring) flat.push(x, z);
    let area = 0;
    for (let i = 0; i < flat.length; i += 2) {
      const j = (i + 2) % flat.length;
      // (x,-z) 平面上的有向面积：u=x、v=-z，所以每项是 -x_i*z_j + x_j*z_i。
      area += -flat[i]! * flat[j + 1]! + flat[j]! * flat[i + 1]!;
    }
    if (area < 0) {
      const reversed: number[] = [];
      for (let i = flat.length - 2; i >= 0; i -= 2) reversed.push(flat[i]!, flat[i + 1]!);
      flat.length = 0;
      flat.push(...reversed);
    }
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < flat.length; i += 2) {
      const x = flat[i]!, z = flat[i + 1]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    if (maxX - minX < ROOF_PARAPET.minFootprint || maxZ - minZ < ROOF_PARAPET.minFootprint) continue;
    const top = building.height;
    const taperScale = profiles?.has(building.id) ? landmarkScale(profiles.get(building.id)!, top) : undefined;
    // 顶部比例必须跟楼体一致：收分地标用收分曲线，其余用形体计划末环
    // （退台/塔冠收分之后，屋顶轮廓比基底小）。写死 1 会让女儿墙悬在塔冠外面。
    const scale = topScaleOf(building, taperScale);
    const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
    const hash = stableHash(building.id);
    const parapet = ROOF_PARAPET.minHeight + (hash % 1000) / 1000 * (ROOF_PARAPET.maxHeight - ROOF_PARAPET.minHeight);
    const thickness = ROOF_PARAPET.thickness;
    for (let i = 0; i < flat.length; i += 2) {
      const j = (i + 2) % flat.length;
      const axRaw = flat[i]!, azRaw = flat[i + 1]!, bxRaw = flat[j]!, bzRaw = flat[j + 1]!;
      // (x,-z) 里的边向量 = (dx, dv) = (bx-ax, -(bz-az))；外法线 XZ = (dv, dx)。
      const dx = bxRaw - axRaw, dv = -(bzRaw - azRaw), length = Math.hypot(dx, dv);
      if (length < ROOF_PARAPET.minEdge) continue;
      const nx = dv / length, nz = dx / length;
      const ax = cx + (axRaw - cx) * scale, az = cz + (azRaw - cz) * scale;
      const bx = cx + (bxRaw - cx) * scale, bz = cz + (bzRaw - cz) * scale;
      const ox = nx * thickness, oz = nz * thickness;
      // 外立面（从街上能看到的"墙帽"）
      pushQuad(builder,
        ax + ox, top, az + oz, bx + ox, top, bz + oz,
        bx + ox, top + parapet, bz + oz, ax + ox, top + parapet, az + oz,
        nx, 0, nz, ROOF_COLORS.parapet);
      // 顶面（从鸟瞰/高处能看到的一条帽沿）
      pushQuad(builder,
        ax, top + parapet, az, ax + ox, top + parapet, az + oz,
        bx + ox, top + parapet, bz + oz, bx, top + parapet, bz,
        0, 1, 0, ROOF_COLORS.cap);
    }
    // 屋顶设备按**用途**（`roofPlan`）：商场/医院要更大的机组、住宅多水箱、
    // 工业低层给锯齿顶、>200m 办公塔立擦窗机/桅杆。全部是纯视觉件。
    const plan = roofPlan(building);
    const topPlan = roofTopPlan(building);
    const width = (maxX - minX) * scale, depth = (maxZ - minZ) * scale;
    const count = Math.max(Math.min(ROOF_EQUIPMENT_MAX, plan.gearCount), topPlan.cluster);
    for (let i = 0; i < count; i++) {
      const seed = stableHash(`${building.id}#${i}`);
      const gear = plan.gearScale;
      // 设备盒尺寸按楼顶尺寸收：小楼顶不能放 8m 的机组。
      const sx = Math.min((3 + (seed & 0xf) / 5) * gear, Math.max(2, width - 3));
      const sz = Math.min((3 + ((seed >> 4) & 0xf) / 5) * gear, Math.max(2, depth - 3));
      const sy = (1.2 + ((seed >> 8) & 0xf) / 8) * Math.min(1.6, gear);
      const halfW = (width - sx) / 2, halfD = (depth - sz) / 2;
      const fx = ((seed >> 12) & 0xff) / 0xff, fz = ((seed >> 20) & 0xff) / 0xff;
      const ex = cx + (halfW > 0 ? -halfW + fx * halfW * 2 : 0);
      const ez = cz + (halfD > 0 ? -halfD + fz * halfD * 2 : 0);
      pushBox(builder, ex, top + sy / 2, ez, sx, sy, sz, ROOF_COLORS.equipment);
    }
    if (topPlan.bmuRail) {
      // 擦窗机轨道（>200m）：沿女儿墙内侧一圈细长盒，两两成对（南北 + 东西），
      // 让超高层屋顶有"设备层"的读法，而不是一块光板。
      const railH = 0.35, railW = 0.45;
      const halfX = Math.max(1, width / 2 - 1.2), halfZ = Math.max(1, depth / 2 - 1.2);
      for (const sign of [-1, 1]) {
        pushBox(builder, cx + sign * halfX, top + railH / 2 + 0.6, cz, railW, railH, Math.max(2, depth * 0.82), ROOF_COLORS.metal);
        pushBox(builder, cx, top + railH / 2 + 0.6, cz + sign * halfZ, Math.max(2, width * 0.82), railH, railW, ROOF_COLORS.metal);
      }
    }
    if (plan.tanks) {
      // 住宅屋顶水箱：两个细高筒，读起来像住宅而不是写字楼。
      const radius = Math.min(2.2, Math.max(1.1, width * 0.06));
      for (let i = 0; i < 2; i++) {
        const seed = stableHash(`${building.id}#tank${i}`);
        const height = 2.4 + (seed & 0x7) * 0.35;
        const ex = cx + ((seed >> 8) & 0xff) / 0xff * Math.max(0, width - 4) - Math.max(0, width - 4) / 2;
        const ez = cz + ((seed >> 16) & 0xff) / 0xff * Math.max(0, depth - 4) - Math.max(0, depth - 4) / 2;
        pushBox(builder, ex, top + height / 2, ez, radius * 2, height, radius * 2, ROOF_COLORS.equipment);
      }
    }
    if (plan.sawtoothTeeth > 0) {
      // 工业厂房锯齿顶：一列高低交替的小盒，是"厂房"最省三角形的读法。
      const teeth = plan.sawtoothTeeth;
      const step = width / teeth;
      for (let i = 0; i < teeth; i++) {
        const height = i % 2 === 0 ? 1.8 : 1.1;
        const ex = cx - width / 2 + step * (i + 0.5);
        pushBox(builder, ex, top + height / 2, cz, Math.max(1.2, step * 0.7), height, Math.max(1.5, depth * 0.5), ROOF_COLORS.parapet);
      }
    }
    // 数据可以明确关掉桅杆/擦窗机（`massing.roofMast: false`）：收分到针尖的塔
    // （春笋）锥顶再加一根杆是错的，用途推断不该压过照片。
    if (plan.mast && building.massing?.roofMast !== false) {
      // 擦窗机/桅杆：>200m 的办公塔。细杆放在楼顶中心，纯视觉、不进碰撞。
      const barLength = Math.min(9, Math.max(3, width * 0.3));
      pushBox(builder, cx, top + 0.9, cz, barLength, 0.28, 0.28, ROOF_COLORS.metal);
      const tower = Math.min(14, Math.max(6, building.height * 0.03));
      pushBox(builder, cx, top + tower / 2, cz, 0.5, tower, 0.5, ROOF_COLORS.metal);
    }
  }
  if (!builder.positions.length) return emptyGeometry();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(builder.positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(builder.normals, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(builder.colors), 3, true));
  geometry.computeBoundingSphere();
  return geometry;
}

// ───────────────────────────── 跨海大桥（深圳湾公路大桥） ─────────────────────────────

/**
 * 跨海大桥的桥面与桥墩参数。**塔位/主跨来自数据**（`CitySeaBridge.spans`），
 * 这里只放"桥面多厚、墩多粗、斜拉索几根"这类纯视觉参数。
 */
// ───────────────────────────── 市民中心大屋顶（波浪双拱） ─────────────────────────────

/**
 * 市民中心大屋顶参数。
 *
 * 事实来源（2026-11-22 核实）：
 * - 屋盖长 **486m**、面积 **6.3 万㎡**、重约 9000 吨，全国最大异形曲面钢结构大屋盖（人民网）
 * - 建筑总长 **435m**、最大宽 **145m**、分西/中/东三区（维基百科）
 * - 设计寓意：黄色与红色塔楼取国旗主色，**蓝色屋顶象征天空**，擎天巨柱支撑蓝色屋顶
 *   （深圳福田市民中心案例资料）
 *
 * 形态：沿长轴的两片对称拱形翼，中央低谷 —— 即"大鹏展翅"的读法。
 * 这里只放"怎么分格"的程序化参数；尺寸来自数据（`CityRoofWave`）。
 */
export const ROOF_WAVE = {
  /** 长轴分段（x）：486m 分 96 段 ≈ 5m 一段，曲面看不出棱角。 */
  segmentsX: 96,
  /** 短轴分段（z）：拱的横向只有 145m，32 段够。 */
  segmentsZ: 32,
  /** 中央低谷相对拱顶的下沉比例：两翼之间的鞍部。 */
  valleyDepth: 0.34,
  /** 低谷的横向半宽（占半长比例）：0.13 ≈ 63m 宽的低谷，能看出"两翼"。 */
  valleyWidth: 0.13,
  /** 屋盖厚度（米）：钢结构曲面 + 檐口，太薄会像纸片。 */
  thickness: 2.2,
  /** 檐口下沿的裙边高度（米）：让屋顶看起来"盖"在建筑上而不是浮着。 */
  fasciaHeight: 3.0,
  /** 法线差分步长（米）。 */
  normalStep: 2.0,
} as const;

/** 市民中心大屋顶的规格（数据侧写进 `CityLandmark.roofWave`）。 */
export interface RoofWaveSpec {
  /** 平面中心 [x, z]（米）。 */
  center: [number, number];
  /** 长轴半长（米）：486m 屋盖 → 243。 */
  halfLength: number;
  /** 短轴半宽（米）：145m 宽 → 72.5。 */
  halfWidth: number;
  /** 拱顶高度（米，相对地面）：屋盖最高点。 */
  height: number;
  /** 檐口高度（米，相对地面）：屋盖边缘的最低点。 */
  eaveHeight: number;
  /** 长轴朝向（弧度，绕 Y）：0 = 沿 +x。 */
  yaw?: number;
}

/**
 * 屋顶高度场：沿长轴（u∈[-1,1]）两片拱，沿短轴（v∈[-1,1]）横向微拱。
 *
 * 为什么这样组合：
 * - 沿长轴用 `cos` 两瓣 → 两翼 + 中央低谷，这是"大鹏展翅"的识别点；
 * - 沿短轴也带一点拱（`√(1-v²)`），否则屋顶会像一块弯板而不是壳体；
 * - 边缘（|u|→1 或 |v|→1）落到 `eaveHeight`，让檐口是一条平的边，不是尖角。
 */
export function roofWaveHeightAt(spec: RoofWaveSpec, u: number, v: number): number {
  const clampedU = Math.max(-1, Math.min(1, u));
  const clampedV = Math.max(-1, Math.min(1, v));
  // 两瓣：|u| 处高、u=0 处低（低谷）。用 cos(πu) 的形状，再归一化到 0..1。
  const twoLobes = (1 - Math.cos(Math.PI * clampedU)) / 2;
  // 中央低谷：在 u=0 附近再压一点，强化"两翼分开"的读法。
  const valley = 1 - ROOF_WAVE.valleyDepth * Math.exp(-((clampedU / ROOF_WAVE.valleyWidth) ** 2));
  // 横向拱：中间高、两边低。
  const transverse = Math.sqrt(Math.max(0, 1 - clampedV * clampedV));
  const rise = spec.height - spec.eaveHeight;
  return spec.eaveHeight + rise * twoLobes * valley * transverse;
}

/** 屋顶法线（朝上）：高度场的梯度方向，有限差分。 */
function roofWaveNormalAt(spec: RoofWaveSpec, u: number, v: number, out: [number, number, number]): void {
  const step = ROOF_WAVE.normalStep;
  const du = step / spec.halfLength;
  const dv = step / spec.halfWidth;
  const hx = (roofWaveHeightAt(spec, u + du, v) - roofWaveHeightAt(spec, u - du, v)) / (2 * step);
  const hz = (roofWaveHeightAt(spec, u, v + dv) - roofWaveHeightAt(spec, u, v - dv)) / (2 * step);
  const length = Math.hypot(hx, 1, hz);
  out[0] = -hx / length;
  out[1] = 1 / length;
  out[2] = -hz / length;
}

/**
 * 市民中心大屋顶几何：上曲面 + 下曲面 + 檐口裙边，合并成一个 mesh。
 *
 * **纯视觉**：不进 `colliderArrays()`、不 bake（屋顶在 60m 高，玩家走不到；
 * 把它 bake 成碰撞体只会在空中立一堵隐形墙）。
 */
export function roofWaveGeometry(spec: RoofWaveSpec): THREE.BufferGeometry {
  const builder: RoofBuilder = { positions: [], normals: [], colors: [] };
  const { segmentsX, segmentsZ, thickness, fasciaHeight } = ROOF_WAVE;
  const yaw = spec.yaw ?? 0;
  const cosYaw = Math.cos(yaw), sinYaw = Math.sin(yaw);
  const normal: [number, number, number] = [0, 1, 0];
  /** (u,v) → 世界坐标；`dy` 为相对高度场的竖直偏移。 */
  const at = (u: number, v: number, dy: number): [number, number, number] => {
    const lx = u * spec.halfLength;
    const lz = v * spec.halfWidth;
    // 绕 Y 旋转：yaw=0 时长轴沿 x。
    const wx = lx * cosYaw + lz * sinYaw;
    const wz = -lx * sinYaw + lz * cosYaw;
    return [spec.center[0] + wx, roofWaveHeightAt(spec, u, v) + dy, spec.center[1] + wz];
  };
  // 上曲面
  for (let ix = 0; ix < segmentsX; ix++) {
    const u0 = -1 + 2 * ix / segmentsX, u1 = -1 + 2 * (ix + 1) / segmentsX;
    for (let iz = 0; iz < segmentsZ; iz++) {
      const v0 = -1 + 2 * iz / segmentsZ, v1 = -1 + 2 * (iz + 1) / segmentsZ;
      const a = at(u0, v0, 0), b = at(u1, v0, 0), c = at(u1, v1, 0), d = at(u0, v1, 0);
      // 每个四边形用中心法线（远景够；逐顶点法线会让 486m 的屋顶显得过于光滑）
      const uc = (u0 + u1) / 2, vc = (v0 + v1) / 2;
      roofWaveNormalAt(spec, uc, vc, normal);
      pushQuad(builder, a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], d[0], d[1], d[2],
        normal[0], normal[1], normal[2], ROOF_WAVE_COLORS.top);
      // 下曲面（朝下，比上曲面低 thickness）
      const a2 = at(u0, v0, -thickness), b2 = at(u1, v0, -thickness);
      const c2 = at(u1, v1, -thickness), d2 = at(u0, v1, -thickness);
      pushQuad(builder, d2[0], d2[1], d2[2], c2[0], c2[1], c2[2], b2[0], b2[1], b2[2], a2[0], a2[1], a2[2],
        -normal[0], -normal[1], -normal[2], ROOF_WAVE_COLORS.soffit);
    }
  }
  // 檐口裙边：沿四条边把上下曲面缝起来，否则侧面能看到"空心"。
  const edges: { u0: number; v0: number; u1: number; v1: number; count: number }[] = [
    { u0: -1, v0: -1, u1: 1, v1: -1, count: segmentsX },  // v=-1 边
    { u0: 1, v0: -1, u1: 1, v1: 1, count: segmentsZ },    // u=+1 边
    { u0: 1, v0: 1, u1: -1, v1: 1, count: segmentsX },    // v=+1 边
    { u0: -1, v0: 1, u1: -1, v1: -1, count: segmentsZ },  // u=-1 边
  ];
  for (const edge of edges) {
    for (let i = 0; i < edge.count; i++) {
      const t0 = i / edge.count, t1 = (i + 1) / edge.count;
      const ua = edge.u0 + (edge.u1 - edge.u0) * t0, va = edge.v0 + (edge.v1 - edge.v0) * t0;
      const ub = edge.u0 + (edge.u1 - edge.u0) * t1, vb = edge.v0 + (edge.v1 - edge.v0) * t1;
      const topA = at(ua, va, 0), topB = at(ub, vb, 0);
      // 裙边下沿再降 fasciaHeight：屋顶像"盖"在建筑上，不是浮着的壳
      const botA = at(ua, va, -thickness - fasciaHeight), botB = at(ub, vb, -thickness - fasciaHeight);
      const ex = topB[0] - topA[0], ez = topB[2] - topA[2];
      const length = Math.hypot(ex, ez) || 1;
      pushQuad(builder,
        topA[0], topA[1], topA[2], topB[0], topB[1], topB[2],
        botB[0], botB[1], botB[2], botA[0], botA[1], botA[2],
        ez / length, 0, -ex / length, ROOF_WAVE_COLORS.fascia);
    }
  }
  if (!builder.positions.length) return emptyGeometry();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(builder.positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(builder.normals, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(builder.colors), 3, true));
  geometry.computeBoundingSphere();
  return geometry;
}

/** 屋顶顶点色：蓝色屋面（象征天空）+ 深色檐底 + 中性裙边。 */
export const ROOF_WAVE_COLORS = {
  /** 屋面：中等饱和的蓝。太深会变黑，太亮在天空里会消失。 */
  top: [0.30, 0.46, 0.62] as const,
  soffit: [0.16, 0.20, 0.26] as const,
  fascia: [0.52, 0.56, 0.60] as const,
} as const;


function hasPositions(geometry: THREE.BufferGeometry): boolean {
  const position = geometry.getAttribute('position');
  return position !== undefined && position.count > 0;
}

function mergeParts(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  if (!parts.length) return emptyGeometry();
  const merged = mergeGeometries(parts, false);
  parts.forEach(part => part.dispose());
  if (!merged) return emptyGeometry();
  merged.computeBoundingSphere();
  return merged;
}

export function colliderArrays(geometry: THREE.BufferGeometry): { vertices: Float32Array; indices: Uint32Array } {
  const vertices = new Float32Array(geometry.getAttribute('position').array);
  const indices = geometry.index ? new Uint32Array(geometry.index.array) :
    Uint32Array.from({ length: vertices.length / 3 }, (_, index) => index);
  return { vertices, indices };
}

// 跨海大桥的实现在 `./seabridge`（独立文件，便于与普通建筑形体并行维护）；
// 这里原样转出，旧的 `import { seaBridgeGeometry } from './geometry'` 继续有效。
export {
  SEA_BRIDGE,
  SEA_BRIDGE_COLORS,
  seaBridgeGeometry,
  seaBridgeSections,
} from './seabridge';
export type { SeaBridgeSection } from './seabridge';
// `emptyGeometry` 的实现搬到了 `./mesh-builder`（桥与屋顶共用），旧 import 继续有效。
export { emptyGeometry } from './mesh-builder';
