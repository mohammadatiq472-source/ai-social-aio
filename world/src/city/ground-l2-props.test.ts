import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { type GroundL2Data } from './ground-l2';
import { type KitAssetMap } from './kit-gltf';
import {
  GD_PROP_LOD,
  GD_PROP_MODULES,
  GD_PROP_SPECS,
  buildGuangdongPropsMeshes,
  createGuangdongPropsController,
  gdPropLodVariant,
  isGuangdongPropModule,
  planGuangdongProps,
} from './ground-l2-props';

function makeGroundL2(scene: string): GroundL2Data {
  const groundShops: GroundL2Data['groundShops'] = [];
  for (let i = 0; i < 12; i++) {
    groundShops.push({
      id: `tea-${i}`,
      name: `老广茶楼${i}`,
      rawCategory: 'restaurant',
      kind: 'dining',
      buildingId: `b-tea-${i}`,
      x: i * 16,
      z: 0,
      normal: [0, 1],
      t: 0.5,
    });
    groundShops.push({
      id: `stall-${i}`,
      name: `深夜烧烤大排档${i}`,
      rawCategory: 'fast_food',
      kind: 'dining',
      buildingId: `b-stall-${i}`,
      x: i * 28,
      z: 40,
      normal: [0, -1],
      t: 0.5,
    });
    groundShops.push({
      id: `qilou-${i}`,
      name: `百货商行${i}`,
      rawCategory: 'shop',
      kind: 'shop',
      buildingId: `b-qilou-${i}`,
      x: i * 18,
      z: 80,
      normal: [1, 0],
      t: 0.5,
    });
  }
  return {
    version: 1,
    scene,
    bounds: [-200, -200, 400, 400],
    stats: {},
    licenseAudit: {
      forbidCommercial: false,
      distributable: true,
      licenses: ['ODbL'],
      hasNonDistributable: false,
      nonDistributableLicensesPresent: [],
    },
    archways: [],
    groundShops,
    directoryBoards: [],
    towerInferences: [],
    streetSigns: [
      {
        id: 'cross-1',
        x: 50,
        z: 120,
        primaryRoad: '牌坊街',
        primaryDir: [1, 0],
        secondaryRoad: '太平路',
        secondaryDir: [0, 1],
      },
    ],
    houseNumbers: [],
  };
}

describe('ground-l2-props', () => {
  it('recognizes only gd_* prop module ids', () => {
    for (const id of GD_PROP_MODULES) expect(isGuangdongPropModule(id)).toBe(true);
    expect(isGuangdongPropModule('shopfront_a')).toBe(false);
    expect(isGuangdongPropModule('tree')).toBe(false);
  });

  it('plans all four Guangdong props deterministically with spacing and caps respected', () => {
    const data = makeGroundL2('chaozhou');
    const a = planGuangdongProps(data);
    const b = planGuangdongProps(data);
    expect(a).toEqual(b);

    const counts = new Map<string, number>();
    for (const item of a) {
      expect(item.y).toBe(0);
      expect(Number.isFinite(item.yaw)).toBe(true);
      counts.set(item.moduleId, (counts.get(item.moduleId) ?? 0) + 1);
    }

    expect(counts.get('gd_teahouse_front')).toBeGreaterThan(0);
    expect(counts.get('gd_night_stall')).toBeGreaterThan(0);
    expect(counts.get('gd_qilou_front')).toBeGreaterThan(0);
    expect(counts.get('gd_banyan_tree')).toBeGreaterThan(0);

    for (const id of GD_PROP_MODULES) {
      expect(counts.get(id) ?? 0).toBeLessThanOrEqual(GD_PROP_SPECS[id].maxCount);
    }
  });

  it('caps qilou spacing more conservatively on modern CBD scenes', () => {
    const historic = planGuangdongProps(makeGroundL2('chaozhou')).filter(p => p.moduleId === 'gd_qilou_front');
    const cbd = planGuangdongProps(makeGroundL2('futian')).filter(p => p.moduleId === 'gd_qilou_front');
    expect(historic.length).toBeGreaterThanOrEqual(cbd.length);
  });

  it('splits single-tier props into near/far shadow buckets, adds contact-ao, and harmonizes PBR once', () => {
    const data = makeGroundL2('guangzhou');
    const placements = planGuangdongProps(data);
    const tex = new THREE.Texture();
    const assets: KitAssetMap = new Map();
    const sharedMat = new THREE.MeshStandardMaterial({
      map: tex,
      color: new THREE.Color(1, 1, 1),
      roughness: 0.3,
      metalness: 0.05,
      envMapIntensity: 1.0,
    });
    const metalMat = new THREE.MeshStandardMaterial({
      map: tex,
      color: new THREE.Color(1, 0.5, 0.25),
      roughness: 0.25,
      metalness: 0.85,
      envMapIntensity: 1.2,
    });

    for (const id of GD_PROP_MODULES) {
      const geo = new THREE.BoxGeometry(1, 1, 1);
      const mat = id === 'gd_night_stall' ? metalMat : sharedMat;
      assets.set(`${id}#v1`, {
        geometry: geo,
        material: mat,
        materials: [mat],
        reflection: false,
      });
    }

    const { meshes, textures } = buildGuangdongPropsMeshes(placements, assets);
    expect(meshes.map(m => m.name)).toEqual([
      'city-l2-gd-gd_qilou_front#near',
      'city-l2-gd-gd_qilou_front#far',
      'city-l2-gd-gd_teahouse_front#near',
      'city-l2-gd-gd_teahouse_front#far',
      'city-l2-gd-gd_night_stall#near',
      'city-l2-gd-gd_night_stall#far',
      'city-l2-gd-gd_banyan_tree#near',
      'city-l2-gd-gd_banyan_tree#far',
      'city-l2-gd-contact-ao',
    ]);
    expect(textures).toEqual([tex]);

    // Shared material harmonized only once (0.92, not 0.92^3)
    expect(sharedMat.userData.__gdHarmonized).toBe(true);
    expect(sharedMat.envMapIntensity).toBeCloseTo(0.55, 5);
    expect(sharedMat.roughness).toBeCloseTo(0.72, 5);
    expect(sharedMat.color.r).toBeCloseTo(0.92, 5);

    // Metallic material preserves low roughness while harmonizing envMapIntensity & color once
    expect(metalMat.userData.__gdHarmonized).toBe(true);
    expect(metalMat.envMapIntensity).toBeCloseTo(0.55, 5);
    expect(metalMat.roughness).toBeCloseTo(0.25, 5);
    expect(metalMat.color.r).toBeCloseTo(0.92, 5);
    expect(metalMat.color.g).toBeCloseTo(0.46, 5);

    for (const mesh of meshes) {
      if (mesh.name === 'city-l2-gd-contact-ao') {
        expect(mesh.castShadow).toBe(false);
        expect(mesh.receiveShadow).toBe(false);
        expect(mesh.frustumCulled).toBe(false);
        expect(mesh.count).toBe(placements.length);
        const aoMat = mesh.material as THREE.MeshBasicMaterial;
        expect(aoMat.transparent).toBe(true);
        expect(aoMat.depthWrite).toBe(false);
        expect(aoMat.polygonOffset).toBe(true);
        expect(aoMat.polygonOffsetFactor).toBe(-1);
        expect(aoMat.opacity).toBeCloseTo(0.36, 5);
        expect(aoMat.map).toBeNull();
        continue;
      }
      const meta = mesh.userData.groundL2GdProps;
      expect(meta.count).toBe(mesh.count);
      if (mesh.name.endsWith('#near')) {
        expect(mesh.castShadow).toBe(true);
        expect(mesh.receiveShadow).toBe(true);
        expect(meta.bucket).toBe('near');
      } else {
        expect(mesh.castShadow).toBe(false);
        expect(mesh.receiveShadow).toBe(true);
        expect(meta.bucket).toBe('far');
        expect(meta.totalTriangles).toBeGreaterThan(0);
      }
    }
  });

  it('selects 3-tier LOD variants by distance and culls beyond cullDistance', () => {
    const tiers = ['v1', 'v2', 'v3'] as const;
    expect(gdPropLodVariant(12, tiers)).toBe('v1');
    expect(gdPropLodVariant(GD_PROP_LOD.nearDistance, tiers)).toBe('v1');
    expect(gdPropLodVariant(90, tiers)).toBe('v2');
    expect(gdPropLodVariant(GD_PROP_LOD.midDistance, tiers)).toBe('v2');
    expect(gdPropLodVariant(220, tiers)).toBe('v3');
    expect(gdPropLodVariant(GD_PROP_LOD.cullDistance, tiers)).toBe('v3');
    expect(gdPropLodVariant(GD_PROP_LOD.cullDistance + 1, tiers)).toBeNull();
    expect(gdPropLodVariant(300, ['v1'])).toBe('v1');
    expect(gdPropLodVariant(GD_PROP_LOD.cullDistance + 10, ['v1'])).toBeNull();
  });

  it('switches banyan LOD buckets dynamically, throttles <6m moves, and culls far props', () => {
    const placements = [
      {
        moduleId: 'gd_banyan_tree' as const,
        x: 0,
        y: 0,
        z: 0,
        yaw: 0,
        scale: [6.4, 6.4, 6.4] as [number, number, number],
        sourceId: 'tree-near',
      },
      {
        moduleId: 'gd_banyan_tree' as const,
        x: 90,
        y: 0,
        z: 0,
        yaw: 0,
        scale: [6.4, 6.4, 6.4] as [number, number, number],
        sourceId: 'tree-mid',
      },
      {
        moduleId: 'gd_banyan_tree' as const,
        x: 240,
        y: 0,
        z: 0,
        yaw: 0,
        scale: [6.4, 6.4, 6.4] as [number, number, number],
        sourceId: 'tree-far',
      },
      {
        moduleId: 'gd_banyan_tree' as const,
        x: 750,
        y: 0,
        z: 0,
        yaw: 0,
        scale: [6.4, 6.4, 6.4] as [number, number, number],
        sourceId: 'tree-culled',
      },
    ];

    const tex = new THREE.Texture();
    const assets: KitAssetMap = new Map();
    const makeGeo = (seg: number) => new THREE.SphereGeometry(1, seg, seg);
    const mat = new THREE.MeshStandardMaterial({ map: tex });
    assets.set('gd_banyan_tree#v1', { geometry: makeGeo(16), material: mat, materials: [mat], reflection: false });
    assets.set('gd_banyan_tree#v2', { geometry: makeGeo(8), material: mat, materials: [mat], reflection: false });
    assets.set('gd_banyan_tree#v3', { geometry: makeGeo(4), material: mat, materials: [mat], reflection: false });

    const controller = createGuangdongPropsController(placements, assets);
    expect(controller.meshes.map(m => m.name)).toEqual([
      'city-l2-gd-gd_banyan_tree#v1',
      'city-l2-gd-gd_banyan_tree#v2',
      'city-l2-gd-gd_banyan_tree#v3',
      'city-l2-gd-contact-ao',
    ]);

    const v1Mesh = controller.meshes.find(m => m.name === 'city-l2-gd-gd_banyan_tree#v1')!;
    const v2Mesh = controller.meshes.find(m => m.name === 'city-l2-gd-gd_banyan_tree#v2')!;
    const v3Mesh = controller.meshes.find(m => m.name === 'city-l2-gd-gd_banyan_tree#v3')!;
    const aoMesh = controller.meshes.find(m => m.name === 'city-l2-gd-contact-ao')!;
    expect(v1Mesh.castShadow).toBe(true);
    expect(v2Mesh.castShadow).toBe(false);
    expect(v3Mesh.castShadow).toBe(false);

    expect(controller.update(0, 0, true)).toBe(true);
    let state = controller.debugState();
    expect(state.activeByMesh['city-l2-gd-gd_banyan_tree#v1']?.count).toBe(1);
    expect(state.activeByMesh['city-l2-gd-gd_banyan_tree#v1']?.bucket).toBe('lod');
    expect(state.activeByMesh['city-l2-gd-gd_banyan_tree#v2']?.count).toBe(1);
    expect(state.activeByMesh['city-l2-gd-gd_banyan_tree#v3']?.count).toBe(1);
    expect(state.activeByMesh['city-l2-gd-gd_banyan_tree#v1']?.culled).toBe(1);
    expect(aoMesh.count).toBe(3);
    expect(aoMesh.visible).toBe(true);

    // Move less than moveThreshold -> throttled no-op
    expect(controller.update(2, 2)).toBe(false);

    // Walk close to tree-mid (at x=90) -> now tree-mid becomes v1, tree-near becomes v2, tree-culled stays culled
    expect(controller.update(90, 0)).toBe(true);
    state = controller.debugState();
    expect(state.activeByMesh['city-l2-gd-gd_banyan_tree#v1']?.count).toBe(1);
    expect(state.activeByMesh['city-l2-gd-gd_banyan_tree#v2']?.count).toBe(1);
    expect(state.activeByMesh['city-l2-gd-gd_banyan_tree#v3']?.count).toBe(1);
    expect(aoMesh.count).toBe(3);

    // Move far out beyond cullDistance from all trees -> 0 rendered triangles and 0 contact-ao quads
    expect(controller.update(2000, 2000)).toBe(true);
    state = controller.debugState();
    for (const key of Object.keys(state.activeByMesh)) {
      expect(state.activeByMesh[key]?.count).toBe(0);
      expect(state.activeByMesh[key]?.totalTriangles).toBe(0);
    }
    expect(aoMesh.count).toBe(0);
    for (const mesh of controller.meshes) {
      expect(mesh.visible).toBe(false);
    }
  });

  it('dynamically splits single-tier props into near (<=55m) and far (55-600m) buckets and updates contact-ao matrices', () => {
    const placements = [
      {
        moduleId: 'gd_qilou_front' as const,
        x: 20,
        y: 0,
        z: 0,
        yaw: Math.PI / 4,
        scale: [2.9, 6.2, 4.6] as [number, number, number],
        sourceId: 'qilou-near',
      },
      {
        moduleId: 'gd_qilou_front' as const,
        x: 120,
        y: 0,
        z: 0,
        yaw: 0,
        scale: [2.9, 6.2, 4.6] as [number, number, number],
        sourceId: 'qilou-far',
      },
      {
        moduleId: 'gd_qilou_front' as const,
        x: 800,
        y: 0,
        z: 0,
        yaw: 0,
        scale: [2.9, 6.2, 4.6] as [number, number, number],
        sourceId: 'qilou-culled',
      },
    ];
    const assets: KitAssetMap = new Map();
    const mat = new THREE.MeshStandardMaterial();
    assets.set('gd_qilou_front#v1', {
      geometry: new THREE.BoxGeometry(1, 1, 1),
      material: mat,
      materials: [mat],
      reflection: false,
    });

    const controller = createGuangdongPropsController(placements, assets);
    expect(controller.update(0, 0, true)).toBe(true);

    const state = controller.debugState();
    expect(state.activeByMesh['city-l2-gd-gd_qilou_front#near']?.count).toBe(1);
    expect(state.activeByMesh['city-l2-gd-gd_qilou_front#near']?.bucket).toBe('near');
    expect(state.activeByMesh['city-l2-gd-gd_qilou_front#far']?.count).toBe(1);
    expect(state.activeByMesh['city-l2-gd-gd_qilou_front#far']?.bucket).toBe('far');
    expect(state.activeByMesh['city-l2-gd-gd_qilou_front#near']?.culled).toBe(1);

    const aoMesh = controller.meshes.find(m => m.name === 'city-l2-gd-contact-ao')!;
    expect(aoMesh.count).toBe(2);
    const m0 = new THREE.Matrix4();
    aoMesh.getMatrixAt(0, m0);
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scl = new THREE.Vector3();
    m0.decompose(pos, quat, scl);
    expect(pos.x).toBeCloseTo(20, 5);
    expect(pos.y).toBeCloseTo(0.04, 5);
    expect(pos.z).toBeCloseTo(0, 5);
    expect(scl.x).toBeCloseTo(2.9, 5);
    expect(scl.z).toBeCloseTo(4.6, 5);

    // Move near qilou-far (x=120) -> qilou-near becomes far, qilou-far becomes near
    expect(controller.update(120, 0)).toBe(true);
    const state2 = controller.debugState();
    expect(state2.activeByMesh['city-l2-gd-gd_qilou_front#near']?.count).toBe(1);
    expect(state2.activeByMesh['city-l2-gd-gd_qilou_front#far']?.count).toBe(1);
  });
});
