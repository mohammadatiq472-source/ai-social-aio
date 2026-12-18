import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { LIGHT_POOL_COLOR, lightPools } from './light-pools';

const lamps = [
  { x: 10, z: 20 },
  { x: -30, z: 5 },
  { x: 0, z: 0 },
  { x: 120, z: -80 },
  { x: -5, z: 44 },
];

function matrixAt(mesh: THREE.InstancedMesh, index: number) {
  const m = new THREE.Matrix4();
  mesh.getMatrixAt(index, m);
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  m.decompose(pos, quat, scale);
  return { pos, scale };
}

describe('lightPools', () => {
  it('实例数 = 路灯数，位置与默认半径正确（y 默认 0.03、半径 5.5）', () => {
    const pools = lightPools(lamps);
    expect(pools.mesh).toBeInstanceOf(THREE.InstancedMesh);
    expect(pools.mesh.count).toBe(lamps.length);
    lamps.forEach((lamp, i) => {
      const { pos, scale } = matrixAt(pools.mesh, i);
      expect(pos.x).toBeCloseTo(lamp.x, 5);
      expect(pos.z).toBeCloseTo(lamp.z, 5);
      expect(pos.y).toBeCloseTo(0.03, 5);
      expect(scale.x).toBeCloseTo(5.5, 5);
      expect(scale.z).toBeCloseTo(5.5, 5);
    });
    pools.dispose();
  });

  it('可覆盖 y 与半径', () => {
    const pools = lightPools(lamps.slice(0, 2), { y: 0.08, radius: 3 });
    const { pos, scale } = matrixAt(pools.mesh, 1);
    expect(pos.y).toBeCloseTo(0.08, 5);
    expect(scale.x).toBeCloseTo(3, 5);
    pools.dispose();
  });

  it('颜色 0xffd9a0、加法混合、不写深度、透明', () => {
    const pools = lightPools(lamps);
    const material = pools.mesh.material as THREE.MeshBasicMaterial;
    expect(material.color.getHex()).toBe(LIGHT_POOL_COLOR);
    expect(material.blending).toBe(THREE.AdditiveBlending);
    expect(material.depthWrite).toBe(false);
    expect(material.transparent).toBe(true);
    expect(material.map).toBeTruthy();
    pools.dispose();
  });

  it('setStrength：0 不可见，中间值改不透明度，>1 夹到 1，负值夹到 0', () => {
    const pools = lightPools(lamps);
    const material = pools.mesh.material as THREE.MeshBasicMaterial;
    pools.setStrength(0);
    expect(pools.mesh.visible).toBe(false);
    expect(material.opacity).toBe(0);
    pools.setStrength(0.5);
    expect(pools.mesh.visible).toBe(true);
    expect(material.opacity).toBeCloseTo(0.5, 5);
    pools.setStrength(2);
    expect(pools.mesh.visible).toBe(true);
    expect(material.opacity).toBe(1);
    pools.setStrength(-3);
    expect(pools.mesh.visible).toBe(false);
    expect(material.opacity).toBe(0);
    pools.dispose();
  });

  it('没有路灯时不显示（不会画出空层）', () => {
    const pools = lightPools([]);
    expect(pools.mesh.count).toBe(0);
    expect(pools.mesh.visible).toBe(false);
    pools.dispose();
  });

  it('dispose 释放几何、贴图与材质', () => {
    const pools = lightPools(lamps);
    const geometry = pools.mesh.geometry;
    const material = pools.mesh.material as THREE.MeshBasicMaterial;
    const map = material.map!;
    const geoSpy = vi.spyOn(geometry, 'dispose');
    const matSpy = vi.spyOn(material, 'dispose');
    const mapSpy = vi.spyOn(map, 'dispose');
    pools.dispose();
    expect(geoSpy).toHaveBeenCalledOnce();
    expect(matSpy).toHaveBeenCalledOnce();
    expect(mapSpy).toHaveBeenCalledOnce();
  });
});