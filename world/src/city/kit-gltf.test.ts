import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { disposeKitAssets, kitAssetKey, loadKitAssets } from './kit-gltf';
import type { KitRegistry } from './kit-registry';

/**
 * GLB 加载通道：registry → 文件 → 合并几何 → 材质选择。
 *
 * 这些测试**不碰网络**：用一个假 loader 返回 THREE.Scene，验证真正属于运行时的约定：
 * 1. 一个 GLB 里的多个 mesh 被压平成一份几何（世界矩阵应用过）；
 * 2. 带 COLOR_0 的几何拿到 vertexColors 材质（否则 Blender 的顶点色白导）；
 * 3. 单文件失败只跳过该变体；`disposeKitAssets` 释放几何/材质。
 */
const registry: KitRegistry = {
  version: 1,
  modules: {
    shopfront_a: { file: { v1: 'shopfront_a/v1.glb', v2: 'shopfront_a/v2.glb' }, triangles: 12, bounds: { min: [0, 0, 0], max: [1, 1, 1] } },
  },
};

function box(color: THREE.ColorRepresentation, x: number): THREE.Mesh {
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  const colors = new Float32Array(geometry.getAttribute('position').count * 3).fill(0.5);
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color }));
  mesh.position.x = x;
  return mesh;
}

describe('kit GLB 加载', () => {
  it('多 mesh 压平、应用世界矩阵、带顶点色用 vertexColors 材质', async () => {
    const scene = new THREE.Scene();
    scene.add(box(0xff0000, 0), box(0x00ff00, 4));
    const assets = await loadKitAssets(registry, 'assets/city/kit/', { load: async () => scene });

    const asset = assets.get(kitAssetKey('shopfront_a', 'v1'));
    expect(asset).toBeDefined();
    expect(asset!.geometry.getAttribute('color')).toBeDefined();
    expect((asset!.material as THREE.MeshStandardMaterial).vertexColors).toBe(true);
    asset!.geometry.computeBoundingBox();
    // 两个盒子中心在 x=0 与 x=4：压平后包围盒横跨约 [−0.5, 4.5]。
    expect(asset!.geometry.boundingBox!.min.x).toBeCloseTo(-0.5, 5);
    expect(asset!.geometry.boundingBox!.max.x).toBeCloseTo(4.5, 5);

    disposeKitAssets(assets);
    expect(assets.size).toBe(0);
  });

  it('单个变体加载失败只跳过该变体，不抛错', async () => {
    const scene = new THREE.Scene();
    scene.add(box(0xffffff, 0));
    const load = vi.fn(async (url: string) => {
      if (url.includes('v2')) throw new Error('404');
      return scene;
    });
    const assets = await loadKitAssets(registry, 'assets/city/kit/', { load });
    expect(load).toHaveBeenCalledTimes(2);
    expect(assets.has(kitAssetKey('shopfront_a', 'v1'))).toBe(true);
    expect(assets.has(kitAssetKey('shopfront_a', 'v2'))).toBe(false);
    disposeKitAssets(assets);
  });

  it('filter 只加载指定模块（不产生多余请求）', async () => {
    const scene = new THREE.Scene();
    scene.add(box(0xffffff, 0));
    const load = vi.fn(async () => scene);
    const other: KitRegistry = {
      version: 1,
      modules: {
        ...registry.modules,
        roof_tank: { file: { v1: 'roof_tank/v1.glb' }, triangles: 10, bounds: { min: [0, 0, 0], max: [1, 1, 1] } },
      },
    };
    const assets = await loadKitAssets(other, 'assets/city/kit/', { filter: id => id === 'shopfront_a', load });
    expect(load).toHaveBeenCalledTimes(2);
    expect([...assets.keys()].every(key => key.startsWith('shopfront_a#'))).toBe(true);
    disposeKitAssets(assets);
  });

  it('多 mesh 混合属性 + 多材质：不再被 merge 丢弃，材质数组与贴图都在（W-021）', async () => {
    // 复刻 cs_shutter / crt_facade_block 的真实结构：贴图件带 uv，框/玻璃件不带 uv。
    const textured = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ name: 'CityKit_ShutterLamella', map: new THREE.Texture() }),
    );
    const frame = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ name: 'CityKit_ShutterFrameDark' }),
    );
    frame.geometry.deleteAttribute('uv'); // 关键：框件没有 uv
    frame.position.x = 2;
    const scene = new THREE.Scene();
    scene.add(textured, frame);
    const assets = await loadKitAssets(registry, 'assets/city/kit/', { load: async () => scene });
    const asset = assets.get(kitAssetKey('shopfront_a', 'v1'));
    expect(asset).toBeDefined();
    // 多材质：两份，主材质是带贴图的第一份，名字与 GLB 一致。
    expect(asset!.materials).toHaveLength(2);
    expect(asset!.material).toBe(asset!.materials[0]);
    expect(asset!.material.name).toBe('CityKit_ShutterLamella');
    expect((asset!.material as THREE.MeshStandardMaterial).map).toBeTruthy();
    expect(asset!.materials[1]!.name).toBe('CityKit_ShutterFrameDark');
    // 几何带 groups（两段材质分组），包围盒横跨两个盒子。
    expect(asset!.geometry.groups.length).toBe(2);
    asset!.geometry.computeBoundingBox();
    expect(asset!.geometry.boundingBox!.min.x).toBeCloseTo(-0.5, 5);
    expect(asset!.geometry.boundingBox!.max.x).toBeCloseTo(2.5, 5);
    disposeKitAssets(assets);
  });

  it('单材质多零件资产不建 groups（drawCall 不涨）', async () => {
    // W-021 Lead 复核补：mergeGeometries(useGroups) 只在真多材质时开。
    // 单材质多零件（zsml 外壳 / street kit）如果也建 groups，渲染器按组各画一次，
    // InstancedMesh 的 drawCall 会成倍涨——这条锁住"单材质 = 没有 groups"。
    const material = new THREE.MeshStandardMaterial({ name: 'CityKit_Single' });
    const scene = new THREE.Scene();
    const left = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
    const right = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
    left.position.x = -1;
    right.position.x = 1;
    scene.add(left, right);
    const assets = await loadKitAssets(registry, 'assets/city/kit/', { load: async () => scene });
    const asset = assets.get(kitAssetKey('shopfront_a', 'v1'))!;
    expect(asset.materials).toHaveLength(1);
    expect(asset.geometry.groups.length).toBe(0);
    disposeKitAssets(assets);
  });

  it('kit_reflection 自定义属性被读成 asset.reflection（不再是死属性）', async () => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    mesh.userData.kit_reflection = true;
    const scene = new THREE.Scene();
    scene.add(mesh);
    const assets = await loadKitAssets(registry, 'assets/city/kit/', { load: async () => scene });
    expect(assets.get(kitAssetKey('shopfront_a', 'v1'))!.reflection).toBe(true);
    disposeKitAssets(assets);
  });
});
