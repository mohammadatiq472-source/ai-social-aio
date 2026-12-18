import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { parseCityData, type CityData } from './data';
import { parseKitRegistry } from './kit-registry';
import type { KitAssetMap } from './kit-gltf';
import { kitAssetKey } from './kit-gltf';
import {
  bakeKitCollisions, mountKitVisuals, planKitBuilders, plannedBuildingIds,
  towerKitBuilder, villageKitBuilder, type KitBuilder, type KitBuilderPlacement, type KitBuilderStats,
} from './kit-builders';
import { towerKitLayout } from './tower-kit';
import { villageKitLayout } from './village-kit';

const city = (): CityData => parseCityData({
  version: 1, name: 'kit-builders-fixture', origin: [113.945, 22.532],
  bounds: [-500, -500, 500, 500], spawn: [0, 0.12, 0],
  buildings: [], roads: [], street: { pavingHeight: 0.12, paving: [], placements: [] },
  attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
});

const registry = () => parseKitRegistry({ version: 1, modules: {} });

function placement(moduleId: string, variant: string, x: number): KitBuilderPlacement {
  const matrix = new THREE.Matrix4().makeTranslation(x, 1, 2);
  return { moduleId, variant, matrix };
}

function fakeBuilder(id: string, placements: KitBuilderPlacement[]): KitBuilder<KitBuilderStats> {
  const stats: KitBuilderStats = {
    buildingIds: placements.length ? [`fixture/${id}-building`] : [],
    triangles: placements.length * 10,
    drawCalls: new Set(placements.map(item => `${item.moduleId}#${item.variant}`)).size,
  };
  return {
    category: id,
    label: `${id}-kit`,
    assetFallback: '保留原体块',
    meshPrefix: `city-${id}-kit-`,
    coreMeshName: `city-${id}-cores`,
    castShadow: key => key.startsWith('roof'),
    layout: () => ({ placements, stats }),
    coreGeometry: () => new THREE.BufferGeometry(),
    collisionGeometry: () => new THREE.BufferGeometry(),
  };
}

function assetsOf(placements: KitBuilderPlacement[], skip: string | null = null): KitAssetMap {
  const assets: KitAssetMap = new Map();
  for (const item of new Set(placements.map(entry => kitAssetKey(entry.moduleId, entry.variant)))) {
    if (item === skip) continue;
    const material = new THREE.MeshBasicMaterial();
    assets.set(item, {
      geometry: new THREE.BufferGeometry(),
      material,
      materials: [material],
      reflection: false,
    });
  }
  return assets;
}

describe('kit builders 统一入口', () => {
  it('enabled=false：一个都不规划，ids 为空', () => {
    const builder = fakeBuilder('tower', [placement('m', 'v1', 0)]);
    const [planned] = planKitBuilders([builder], {
      data: city(), registry: registry(), assets: assetsOf([placement('m', 'v1', 0)]), enabled: false,
    });
    expect(planned!.layout).toBeNull();
    expect(planned!.stats).toBeNull();
    expect(planned!.ids.size).toBe(0);
  });

  it('资产门：缺任何一个 module#variant 就整体回退并打同一条警告', () => {
    const placements = [placement('m', 'v1', 0), placement('m', 'v2', 4)];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const [planned] = planKitBuilders([fakeBuilder('tower', placements)], {
        data: city(), registry: registry(), assets: assetsOf(placements, 'm#v2'), enabled: true,
      });
      expect(planned!.layout).toBeNull();
      expect(planned!.stats).toBeNull();
      expect(planned!.ids.size).toBe(0);
      expect(warn).toHaveBeenCalledWith('[tower-kit] 资产不完整，保留原体块');
    } finally {
      warn.mockRestore();
    }
  });

  it('规划通过：layout/stats/ids 原样带出，排除表是并集', () => {
    const tower = fakeBuilder('tower', [placement('a', 'v1', 0)]);
    const village = fakeBuilder('village', [placement('b', 'v1', 8)]);
    const planned = planKitBuilders([tower, village], {
      data: city(), registry: registry(),
      assets: assetsOf([...towerPlacements(), ...villagePlacements()]), enabled: true,
    });
    expect(planned[0]!.stats!.buildingIds).toEqual(['fixture/tower-building']);
    expect(planned[1]!.stats!.buildingIds).toEqual(['fixture/village-building']);
    expect([...plannedBuildingIds(planned)].sort()).toEqual(['fixture/tower-building', 'fixture/village-building']);
  });

  it('挂载阶段：先内芯、再按 module#variant 成组；命名/阴影/矩阵/材质都与声明一致', () => {
    const placements = [placement('roof_a', 'v1', 0), placement('roof_a', 'v1', 4), placement('wall_b', 'v2', 8)];
    const builder = fakeBuilder('tower', placements);
    const assets = assetsOf(placements);
    const [planned] = planKitBuilders([builder], { data: city(), registry: registry(), assets, enabled: true });
    const order: string[] = [];
    const meshes: THREE.InstancedMesh[] = [];
    const pushed: THREE.Material[][] = [];
    mountKitVisuals([planned!], {
      data: city(), assets,
      addCore: name => order.push(`core:${name}`),
      addInstance: mesh => { order.push(`mesh:${mesh.name}`); meshes.push(mesh); },
      pushMaterials: materials => pushed.push([...materials]),
    });
    expect(order[0]).toBe('core:city-tower-cores');
    expect(order.slice(1)).toEqual(['mesh:city-tower-kit-roof_a#v1', 'mesh:city-tower-kit-wall_b#v2']);
    const roofMesh = meshes.find(mesh => mesh.name.endsWith('roof_a#v1'))!;
    const wallMesh = meshes.find(mesh => mesh.name.endsWith('wall_b#v2'))!;
    expect(roofMesh.castShadow).toBe(true);
    expect(wallMesh.castShadow).toBe(false);
    expect(roofMesh.receiveShadow).toBe(true);
    expect(roofMesh.count).toBe(2);
    const matrix = new THREE.Matrix4();
    roofMesh.getMatrixAt(1, matrix);
    expect(matrix.elements[12]).toBeCloseTo(4, 6);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toHaveLength(2);
  });

  it('多材质资产：InstancedMesh 用材质数组，台账收全部材质（W-021）', () => {
    const placements = [placement('crt_facade_block', 'v1', 0)];
    const builder = fakeBuilder('tower', placements);
    const assets = assetsOf(placements);
    const asset = assets.get('crt_facade_block#v1')!;
    // 模拟多材质资产：几何带 groups，materials 两份。
    const second = new THREE.MeshBasicMaterial();
    asset.geometry.addGroup(0, 3, 0);
    asset.geometry.addGroup(3, 3, 1);
    asset.materials = [asset.material, second];
    const [planned] = planKitBuilders([builder], { data: city(), registry: registry(), assets, enabled: true });
    const meshes: THREE.InstancedMesh[] = [];
    const pushed: THREE.Material[][] = [];
    mountKitVisuals([planned!], {
      data: city(), assets,
      addCore: () => {}, addInstance: mesh => meshes.push(mesh),
      pushMaterials: materials => pushed.push([...materials]),
    });
    const mesh = meshes.find(entry => entry.name.endsWith('crt_facade_block#v1'))!;
    expect(Array.isArray(mesh.material)).toBe(true);
    expect((mesh.material as THREE.Material[]).length).toBe(2);
    expect(pushed[0]).toHaveLength(2);
  });

  it('ids 为空：不挂内芯也不建网格（与「没有可拼的楼」等价）', () => {
    const builder = fakeBuilder('tower', []);
    const [planned] = planKitBuilders([builder], {
      data: city(), registry: registry(), assets: assetsOf([]), enabled: true,
    });
    let coreCalls = 0, meshCalls = 0;
    mountKitVisuals([planned!], {
      data: city(), assets: assetsOf([]),
      addCore: () => coreCalls++, addInstance: () => meshCalls++, pushMaterials: () => {},
    });
    expect(coreCalls).toBe(0);
    expect(meshCalls).toBe(0);
  });

  it('碰撞阶段：按 builder 顺序各烘焙一次，几何交给调用方 dispose', () => {
    const tower = fakeBuilder('tower', [placement('a', 'v1', 0)]);
    const village = fakeBuilder('village', [placement('b', 'v1', 8)]);
    const planned = planKitBuilders([tower, village], {
      data: city(), registry: registry(),
      assets: assetsOf([placement('a', 'v1', 0), placement('b', 'v1', 8)]), enabled: true,
    });
    const baked: number[] = [];
    bakeKitCollisions(planned, {
      data: city(),
      bake: geometry => {
        baked.push(1);
        geometry.dispose();
      },
    });
    expect(baked).toHaveLength(2);
  });

  it('真实福田：两个 builder 的布局与直接调用逐矩阵一致，声明与旧实现逐字一致', () => {
    const data = parseCityData(JSON.parse(readFileSync(
      new URL('../../assets/city/futian.json', import.meta.url), 'utf8')));
    const kits = parseKitRegistry(JSON.parse(readFileSync(
      new URL('../../assets/city/kit/registry.json', import.meta.url), 'utf8')));
    const tower = towerKitBuilder.layout(data, kits);
    const directTower = towerKitLayout(data, kits);
    expect(tower.placements.map(item => [...item.matrix.elements]))
      .toEqual(directTower.placements.map(item => [...item.matrix.elements]));
    expect(tower.stats).toEqual(directTower.stats);
    const village = villageKitBuilder.layout(data, kits);
    const directVillage = villageKitLayout(data, kits);
    expect(village.placements.map(item => [...item.matrix.elements]))
      .toEqual(directVillage.placements.map(item => [...item.matrix.elements]));
    expect(village.stats).toEqual(directVillage.stats);
    expect(towerKitBuilder.meshPrefix).toBe('city-tower-kit-');
    expect(towerKitBuilder.coreMeshName).toBe('city-tower-cores');
    expect(towerKitBuilder.castShadow('tw_curtain#v1')).toBe(false);
    expect(villageKitBuilder.meshPrefix).toBe('city-village-kit-');
    expect(villageKitBuilder.coreMeshName).toBe('city-village-cores');
    expect(villageKitBuilder.castShadow('uv_roof_shed#v1')).toBe(true);
    expect(villageKitBuilder.castShadow('uv_window#v1')).toBe(false);
  });
});

function towerPlacements(): KitBuilderPlacement[] { return [placement('a', 'v1', 0)]; }
function villagePlacements(): KitBuilderPlacement[] { return [placement('b', 'v1', 8)]; }