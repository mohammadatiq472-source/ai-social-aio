import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { buildKitInstances, kitInstanceTriangles, type KitPlacement } from './kit-instances';
import type { KitModule } from './kit-registry';

const box = new THREE.BoxGeometry(1, 2, 1);
const cone = new THREE.ConeGeometry(0.5, 2, 6);

const modules: Record<string, KitModule> = {
  tree_a: {
    file: { v1: 'tree_a/v1.glb', v2: 'tree_a/v2.glb' },
    triangles: 120,
    bounds: { min: [-1, 0, -1] as [number, number, number], max: [1, 3, 1] as [number, number, number] },
  },
  lamp_a: {
    file: { v1: 'lamp_a/v1.glb' },
    triangles: 60,
    bounds: { min: [-0.2, 0, -0.2] as [number, number, number], max: [0.2, 6, 0.2] as [number, number, number] },
  },
};

const geometries = new Map<string, THREE.BufferGeometry>([['tree_a', box], ['lamp_a', cone]]);

function placement(moduleId: string, x: number, z: number, hash: number): KitPlacement {
  return { moduleId, x, y: 0.12, z, hash };
}

describe('kit 实例化放置器', () => {
  it('同模块同变体合并成一个 InstancedMesh；不同模块分开', () => {
    const sets = buildKitInstances(geometries, modules, [
      placement('tree_a', 0, 0, 1), placement('tree_a', 10, 0, 2),
      placement('lamp_a', 5, 5, 3),
    ]);
    const treeSets = sets.filter(set => set.moduleId === 'tree_a');
    const lampSets = sets.filter(set => set.moduleId === 'lamp_a');
    expect(treeSets.length).toBeGreaterThanOrEqual(1);
    expect(treeSets.reduce((sum, set) => sum + set.mesh.count, 0)).toBe(2);
    expect(lampSets.length).toBe(1);
    expect(lampSets[0]!.mesh.count).toBe(1);
  });

  it('矩阵写入位置/朝向/缩放', () => {
    const sets = buildKitInstances(geometries, modules, [
      { moduleId: 'lamp_a', x: 3, y: 1, z: -2, yaw: Math.PI / 2, scale: 2, hash: 9 },
    ]);
    const mesh = sets[0]!.mesh;
    const matrix = new THREE.Matrix4();
    mesh.getMatrixAt(0, matrix);
    const position = new THREE.Vector3(), quaternion = new THREE.Quaternion(), scale = new THREE.Vector3();
    matrix.decompose(position, quaternion, scale);
    expect(position.toArray().map(value => Math.round(value * 100) / 100)).toEqual([3, 1, -2]);
    expect(Math.round(scale.x * 100) / 100).toBe(2);
    const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(quaternion);
    expect(Math.abs(forward.x)).toBeGreaterThan(0.99);
  });

  it('未知模块/缺几何的摆放被跳过；空表返回空', () => {
    expect(buildKitInstances(geometries, modules, [])).toEqual([]);
    const sets = buildKitInstances(geometries, modules, [placement('missing', 0, 0, 1)]);
    expect(sets).toEqual([]);
  });

  it('实例三角统计 = 单几何三角 × 实例数', () => {
    const sets = buildKitInstances(geometries, modules, [
      placement('lamp_a', 0, 0, 1), placement('lamp_a', 1, 0, 2),
    ]);
    const geometryTriangles = cone.index!.count / 3;
    expect(kitInstanceTriangles(sets)).toBe(geometryTriangles * 2);
  });

  it('确定性：同一摆放表两次构建名字/顺序一致', () => {
    const input = [placement('tree_a', 0, 0, 1), placement('lamp_a', 0, 0, 2), placement('tree_a', 4, 4, 3)];
    const first = buildKitInstances(geometries, modules, input).map(set => set.mesh.name);
    const second = buildKitInstances(geometries, modules, input).map(set => set.mesh.name);
    expect(second).toEqual(first);
  });
});