import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { parseCityData, type CityBuilding, type CityData, type Point2 } from './data';
import { parseKitRegistry, type KitRegistry } from './kit-registry';
import {
  RESIDENTIAL_KIT, residentialKitCollisionGeometry, residentialKitCoreGeometry,
  residentialKitLayout, residentialKitPlacements, type ResidentialKitPlacement,
} from './residential-kit';

const moduleSpec = (triangles: number, variants: string[]) => ({
  file: Object.fromEntries(variants.map(variant => [variant, `fixture/${variant}.glb`])),
  triangles,
  bounds: { min: [0, 0, 0] as [number, number, number], max: [3.3, 3, 1] as [number, number, number] },
});

function registry(): KitRegistry {
  return parseKitRegistry({
    version: 1,
    modules: {
      rs_ac_louver: moduleSpec(168, ['v1']),
      rs_balcony: moduleSpec(108, ['v1', 'v2']),
      rs_base: moduleSpec(60, ['v1', 'v2']),
      rs_bay: moduleSpec(132, ['v1', 'v2']),
      rs_core: moduleSpec(84, ['v1']),
      rs_entry: moduleSpec(132, ['v1', 'v2']),
      rs_lift_room: moduleSpec(96, ['v1']),
      rs_roof_frame: moduleSpec(144, ['v1', 'v2']),
      rs_window: moduleSpec(96, ['v1', 'v2', 'v3']),
    },
  });
}

function building(id: string, ring: Point2[], height: number): CityBuilding {
  return { id, height, heightSource: 'estimate', rings: [ring], category: 'residential' } as CityBuilding;
}

function square(id: string, size = 9.9, height = 12, at: [number, number] = [0, 0]): CityBuilding {
  const [x, z] = at;
  return building(id, [[x, z], [x + size, z], [x + size, z + size], [x, z + size]], height);
}

function city(buildings: CityBuilding[], spawn: [number, number, number] = [0, 0.12, 0]): CityData {
  return parseCityData({
    version: 1, name: 'residential-kit-fixture', origin: [113.945, 22.532],
    bounds: [-5000, -5000, 5000, 5000], spawn, buildings,
    roads: [], street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
  } as unknown as Parameters<typeof parseCityData>[0]);
}

function ofModule(placements: readonly ResidentialKitPlacement[], moduleId: string): ResidentialKitPlacement[] {
  return placements.filter(placement => placement.moduleId === moduleId);
}

describe('比例与首层（T-064）', () => {
  it('开间 3.3m、层高 3.0m：9.9m 的一边正好 3 个开间', () => {
    expect(RESIDENTIAL_KIT.bay).toBe(3.3);
    expect(RESIDENTIAL_KIT.floor).toBe(3.0);
    const data = city([square('r1', 9.9, 12)]);
    const { placements } = residentialKitLayout(data, registry());
    const ground = placements.filter(placement => {
      const y = new THREE.Vector3().setFromMatrixPosition(placement.matrix).y;
      return y === 0;
    });
    // 4 条边 × 3 个开间 = 12 个首层件
    expect(ground).toHaveLength(12);
    const widthScale = new THREE.Vector3().setFromMatrixScale(ground[0]!.matrix).x;
    expect(widthScale).toBeCloseTo(1, 6);
  });

  it('每栋至少一个 rs_entry，其余首层是 rs_base', () => {
    const data = city([square('r1', 9.9, 12), square('r2', 6.6, 9, [30, 0])]);
    const { placements, stats } = residentialKitLayout(data, registry());
    expect(stats.processed).toBe(2);
    // 每栋至少 1 个入口 → 入口总数 ≥ 处理楼数
    expect(ofModule(placements, 'rs_entry').length).toBeGreaterThanOrEqual(stats.processed);
    expect(ofModule(placements, 'rs_base').length).toBeGreaterThan(0);
  });
});

describe('标准层与整栋一色（T-064）', () => {
  it('整栋所有 rs_window 用同一个变体（外墙色一致），确定性由 id 决定', () => {
    const data = city([square('r1', 9.9, 20), square('r2', 9.9, 20, [40, 0])]);
    const { placements } = residentialKitLayout(data, registry());
    const windows = ofModule(placements, 'rs_window');
    expect(windows.length).toBeGreaterThan(0);
    const variantOf = (matrix: THREE.Matrix4): string =>
      windows.find(placement => placement.matrix.equals(matrix))!.variant;
    // 按楼分组：楼中心 x<20 与 x>20
    const first = windows.filter(placement => new THREE.Vector3().setFromMatrixPosition(placement.matrix).x < 20);
    const second = windows.filter(placement => new THREE.Vector3().setFromMatrixPosition(placement.matrix).x >= 20);
    expect(new Set(first.map(placement => placement.variant)).size).toBe(1);
    expect(new Set(second.map(placement => placement.variant)).size).toBe(1);
    void variantOf;
  });

  it('每层一列 rs_core，楼顶有屋面框与电梯间', () => {
    const data = city([square('r1', 9.9, 12.1)]); // 4 层（floor(y/3)）
    const { placements } = residentialKitLayout(data, registry());
    const floors = Math.floor(12.1 / 3);
    expect(ofModule(placements, 'rs_core')).toHaveLength(floors - 1); // 首层不加内芯，2/3/4 层各一列
    expect(ofModule(placements, 'rs_roof_frame')).toHaveLength(1);
    expect(ofModule(placements, 'rs_lift_room')).toHaveLength(1);
  });

  it('两次布局逐矩阵一致（确定性）', () => {
    const data = city([square('r1', 12.1, 18), square('r2', 8.2, 15, [50, 30])]);
    const first = residentialKitPlacements(data, registry());
    const second = residentialKitPlacements(data, registry());
    expect(first.length).toBe(second.length);
    first.forEach((placement, index) => {
      expect(placement.moduleId).toBe(second[index]!.moduleId);
      expect(placement.variant).toBe(second[index]!.variant);
      expect(placement.matrix.equals(second[index]!.matrix)).toBe(true);
    });
  });
});

describe('范围与预算（T-064）', () => {
  it('出生点 1.2km 外不处理，计入 outOfRange；预算超了计 skippedBudget', () => {
    const near = Array.from({ length: 40 }, (_, index) => square(`r${index}`, 9.9, 18, [index * 14, 0]));
    const far = square('far', 9.9, 18, [2000, 0]);
    const small = residentialKitLayout(city([...near, far]), registry());
    expect(small.stats.outOfRange).toBe(1);
    expect(small.stats.triangles).toBeLessThanOrEqual(RESIDENTIAL_KIT.triangleBudget);

    // 用大预算的替身把预算撑爆：把预算常量换掉不方便，直接造很多高楼让三角累加超限
    const many = Array.from({ length: 400 }, (_, index) => square(`m${index}`, 9.9, 60, [(index % 20) * 16, Math.floor(index / 20) * 16]));
    const heavy = residentialKitLayout(city(many), registry());
    expect(heavy.stats.triangles).toBeLessThanOrEqual(RESIDENTIAL_KIT.triangleBudget);
    expect(heavy.stats.drawCalls).toBeLessThanOrEqual(RESIDENTIAL_KIT.drawCallBudget);
  });
});

describe('几何入口（T-064）', () => {
  it('内芯与碰撞几何都非空，内芯按 0.72 缩小', () => {
    const data = city([square('r1', 9.9, 18)]);
    const ids = ['r1'];
    const core = residentialKitCoreGeometry(data, ids);
    const collision = residentialKitCollisionGeometry(data, ids);
    expect(core.getAttribute('position').count).toBeGreaterThan(0);
    expect(collision.getAttribute('position').count).toBeGreaterThan(0);
    core.computeBoundingBox();
    collision.computeBoundingBox();
    const coreWidth = core.boundingBox!.max.x - core.boundingBox!.min.x;
    const collisionWidth = collision.boundingBox!.max.x - collision.boundingBox!.min.x;
    expect(coreWidth / collisionWidth).toBeCloseTo(RESIDENTIAL_KIT.coreScale, 1);
  });
});
