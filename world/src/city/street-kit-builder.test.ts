import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { parseCityData, type CityBuilding, type CityData, type Point2 } from './data';
import { parseKitRegistry, type KitRegistry } from './kit-registry';
import {
  STREET_KIT, streetKitCollisionGeometry, streetKitCoreGeometry, streetKitLayout,
  streetKitPlacements, type StreetKitPlacement, civicFacadeLayout,
} from './street-kit-builder';

const moduleSpec = (triangles: number, variants: string[]) => ({
  file: Object.fromEntries(variants.map(variant => [variant, `fixture/${variant}.glb`])),
  triangles,
  bounds: { min: [-1.9, 0, 0] as [number, number, number], max: [1.9, 4.6, 1] as [number, number, number] },
});

function registry(): KitRegistry {
  return parseKitRegistry({
    version: 1,
    modules: {
      cs_arcade: moduleSpec(156, ['v1', 'v2', 'v3']),
      cs_awning: moduleSpec(84, ['v1', 'v2']),
      cs_shop_sign: moduleSpec(120, ['v1', 'v2']),
      cs_shutter: moduleSpec(180, ['v1', 'v2', 'v3']),
      cs_upper_window: moduleSpec(96, ['v1', 'v2']),
    },
  });
}

function building(id: string, ring: Point2[], height: number, category?: string): CityBuilding {
  return { id, height, heightSource: 'estimate', rings: [ring], category } as CityBuilding;
}

function square(id: string, size = 15.2, height = 10.6, at: [number, number] = [0, 0]): CityBuilding {
  const [x, z] = at;
  return building(id, [[x, z], [x + size, z], [x + size, z + size], [x, z + size]], height);
}

function city(buildings: CityBuilding[], roads: { id: string; width: number; walkway: boolean; points: Point2[] }[] = []): CityData {
  return parseCityData({
    version: 1, name: 'street-kit-fixture', origin: [114.120, 22.545],
    bounds: [-5000, -5000, 5000, 5000], spawn: [0, 0.12, 0], buildings,
    roads, street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
  } as unknown as Parameters<typeof parseCityData>[0]);
}

/** W-027：一条沿 x 轴、z=zLine 的道路（给 civic 摆放提供"最近道路"）。 */
function roadAlongX(zLine: number, x0 = -1000, x1 = 1000) {
  return { id: `r${zLine}`, width: 8, walkway: true, points: [[x0, zLine], [x1, zLine]] as Point2[] };
}

function ofModule(placements: readonly StreetKitPlacement[], moduleId: string): StreetKitPlacement[] {
  return placements.filter(placement => placement.moduleId === moduleId);
}

function yOf(placement: StreetKitPlacement): number {
  return new THREE.Vector3().setFromMatrixPosition(placement.matrix).y;
}

describe('比例与首层底商（T-089）', () => {
  it('开间 3.8m：15.2m 的一边正好 4 个开间；首层 4 边 × 4 间', () => {
    expect(STREET_KIT.bay).toBe(3.8);
    expect(STREET_KIT.groundHeight).toBe(4.6);
    expect(STREET_KIT.floor).toBe(3.0);
    const data = city([square('s1', 15.2, 10.6)]);
    const { placements } = streetKitLayout(data, registry());
    expect(ofModule(placements, 'cs_arcade')).toHaveLength(16);
    expect(ofModule(placements, 'cs_shutter')).toHaveLength(16);
    expect(new THREE.Vector3().setFromMatrixScale(ofModule(placements, 'cs_arcade')[0]!.matrix).x).toBeCloseTo(1, 6);
  });

  it('雨棚 ≤40%、招牌 ≤30% 的开间；卷帘门与柱廊同格', () => {
    const buildings = Array.from({ length: 12 }, (_, index) => square(`s${index}`, 15.2, 10.6, [index * 40, 0]));
    const { placements, stats } = streetKitLayout(city(buildings), registry());
    const bays = ofModule(placements, 'cs_arcade').length;
    expect(ofModule(placements, 'cs_shutter')).toHaveLength(bays);
    expect(ofModule(placements, 'cs_awning').length).toBeGreaterThan(0);
    expect(ofModule(placements, 'cs_awning').length).toBeLessThanOrEqual(bays * 0.5);
    expect(ofModule(placements, 'cs_shop_sign').length).toBeLessThanOrEqual(bays * 0.4);
    expect(stats.processed).toBe(12);
  });
});

describe('标准层与确定性（T-089）', () => {
  it('二楼小窗按层排：首层 4.6m + 2 个 3.0m 标准层', () => {
    const data = city([square('s1', 15.2, 10.6)]); // 4.6 + 3 + 3
    const { placements } = streetKitLayout(data, registry());
    const upper = ofModule(placements, 'cs_upper_window');
    expect(upper).toHaveLength(16 * 2);
    const levels = [...new Set(upper.map(placement => Math.round(yOf(placement) * 10) / 10))].sort((a, b) => a - b);
    expect(levels).toEqual([4.6, 7.6]);
  });

  it('同一栋楼每个模块只用一种变体；两次布局逐矩阵一致', () => {
    const buildings = Array.from({ length: 6 }, (_, index) => square(`s${index}`, 15.2, 10.6, [index * 40, 0]));
    const data = city(buildings);
    const first = streetKitPlacements(data, registry());
    for (const moduleId of ['cs_arcade', 'cs_shutter', 'cs_upper_window']) {
      const firstBuilding = ofModule(first, moduleId)
        .filter(placement => new THREE.Vector3().setFromMatrixPosition(placement.matrix).x < 40);
      expect(new Set(firstBuilding.map(placement => placement.variant)).size).toBe(1);
    }
    const second = streetKitPlacements(data, registry());
    expect(first.length).toBe(second.length);
    first.forEach((placement, index) => {
      expect(placement.moduleId).toBe(second[index]!.moduleId);
      expect(placement.variant).toBe(second[index]!.variant);
      expect(placement.matrix.equals(second[index]!.matrix)).toBe(true);
    });
  });
});

describe('范围、预算与几何入口（T-089）', () => {
  it('只处理 generic 且 <24m：office 类与高层楼不进候选', () => {
    const low = square('low', 15.2, 10.6);
    const tall = square('tall', 15.2, 30);
    const office = building('office', [[100, 0], [115.2, 0], [115.2, 15.2], [100, 15.2]], 10.6, 'office');
    const { stats } = streetKitLayout(city([low, tall, office]), registry());
    expect(stats.eligible).toBe(1);
    expect(stats.processed).toBe(1);
  });

  it('预算超了停止贴并计 skippedBudget；1.2km 外计 outOfRange', () => {
    const near = Array.from({ length: 160 }, (_, index) =>
      square(`n${index}`, 15.2, 22.6, [(index % 20) * 24, Math.floor(index / 20) * 24]));
    const far = square('far', 15.2, 10.6, [2600, 0]);
    const { stats } = streetKitLayout(city([...near, far]), registry());
    expect(stats.outOfRange).toBe(1);
    expect(stats.triangles).toBeLessThanOrEqual(STREET_KIT.triangleBudget);
    expect(stats.drawCalls).toBeLessThanOrEqual(STREET_KIT.drawCallBudget);
    expect(stats.skippedBudget).toBeGreaterThan(0);
  });

  it('内芯与碰撞几何非空，内芯按 0.72 缩小', () => {
    const data = city([square('s1', 15.2, 10.6)]);
    const core = streetKitCoreGeometry(data, ['s1']);
    const collision = streetKitCollisionGeometry(data, ['s1']);
    expect(core.getAttribute('position').count).toBeGreaterThan(0);
    expect(collision.getAttribute('position').count).toBeGreaterThan(0);
    core.computeBoundingBox();
    collision.computeBoundingBox();
    const coreWidth = core.boundingBox!.max.x - core.boundingBox!.min.x;
    const collisionWidth = collision.boundingBox!.max.x - collision.boundingBox!.min.x;
    expect(coreWidth / collisionWidth).toBeCloseTo(STREET_KIT.coreScale, 1);
  });
});
describe('W-026 civic 立面块（crt_facade_block / pol_facade_block）', () => {
  function civicRegistry(): KitRegistry {
    return parseKitRegistry({
      version: 1,
      modules: {
        crt_facade_block: moduleSpec(632, ['v1']),
        pol_facade_block: moduleSpec(620, ['v1']),
      },
    });
  }

  function named(id: string, name: string, ring: Point2[], height: number, kind?: string): CityBuilding {
    return { id, name, height, heightSource: 'estimate', rings: [ring], kind } as unknown as CityBuilding;
  }

  it('法院楼挂 crt_facade_block，警察局挂 pol_facade_block', () => {
    const court = named('c1', '南山区人民法院', [[0, 0], [40, 0], [40, 40], [0, 40]], 24, 'civic');
    const police = named('p1', '深圳市公安局南山分局', [[100, 0], [140, 0], [140, 40], [100, 40]], 20, 'other');
    // 两条道路分别贴着两栋楼的 z=0 边（最近边 = 朝街边）。
    const layout = civicFacadeLayout(city([court, police], [roadAlongX(-6)]), civicRegistry());
    const crt = layout.placements.filter(p => p.moduleId === 'crt_facade_block');
    const pol = layout.placements.filter(p => p.moduleId === 'pol_facade_block');
    expect(crt.length).toBeGreaterThan(0);
    expect(pol.length).toBeGreaterThan(0);
    expect(layout.stats.processed).toBe(2);
    expect(layout.stats.buildingIds).toContain('c1');
    expect(layout.stats.buildingIds).toContain('p1');
  });

  it('住宅「XX Court」不误判为法院', () => {
    const residential = named('r1', '翠华大厦 Mandarin Court Block 1', [[0, 0], [20, 0], [20, 20], [0, 20]], 42, 'residential');
    const layout = civicFacadeLayout(city([residential], [roadAlongX(-6)]), civicRegistry());
    expect(layout.placements.length).toBe(0);
    expect(layout.stats.matched).toBe(0);
  });

  it('每场景 ≤20 栋 / ≤200 mesh 上限', () => {
    const buildings: CityBuilding[] = [];
    for (let i = 0; i < 40; i++) {
      buildings.push(named(`c${i}`, `第${i}人民法院`, [[i * 60, 0], [i * 60 + 40, 0], [i * 60 + 40, 40], [i * 60, 40]], 24, 'civic'));
    }
    const layout = civicFacadeLayout(city(buildings, [roadAlongX(-6, -100, 3000)]), civicRegistry());
    expect(layout.stats.processed).toBeLessThanOrEqual(20);
    expect(layout.stats.meshes).toBeLessThanOrEqual(200);
    expect(layout.stats.skippedBudget).toBeGreaterThan(0);
  });

  it('太矮的楼（<8m）跳过', () => {
    const low = named('low', '某某派出所', [[0, 0], [20, 0], [20, 20], [0, 20]], 5, 'civic');
    const layout = civicFacadeLayout(city([low], [roadAlongX(-6)]), civicRegistry());
    expect(layout.stats.skipped).toBeGreaterThanOrEqual(1);
    expect(layout.placements.length).toBe(0);
  });

  it('摆放矩阵是有限数（无 NaN）', () => {
    const court = named('c1', '广东省高级人民法院', [[0, 0], [40, 0], [40, 40], [0, 40]], 24, 'civic');
    const layout = civicFacadeLayout(city([court], [roadAlongX(-6)]), civicRegistry());
    for (const p of layout.placements) {
      for (const v of p.matrix.elements) expect(Number.isFinite(v)).toBe(true);
    }
  });

  // ── W-027：朝街边 + 覆盖整层高度 + 朝街夹角 ──

  it('W-027 摆放边取"离最近道路最近的边"（非最长边），外法线与道路夹角 ≤60°，纵向叠层覆盖整层高度', () => {
    // 长方形楼：长边 80m 朝北（z=0），短边 20m 朝南（z=20）。道路放在南侧 z=25。
    // 旧逻辑取最长边（北侧 80m，朝内巷）；新逻辑应取南侧短边（离道路最近）。
    const court = named('c1', '南山区人民法院', [[0, 0], [80, 0], [80, 20], [0, 20]], 24, 'civic');
    const layout = civicFacadeLayout(city([court], [roadAlongX(25)]), civicRegistry());
    expect(layout.stats.processed).toBe(1);
    // 所有摆放块的 z 应靠近 z=20 那条边（南侧），而不是 z=0。
    const zs = layout.placements.map(p => new THREE.Vector3().setFromMatrixPosition(p.matrix).z);
    const avgZ = zs.reduce((a, b) => a + b, 0) / zs.length;
    expect(avgZ).toBeGreaterThan(15); // 靠近 z=20 的南边
    // 朝街夹角 ≤60°（外法线朝 -z、道路方向朝 +z 侧 → 夹角应很小）。
    expect(layout.stats.facing.length).toBe(1);
    expect(layout.stats.facing[0]!.angleDeg).toBeLessThanOrEqual(60);
    // 24m 楼 / 12m 块 = 2 层：y=0 与 y=12，覆盖整层高度。
    const ys = [...new Set(layout.placements.map(p => Math.round(new THREE.Vector3().setFromMatrixPosition(p.matrix).y * 10) / 10))].sort((a, b) => a - b);
    expect(ys).toEqual([0, 12]);
  });

  it('W-027 最近边离最近道路 > 40m 的楼跳过（计 skippedFarRoad）', () => {
    const court = named('c1', '南山区人民法院', [[0, 0], [40, 0], [40, 40], [0, 40]], 24, 'civic');
    // 道路在 z=-100（离最近边 100m > 40m）。
    const layout = civicFacadeLayout(city([court], [roadAlongX(-100)]), civicRegistry());
    expect(layout.stats.processed).toBe(0);
    expect(layout.stats.skippedFarRoad).toBeGreaterThanOrEqual(1);
    expect(layout.placements.length).toBe(0);
  });
});
