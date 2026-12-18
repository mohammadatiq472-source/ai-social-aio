import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { CityDestructionStore } from './destruction-hooks';
import {
  GuangdongPropsController,
  planGuangdongProps,
  type GdPropPlacement,
} from './ground-l2-props';
import { planLingnanQilouStreet } from './lingnan-qilou-kit';
import { GdPropColliderRing } from './ground-l2-colliders';
import type { GroundL2Data } from './ground-l2';
import type { Rapier } from '../physics/bake';
import type RAPIER_NS from '@dimforge/rapier3d-compat';

function makeGroundL2Fixture(scene = 'chaozhou'): GroundL2Data {
  return {
    version: 1,
    scene,
    bounds: [-400, -400, 400, 400],
    stats: {},
    licenseAudit: {
      forbidCommercial: true,
      distributable: true,
      licenses: ['ODbL-1.0'],
      hasNonDistributable: false,
      nonDistributableLicensesPresent: [],
    },
    archways: [],
    groundShops: [
      { id: 'shop_1', name: '百年茶楼', rawCategory: 'restaurant', kind: 'food', buildingId: 'bldg_A', x: 10, z: 10, normal: [0, 1], t: 1 },
      { id: 'shop_2', name: '岭南百货', rawCategory: 'shop', kind: 'retail', buildingId: 'bldg_B', x: 40, z: 10, normal: [0, 1], t: 1 },
      { id: 'shop_3', name: '骑楼书局', rawCategory: 'books', kind: 'retail', buildingId: 'bldg_C', x: 75, z: 10, normal: [0, 1], t: 1 },
      { id: 'shop_4', name: '老字号烧腊', rawCategory: 'restaurant', kind: 'food', buildingId: 'bldg_D', x: 110, z: 10, normal: [0, 1], t: 1 },
    ],
    directoryBoards: [],
    towerInferences: [],
    streetSigns: [
      { id: 'sign_1', x: 55, z: 25, primaryRoad: '太平路', primaryDir: [1, 0], secondaryRoad: '义安路', secondaryDir: [0, 1] },
    ],
    houseNumbers: [],
  };
}

describe('CityDestructionStore 状态机与快照', () => {
  it('hideBuilding / hideProp / restore / reset 幂等且正确级联', () => {
    const store = new CityDestructionStore();
    const onChange = vi.fn();
    const unsub = store.onChange(onChange);

    expect(store.hideBuilding('way/100')).toBe(true);
    expect(store.hideBuilding('way/100')).toBe(false);
    expect(store.hideProp('shop_1')).toBe(true);
    expect(store.hideProp('shop_1')).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);

    expect(store.isBuildingHidden('way/100')).toBe(true);
    expect(store.isPropHidden('shop_99', 'way/100')).toBe(true);
    expect(store.isPropHidden('shop_1', 'way/200')).toBe(true);
    expect(store.isPropHidden('shop_99', 'way/200')).toBe(false);

    expect(store.restoreProp('shop_1')).toBe(true);
    expect(store.restoreBuilding('way/100')).toBe(true);
    expect(store.reset()).toBe(false);

    unsub();
    expect(store.hideBuilding('way/300')).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(4);
  });

  it('exportSnapshot / importSnapshot 支持确定性往返与非法输入拒止', () => {
    const a = new CityDestructionStore();
    a.hideBuilding('b_2');
    a.hideBuilding('b_1');
    a.hideProp('p_2');
    a.hideProp('p_1');
    const snap = a.exportSnapshot('futian');
    expect(snap).toEqual({
      version: 1,
      scene: 'futian',
      buildings: ['b_1', 'b_2'],
      props: ['p_1', 'p_2'],
    });

    const b = new CityDestructionStore();
    b.importSnapshot(snap);
    expect(b.exportSnapshot('futian')).toEqual(snap);
    expect(() => b.importSnapshot({ version: 2, scene: 'futian', buildings: [], props: [] })).toThrow();
  });
});

describe('GdPropPlacement buildingId 透传与控制器/碰撞环隐藏过滤', () => {
  it('planGuangdongProps 与 planLingnanQilouStreet 将 shop.buildingId 透传到建筑附属表皮', () => {
    const data = makeGroundL2Fixture('chaozhou');
    const gd = planGuangdongProps(data);
    const lq = planLingnanQilouStreet(data, gd);

    const teahouse = gd.find(p => p.moduleId === 'gd_teahouse_front');
    expect(teahouse?.buildingId).toBe('bldg_A');
    expect(gd.some(p => p.buildingId === 'bldg_A' || p.buildingId === 'bldg_B')).toBe(true);

    const bay = lq.find(p => p.moduleId === 'lq_bay_mid');
    expect(bay).toBeDefined();
    expect(['bldg_A', 'bldg_B', 'bldg_C', 'bldg_D']).toContain(bay?.buildingId);
  });

  it('GuangdongPropsController.setHiddenFilter 按 buildingId / sourceId 隐藏实例与接触阴影', () => {
    const p1: GdPropPlacement = {
      moduleId: 'gd_qilou_front',
      x: 5,
      y: 0,
      z: 5,
      yaw: 0,
      scale: [2.9, 6.2, 4.6],
      sourceId: 'shop_1',
      buildingId: 'bldg_A',
    };
    const p2: GdPropPlacement = {
      moduleId: 'gd_qilou_front',
      x: 18,
      y: 0,
      z: 5,
      yaw: 0,
      scale: [2.9, 6.2, 4.6],
      sourceId: 'shop_2',
      buildingId: 'bldg_B',
    };

    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshStandardMaterial();
    const instMesh = new THREE.InstancedMesh(geo, mat, 2);
    instMesh.name = 'city-l2-gd-gd_qilou_front#near';
    const aoMesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial(), 2);

    const ctrl = new GuangdongPropsController(
      [instMesh, aoMesh],
      [],
      [{
        moduleId: 'gd_qilou_front',
        items: [
          { placement: p1, matrix: new THREE.Matrix4(), aoMatrix: new THREE.Matrix4() },
          { placement: p2, matrix: new THREE.Matrix4(), aoMatrix: new THREE.Matrix4() },
        ],
        availableVariants: ['v1'],
        multiTier: false,
        buckets: new Map([
          ['near', { variant: 'v1', bucket: 'near', mesh: instMesh, triPerInstance: 12 }],
        ]),
        culledCount: 0,
      }],
      aoMesh,
    );

    ctrl.update(0, 0, true);
    expect(instMesh.count).toBe(2);
    expect(aoMesh.count).toBe(2);

    ctrl.setHiddenFilter(new Set(), new Set(['bldg_A']));
    expect(instMesh.count).toBe(1);
    expect(aoMesh.count).toBe(1);

    ctrl.setHiddenFilter(new Set(['shop_2']), new Set(['bldg_A']));
    expect(instMesh.count).toBe(0);
    expect(instMesh.visible).toBe(false);
    expect(aoMesh.count).toBe(0);

    ctrl.setHiddenFilter(new Set(), new Set());
    expect(instMesh.count).toBe(2);
    geo.dispose();
    mat.dispose();
    aoMesh.geometry.dispose();
    (aoMesh.material as THREE.Material).dispose();
  });

  it('GdPropColliderRing.setHiddenFilter 会立即删除已隐藏建筑/表皮的物理碰撞体', () => {
    const removed: unknown[] = [];
    let seq = 0;
    const fakeDesc = {
      setTranslation() { return this; },
      setRotation() { return this; },
      setCollisionGroups() { return this; },
      setFriction() { return this; },
      setRestitution() { return this; },
    };
    const fakeRapier = {
      ColliderDesc: {
        cuboid: () => fakeDesc,
        cylinder: () => fakeDesc,
      },
    } as unknown as Rapier;
    const fakeWorld = {
      createCollider: () => ({ id: ++seq }),
      removeCollider: (c: unknown) => removed.push(c),
    } as unknown as RAPIER_NS.World;

    const ring = new GdPropColliderRing(
      [
        {
          moduleId: 'gd_qilou_front',
          x: 5,
          y: 0,
          z: 5,
          yaw: 0,
          scale: [2.9, 6.2, 4.6],
          sourceId: 'shop_1',
          buildingId: 'bldg_A',
        },
        {
          moduleId: 'gd_qilou_front',
          x: 18,
          y: 0,
          z: 5,
          yaw: 0,
          scale: [2.9, 6.2, 4.6],
          sourceId: 'shop_2',
          buildingId: 'bldg_B',
        },
      ],
      fakeRapier,
      fakeWorld,
    );

    ring.update(10, 5, true);
    expect(ring.stats().activeColliders).toBe(4);

    ring.setHiddenFilter(new Set(), new Set(['bldg_A']));
    expect(ring.stats().activeColliders).toBe(2);
    expect(removed).toHaveLength(2);

    ring.setHiddenFilter(new Set(['shop_2']), new Set(['bldg_A']));
    expect(ring.stats().activeColliders).toBe(0);

    ring.setHiddenFilter(new Set(), new Set());
    expect(ring.stats().activeColliders).toBe(4);
    ring.dispose();
  });
});
