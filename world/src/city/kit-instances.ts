/**
 * kit 实例化放置器（组件化运行时，2026-11-24）。
 *
 * 用途：同一模块（GLB 或程序化几何）在城市里重复摆放几十/上百次时，用 `InstancedMesh`
 * 把 drawCall 压成"每个模块变体 1 个"，而不是每次合并进整城网格。
 * 当前街面/立面/屋顶 kit 是"按街区合并"（模块很小、数量极大，合并不吃亏）；
 * 这条通道服务的是将来 Blender 导出的高模 kit（树/灯/长椅/雨棚/吊舱）与地标件。
 *
 * 输入是**纯数据**（模块几何 + 摆放表），便于单测；GLB 加载（GLTFLoader）在运行时接。
 */
import * as THREE from 'three';
import { pickKitVariant, pickLodVariant, type KitModule } from './kit-registry';

export interface KitPlacement {
  /** 模块 id（registry 的 key）。 */
  moduleId: string;
  x: number;
  y: number;
  z: number;
  /** 绕 Y 轴（弧度）。 */
  yaw?: number;
  /** 等比缩放（默认 1）；三轴数组用于"同一模块按开间宽度拉宽"。 */
  scale?: number | [number, number, number];
  /** 变体选择 hash（楼/点位 id 的 stableHash）。 */
  hash: number;
  /**
   * LOD 档位（2026-12-09）：0=近 / 1=中 / 2=远。**只有 `lod` 模块才看这个字段**；
   * 缺省时 LOD 模块按 0（最近/最高模）处理，非 LOD 模块忽略。
   */
  lodLevel?: 0 | 1 | 2;
}

export interface KitInstanceSet {
  moduleId: string;
  variant: string;
  mesh: THREE.InstancedMesh;
}

/**
 * 把摆放表变成 InstancedMesh 列表。
 *
 * 为什么按 (moduleId, variant) 分组：一个模块的 4 个变体是 4 个不同几何，
 * 合成一个 InstancedMesh 只能用一个几何；分组后每组 1 个 drawCall，
 * 变体越多 drawCall 略增、但顶点复用与内存最优。
 */
export function buildKitInstances(
  geometries: ReadonlyMap<string, THREE.BufferGeometry>,
  modules: Readonly<Record<string, KitModule>>,
  placements: readonly KitPlacement[],
  materials?: ReadonlyMap<string, THREE.Material>,
): KitInstanceSet[] {
  const groups = new Map<string, { moduleId: string; variant: string; items: KitPlacement[] }>();
  for (const placement of placements) {
    const module = modules[placement.moduleId];
    if (!module) continue;
    // LOD 模块按档位选（近/中/远），非 LOD 模块仍按 hash 选 —— 后者行为与改动前逐字节一致。
    const { variant } = module.lod
      ? pickLodVariant(module, placement.lodLevel ?? 0, placement.hash)
      : pickKitVariant(module, placement.hash);
    const key = `${placement.moduleId}#${variant}`;
    // 几何可以按"变体"给（GLB 每个变体一份），也可以按"模块"给（程序化共用一份）。
    const geometry = geometries.get(key) ?? geometries.get(placement.moduleId);
    if (!geometry) continue;
    const group = groups.get(key) ?? { moduleId: placement.moduleId, variant, items: [] };
    group.items.push(placement);
    groups.set(key, group);
  }
  const sets: KitInstanceSet[] = [];
  for (const [key, group] of [...groups].sort(([left], [right]) => left.localeCompare(right))) {
    const geometry = geometries.get(key) ?? geometries.get(group.moduleId);
    if (!geometry) continue;
    const material = materials?.get(key) ?? materials?.get(group.moduleId) ?? new THREE.MeshStandardMaterial();
    const mesh = new THREE.InstancedMesh(geometry, material, group.items.length);
    mesh.name = `kit-${key}`;
    const matrix = new THREE.Matrix4();
    const quaternion = new THREE.Quaternion();
    const axis = new THREE.Vector3(0, 1, 0);
    const position = new THREE.Vector3();
    const scaling = new THREE.Vector3();
    group.items.forEach((item, index) => {
      position.set(item.x, item.y, item.z);
      quaternion.setFromAxisAngle(axis, item.yaw ?? 0);
      if (Array.isArray(item.scale)) scaling.set(item.scale[0], item.scale[1], item.scale[2]);
      else scaling.setScalar(item.scale ?? 1);
      matrix.compose(position, quaternion, scaling);
      mesh.setMatrixAt(index, matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    sets.push({ moduleId: group.moduleId, variant: group.variant, mesh });
  }
  return sets;
}

/** 一组实例的总三角（预算/门禁用）：单几何三角 × 实例数。 */
export function kitInstanceTriangles(sets: readonly KitInstanceSet[]): number {
  return sets.reduce((sum, set) => {
    const geometry = set.mesh.geometry;
    const triangles = geometry.index ? geometry.index.count / 3 : geometry.getAttribute('position').count / 3;
    return sum + triangles * set.mesh.count;
  }, 0);
}