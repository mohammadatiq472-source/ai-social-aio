import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { CityData } from '../data';
import type { KitAssetMap } from '../kit-gltf';
import type { KitRegistry } from '../kit-registry';
import { placeStreetProps, type PropPlacement } from './placement';
import { buildPropLayer, INSTANCED_KINDS, PROP_BUDGET, PROP_SHADOW_CAST, SKIPPED_KINDS } from './instances';

const p = (kind: PropPlacement['kind'], x: number, z: number, variant = 0, yaw = 0): PropPlacement =>
  ({ kind, x, z, yaw, variant });

const SAMPLE: PropPlacement[] = [
  p('lamp', 0, 0), p('lamp', 20, 0), p('pole', 0, 10),
  p('bin', 0, -10, 0), p('bin', 5, -10, 1), p('hydrant', 10, -10),
  p('bench', 0, 20, 0, 1.2), p('tree', 0, 30), p('parked', 0, 40),
];

const bounds = { min: [0, 0, 0] as [number, number, number], max: [1, 1, 1] as [number, number, number] };

/** 假注册表：street 六个模块；bin 有 4 个变体、tree 有 3 个变体（与真注册表一致）。 */
const REGISTRY: KitRegistry = {
  version: 2,
  modules: {
    lamp: { file: { v1: 'street/lamp/v1.glb' }, triangles: 56, bounds },
    pole: { file: { v1: 'street/pole/v1.glb' }, triangles: 128, bounds },
    bin: {
      file: { v1: 'street/bin/v1.glb', v2: 'street/bin/v2.glb', v3: 'street/bin/v3.glb', v4: 'street/bin/v4.glb' },
      triangles: 48, bounds,
    },
    hydrant: { file: { v1: 'street/hydrant/v1.glb' }, triangles: 86, bounds },
    bench: { file: { v1: 'street/bench/v1.glb' }, triangles: 72, bounds },
    tree: {
      file: { v1: 'street/tree/v1.glb', v2: 'street/tree/v2.glb', v3: 'street/tree/v3.glb' },
      triangles: 320, bounds,
    },
  },
};

/** 假资产表：每个 (module, variant) 一个 12 三角的盒子 + 共享顶点色材质。 */
function fakeAssets(registry: KitRegistry, skip: string[] = []): KitAssetMap {
  const map: KitAssetMap = new Map();
  for (const [id, module] of Object.entries(registry.modules)) {
    if (skip.includes(id)) continue;
    for (const variant of Object.keys(module.file)) {
      const material = new THREE.MeshStandardMaterial({ vertexColors: true });
      map.set(`${id}#${variant}`, {
        geometry: new THREE.BoxGeometry(1, 1, 1),
        material,
        materials: [material],
        reflection: false,
      });
    }
  }
  return map;
}

const ASSETS = fakeAssets(REGISTRY);

function meshes(layer: ReturnType<typeof buildPropLayer>): THREE.InstancedMesh[] {
  return layer.group.children as THREE.InstancedMesh[];
}

describe('buildPropLayer：来自 kit 资产的分组与计数', () => {
  it('counts 与 placements 一致，parked 记 0（tree 已接，W-034）', () => {
    const layer = buildPropLayer(SAMPLE, { assets: ASSETS, registry: REGISTRY });
    expect(layer.counts).toEqual({ lamp: 2, pole: 1, bin: 2, hydrant: 1, bench: 1, tree: 1, parked: 0 });
    const placed = SAMPLE.filter((item) => !SKIPPED_KINDS.includes(item.kind)).length;
    const sum = INSTANCED_KINDS.reduce((acc, kind) => acc + layer.counts[kind]!, 0);
    expect(sum).toBe(placed);
    layer.dispose();
  });

  it('每个 (kind, variant) 一个 InstancedMesh，名字用注册表变体键 vN', () => {
    const layer = buildPropLayer(SAMPLE, { assets: ASSETS, registry: REGISTRY });
    const names = meshes(layer).map((mesh) => mesh.name).sort();
    expect(names).toEqual(['props-bench#v1', 'props-bin#v1', 'props-bin#v2', 'props-hydrant#v1', 'props-lamp#v1', 'props-pole#v1', 'props-tree#v1']);
    expect(layer.drawCalls).toBe(meshes(layer).length);
    const lamp = meshes(layer).find((mesh) => mesh.name === 'props-lamp#v1')!;
    expect(lamp.count).toBe(2);
    layer.dispose();
  });

  it('实例矩阵用摆放表的 x / z / yaw', () => {
    const layer = buildPropLayer([p('bench', 3, 4, 0, Math.PI / 2)], { assets: ASSETS, registry: REGISTRY });
    const bench = meshes(layer)[0]!;
    const matrix = new THREE.Matrix4();
    bench.getMatrixAt(0, matrix);
    const pos = new THREE.Vector3().setFromMatrixPosition(matrix);
    expect(pos.x).toBeCloseTo(3, 6);
    expect(pos.y).toBeCloseTo(0, 6);
    expect(pos.z).toBeCloseTo(4, 6);
    const forward = new THREE.Vector3(0, 0, 1).applyMatrix4(matrix).sub(pos);
    expect(forward.x).toBeCloseTo(1, 6);
    expect(forward.z).toBeCloseTo(0, 6);
    layer.dispose();
  });

  it('变体按注册表取模：lamp 只有一个变体→合并；bin 的 2/3 → v3/v4', () => {
    const layer = buildPropLayer(
      [p('lamp', 0, 0, 0), p('lamp', 1, 0, 1), p('lamp', 2, 0, 2), p('lamp', 3, 0, 3),
       p('bin', 4, 0, 2), p('bin', 5, 0, 3)],
      { assets: ASSETS, registry: REGISTRY },
    );
    const names = meshes(layer).map((mesh) => mesh.name).sort();
    expect(names).toEqual(['props-bin#v3', 'props-bin#v4', 'props-lamp#v1']);
    expect(layer.counts['lamp']).toBe(4);
    layer.dispose();
  });

  it('maxPerKind 按种类截断，保留摆放表靠前的', () => {
    const layer = buildPropLayer([p('lamp', 0, 0), p('lamp', 1, 0), p('lamp', 2, 0), p('pole', 3, 0)],
      { assets: ASSETS, registry: REGISTRY, maxPerKind: 2 });
    expect(layer.counts['lamp']).toBe(2);
    expect(layer.counts['pole']).toBe(1);
    expect(layer.sample(10).some((item) => item.x === 2)).toBe(false);
    layer.dispose();
  });

  it('阴影：路灯/电线杆/长椅投，垃圾桶/消防栓不投，全都不接收', () => {
    const layer = buildPropLayer(SAMPLE, { assets: ASSETS, registry: REGISTRY });
    for (const mesh of meshes(layer)) {
      const kind = (mesh.name.split('#')[0] ?? '').replace('props-', '') as keyof typeof PROP_SHADOW_CAST;
      expect(mesh.castShadow).toBe(PROP_SHADOW_CAST[kind]);
      expect(mesh.receiveShadow).toBe(false);
    }
    layer.dispose();
  });

  it('材质直接用 kit 资产的那一份（共享，不自造颜色）', () => {
    const layer = buildPropLayer([p('hydrant', 0, 0)], { assets: ASSETS, registry: REGISTRY });
    const mesh = meshes(layer)[0]!;
    expect(mesh.material).toBe(ASSETS.get('hydrant#v1')!.material);
    layer.dispose();
  });
});

describe('buildPropLayer：资产缺失 → 整层不挂（不退回代码几何）', () => {
  it('资产表为空：返回空层并 console.warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const layer = buildPropLayer(SAMPLE, { assets: new Map(), registry: REGISTRY });
    expect(layer.group.children.length).toBe(0);
    expect(layer.drawCalls).toBe(0);
    expect(layer.counts['lamp']).toBe(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    layer.dispose();
  });

  it('缺一个 kind 的资产：整层不挂并点名缺哪个', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const partial = fakeAssets(REGISTRY, ['hydrant']);
    const layer = buildPropLayer(SAMPLE, { assets: partial, registry: REGISTRY });
    expect(layer.group.children.length).toBe(0);
    expect(String(warn.mock.calls[0]?.[0])).toContain('hydrant');
    warn.mockRestore();
    layer.dispose();
  });

  it('不给 assets：整层不挂', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const layer = buildPropLayer(SAMPLE);
    expect(layer.group.children.length).toBe(0);
    warn.mockRestore();
    layer.dispose();
  });
});

describe('sample', () => {
  it('均匀抽样：n 大于总数时全给，且同输入同输出', () => {
    const layer = buildPropLayer(SAMPLE, { assets: ASSETS, registry: REGISTRY });
    const all = layer.sample(99);
    expect(all.length).toBe(8);
    expect(layer.sample(99)).toEqual(all);
    expect(layer.sample(3).length).toBe(3);
    expect(new Set(layer.sample(3).map((item) => `${item.x},${item.z}`)).size).toBe(3);
    expect(layer.sample(0)).toEqual([]);
    layer.dispose();
  });
});

describe('dispose', () => {
  it('只清空 group，不 dispose 共享的 kit 几何/材质', () => {
    const layer = buildPropLayer(SAMPLE, { assets: ASSETS, registry: REGISTRY });
    const disposed: string[] = [];
    for (const mesh of meshes(layer)) {
      mesh.geometry.addEventListener('dispose', () => disposed.push(mesh.name));
    }
    layer.dispose();
    expect(disposed).toEqual([]);
    expect(layer.group.children.length).toBe(0);
  });
});

describe('福田全量（样板预算）', () => {
  it('counts / triangles / drawCalls 在预算内，tree 已接（W-034）', () => {
    const futian = JSON.parse(readFileSync(new URL('../../../assets/city/futian.json', import.meta.url), 'utf-8')) as CityData;
    const placements = placeStreetProps({ roads: futian.roads, buildings: futian.buildings });
    const layer = buildPropLayer(placements, { assets: fakeAssets(REGISTRY), registry: REGISTRY });
    console.log('[T-034] 福田 placements =', placements.length, 'counts =', JSON.stringify(layer.counts),
                'triangles(fakeGeom) =', layer.triangles, 'drawCalls =', layer.drawCalls);
    expect(layer.drawCalls).toBeLessThanOrEqual(PROP_BUDGET.drawCalls);
    expect(layer.triangles).toBeLessThanOrEqual(PROP_BUDGET.triangles);
    // W-034：tree 已接，counts 必须 > 0；parked 仍由别的层接，记 0。
    expect(layer.counts['tree']).toBeGreaterThan(0);
    for (const kind of SKIPPED_KINDS) expect(layer.counts[kind]).toBe(0);
    layer.dispose();
  });

  it('W-034：真实 tree 几何（320 三角/棵）下总三角 ≤ 1.6M 预算', () => {
    const futian = JSON.parse(readFileSync(new URL('../../../assets/city/futian.json', import.meta.url), 'utf-8')) as CityData;
    const placements = placeStreetProps({ roads: futian.roads, buildings: futian.buildings });
    // 用真实三角数（registry.triangles）估：tree 320、lamp 56…；几何用盒子但按 registry 三角计。
    const treeCount = placements.filter((item) => item.kind === 'tree').length;
    const treeTriangles = treeCount * REGISTRY.modules['tree']!.triangles;
    console.log('[T-034] futian tree =', treeCount, '棵 × 320 =', treeTriangles, '三角');
    expect(treeCount).toBeGreaterThan(0);
    expect(treeTriangles).toBeLessThanOrEqual(PROP_BUDGET.triangles);
  });
});