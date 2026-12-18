/**
 * 路边停车（T-023）：把 `placeProps` 的 `parked` 点位变成静态车辆 InstancedMesh。
 *
 * 为什么不用可驾驶那套（`vehicles/bike.ts`）：停车是布景，几千辆不能各建刚体/每帧更新；
 * 这里只读 GLB 几何、按材质合并成 1–2 个 InstancedMesh，**无物理、不可驾驶**。
 *
 * 朝向：placement 的 `yaw` 是道路切线方向角 `atan2(dirZ, dirX)`（见 placement.ts），
 * 而车辆 GLB 的车头是 **-Z**（build_vehicles.py 的导出约定）。所以要把 yaw 换成
 * "绕 Y 旋转后 -Z 指向道路方向" 的角度：θ = -yaw - π/2。
 *
 * 配色：私家车（sedan / sedan2）的车漆材质（顶点色近白）按实例色乘成 白/银灰/深蓝/黑；
 * 轮胎/玻璃那类暗材质不乘实例色（车漆被染、轮子保持黑）。公交绿、出租车蓝烘在顶点色里，不染。
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { mulberry32, type PropPlacement } from '../city/props/placement';

export type ParkedKind = 'sedan' | 'taxi' | 'van' | 'bus' | 'sedan2';

/**
 * 车型抽取顺序（固定；种子稳定性依赖它，改顺序会让同 seed 的车队整体换位）。
 * `bus`（12m 公交）与 `sedan2`（第二款私家车 SUV）是 T-108 新增的停车 LOD，
 * 默认权重 0 —— 它们的比例属于摆放策略（公交只能停站台/港湾），由调用方用 `mix` 显式开，
 * 打开前**不会**改变任何既有画面的车型分布。
 */
export const PARKED_KINDS: readonly ParkedKind[] = ['sedan', 'taxi', 'van', 'bus', 'sedan2'];

/** 三种默认车型的抽取比例（固定；单测按 ±5% 断言）。新增车型默认 0。 */
export const PARKED_MIX: Record<ParkedKind, number> = { sedan: 0.7, taxi: 0.2, van: 0.1, bus: 0, sedan2: 0 };

/** 私家车实例色：白 / 银灰 / 深蓝 / 黑（B 风格沙盘里的车身色，不引入贴图）。 */
export const PARKED_BODY_COLORS = [0xf4f3ef, 0xc6ccd2, 0x25364d, 0x1a1b1d] as const;

/** 顶点色平均亮度高于它才吃实例色（车漆近白；玻璃/轮胎是暗色，不染色）。 */
const TINTABLE_LUMA = 0.45;

export interface ParkedLayer {
  group: THREE.Group;
  /** 每个车型实际摆了几辆。 */
  counts: Record<string, number>;
  /** 全部实例的三角总数（几何三角 × 实例数）。 */
  triangles: number;
  /** = 实际 InstancedMesh 个数。 */
  drawCalls: number;
  dispose(): void;
}

export interface ParkedOptions {
  seed?: number;
  /**
   * 覆盖某几个车型的抽取比例（缺省用 `PARKED_MIX`）。`bus` / `sedan2` 只有在这里
   * 给了正权重才会被摆出来；权重和 < 1 时，落在总和之外的 roll 退回权重最大的车型。
   */
  mix?: Partial<Record<ParkedKind, number>>;
}

type ModelMap = Partial<Record<ParkedKind, THREE.Object3D>>;

/** 按累计权重取车型；0 权重跳过，保证"没开的车型一个都不出"。 */
export function pickParkedKind(roll: number, mix: Record<ParkedKind, number>): ParkedKind {
  let cumulative = 0;
  for (const kind of PARKED_KINDS) {
    const weight = mix[kind] ?? 0;
    if (weight <= 0) continue;
    cumulative += weight;
    if (roll < cumulative) return kind;
  }
  const heaviest = [...PARKED_KINDS].sort((a, b) => (mix[b] ?? 0) - (mix[a] ?? 0) || a.localeCompare(b))[0];
  return heaviest ?? 'van';
}

/** placement yaw → 让 GLB 车头（-Z）指向道路方向所需的 rotation.y。 */
export function parkedHeading(placementYaw: number): number {
  return -placementYaw - Math.PI / 2;
}

function trianglesOf(geometry: THREE.BufferGeometry): number {
  const index = geometry.getIndex();
  if (index) return index.count / 3;
  const position = geometry.getAttribute('position');
  return position ? position.count / 3 : 0;
}

/** 顶点色平均亮度（没顶点色 = 不可染色）。 */
function tintable(geometry: THREE.BufferGeometry): boolean {
  const color = geometry.getAttribute('color');
  if (!color) return false;
  let sum = 0;
  for (let i = 0; i < color.count; i++) {
    sum += (color.getX(i) + color.getY(i) + color.getZ(i)) / 3;
  }
  return color.count > 0 && sum / color.count > TINTABLE_LUMA;
}

/**
 * 把一个模型（GLB 场景）按材质压平合并：一个材质一份几何。
 * 世界矩阵按"相对模型根"压平，模型外面挂的变换（缩放/旋转）不会被烘进几何。
 */
export function mergeByMaterial(model: THREE.Object3D): Map<THREE.Material, THREE.BufferGeometry> {
  model.updateMatrixWorld(true);
  const rootInverse = model.matrixWorld.clone().invert();
  const buckets = new Map<THREE.Material, THREE.BufferGeometry[]>();
  model.traverse(object => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const material = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    if (!material) return;
    const part = mesh.geometry.clone();
    part.applyMatrix4(new THREE.Matrix4().multiplyMatrices(rootInverse, mesh.matrixWorld));
    const list = buckets.get(material);
    if (list) list.push(part);
    else buckets.set(material, [part]);
  });
  const merged = new Map<THREE.Material, THREE.BufferGeometry>();
  for (const [material, parts] of buckets) {
    // mergeGeometries 要求属性集合与 index 性质一致：只留公共属性，混合 index 时统一去索引。
    const common = ['position', 'normal', 'color'].filter(name => parts.every(part => part.getAttribute(name)));
    for (const part of parts) {
      for (const name of Object.keys(part.attributes)) {
        if (!common.includes(name)) part.deleteAttribute(name);
      }
    }
    const indexed = new Set(parts.map(part => part.getIndex() !== null));
    const normalized = indexed.size > 1
      ? parts.map(part => (part.getIndex() ? part.toNonIndexed() : part))
      : parts;
    const result = normalized.length === 1 ? normalized[0]! : mergeGeometries(normalized, false);
    for (const part of parts) if (part !== result && !normalized.includes(part)) part.dispose();
    for (const part of normalized) if (part !== result) part.dispose();
    if (!result) continue;
    result.computeBoundingBox();
    result.computeBoundingSphere();
    merged.set(material, result);
  }
  return merged;
}

/**
 * 摆放全部路边停车。`placements` 里只取 `kind === 'parked'` 的点；
 * 车型/车身色都由 `seed` 决定（同 seed 同结果）。
 */
export function buildParkedLayer(placements: readonly PropPlacement[], models: ModelMap, opts: ParkedOptions = {}): ParkedLayer {
  const rng = mulberry32(opts.seed ?? 1);
  const mix: Record<ParkedKind, number> = { ...PARKED_MIX, ...opts.mix };
  const parked = placements.filter(placement => placement.kind === 'parked');
  const assignments: { kind: ParkedKind; placement: PropPlacement; colorIndex: number }[] = [];
  for (const placement of parked) {
    const roll = rng();
    const kind = pickParkedKind(roll, mix);
    assignments.push({ kind, placement, colorIndex: Math.floor(rng() * PARKED_BODY_COLORS.length) });
  }

  const group = new THREE.Group();
  group.name = 'city-parked';
  const geometries: THREE.BufferGeometry[] = [];
  const meshes: THREE.InstancedMesh[] = [];
  const counts: Record<string, number> = {};
  let triangles = 0;

  const kinds: ParkedKind[] = [...PARKED_KINDS];
  for (const kind of kinds) {
    const list = assignments.filter(item => item.kind === kind);
    const model = models[kind];
    if (!list.length || !model) continue;
    const byMaterial = mergeByMaterial(model);
    if (!byMaterial.size) continue;
    counts[kind] = list.length;
    const matrix = new THREE.Matrix4();
    const quaternion = new THREE.Quaternion();
    const axis = new THREE.Vector3(0, 1, 0);
    const position = new THREE.Vector3();
    const scale = new THREE.Vector3(1, 1, 1);
    let slot = 0;
    for (const [material, geometry] of byMaterial) {
      geometries.push(geometry);
      const mesh = new THREE.InstancedMesh(geometry, material, list.length);
      mesh.name = `city-parked-${kind}#${slot}`;
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      // 私家车（sedan / SUV sedan2）的车漆近白，乘实例色变成白/银/深蓝/黑；
      // 公交绿漆烘在顶点色里（靠渐变不靠染色），taxi 蓝靠顶点色，都不乘。
      const tint = (kind === 'sedan' || kind === 'sedan2') && tintable(geometry);
      for (let i = 0; i < list.length; i++) {
        const { placement, colorIndex } = list[i]!;
        quaternion.setFromAxisAngle(axis, parkedHeading(placement.yaw));
        position.set(placement.x, 0, placement.z);
        matrix.compose(position, quaternion, scale);
        mesh.setMatrixAt(i, matrix);
        if (tint) mesh.setColorAt(i, new THREE.Color(PARKED_BODY_COLORS[colorIndex]!));
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      group.add(mesh);
      meshes.push(mesh);
      triangles += trianglesOf(geometry) * list.length;
      slot++;
    }
  }
  group.updateMatrixWorld(true);

  return {
    group,
    counts,
    triangles,
    drawCalls: meshes.length,
    dispose(): void {
      for (const mesh of meshes) mesh.dispose();
      for (const geometry of geometries) geometry.dispose();
      group.clear();
      meshes.length = 0;
      geometries.length = 0;
    },
  };
}