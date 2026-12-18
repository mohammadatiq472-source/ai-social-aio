import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { parseCityData, type CityBuilding, type CityData, type Point2 } from './data';
import { parseKitRegistry, type KitRegistry } from './kit-registry';
import {
  OFFICE_KIT, officeKitCollisionGeometry, officeKitCoreGeometry, officeKitLayout,
  officeKitPlacements, type OfficeKitPlacement,
} from './office-kit';

const moduleSpec = (triangles: number, variants: string[]) => ({
  file: Object.fromEntries(variants.map(variant => [variant, `fixture/${variant}.glb`])),
  triangles,
  bounds: { min: [-1.8, 0, 0] as [number, number, number], max: [1.8, 3.8, 1] as [number, number, number] },
});

function registry(): KitRegistry {
  return parseKitRegistry({
    version: 1,
    modules: {
      of_bank: moduleSpec(132, ['v1']),
      of_billboard: moduleSpec(120, ['v1', 'v2']),
      of_glass_mid: moduleSpec(132, ['v1', 'v2']),
      of_parapet: moduleSpec(36, ['v1']),
      of_punch: moduleSpec(96, ['v1', 'v2']),
      of_ribbon: moduleSpec(108, ['v1', 'v2', 'v3']),
      of_shop: moduleSpec(120, ['v1', 'v2', 'v3']),
    },
  });
}

function building(id: string, ring: Point2[], height: number): CityBuilding {
  return { id, height, heightSource: 'estimate', rings: [ring], category: 'office' } as CityBuilding;
}

function square(id: string, size = 14.4, height = 11.4, at: [number, number] = [0, 0]): CityBuilding {
  const [x, z] = at;
  return building(id, [[x, z], [x + size, z], [x + size, z + size], [x, z + size]], height);
}

function city(buildings: CityBuilding[]): CityData {
  return parseCityData({
    version: 1, name: 'office-kit-fixture', origin: [113.945, 22.532],
    bounds: [-5000, -5000, 5000, 5000], spawn: [0, 0.12, 0], buildings,
    roads: [], street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
  } as unknown as Parameters<typeof parseCityData>[0]);
}

function ofModule(placements: readonly OfficeKitPlacement[], moduleId: string): OfficeKitPlacement[] {
  return placements.filter(placement => placement.moduleId === moduleId);
}

function yOf(placement: OfficeKitPlacement): number {
  return new THREE.Vector3().setFromMatrixPosition(placement.matrix).y;
}

describe('比例与首层（T-065）', () => {
  it('开间 3.6m、层高 3.8m：14.4m 的一边正好 4 个开间', () => {
    expect(OFFICE_KIT.bay).toBe(3.6);
    expect(OFFICE_KIT.floor).toBe(3.8);
    const data = city([square('o1', 14.4, 11.4)]);
    const { placements } = officeKitLayout(data, registry());
    const ground = placements.filter(placement =>
      yOf(placement) === 0 && placement.moduleId !== 'of_bank');
    // 4 边 × 4 开间 = 16 个首层件，其中 1 个（序号 0 的楼）被 of_bank 替换 → 15
    expect(ground).toHaveLength(15);
    expect(new THREE.Vector3().setFromMatrixScale(ground[0]!.matrix).x).toBeCloseTo(1, 6);
  });

  it('首层是 of_shop 为主（70%），其余 of_punch；每 10 栋 1 个 of_bank', () => {
    const buildings = Array.from({ length: 12 }, (_, index) => square(`o${index}`, 14.4, 11.4, [index * 40, 0]));
    const { placements, stats } = officeKitLayout(city(buildings), registry());
    expect(stats.processed).toBe(12);
    const shops = ofModule(placements, 'of_shop');
    const banks = ofModule(placements, 'of_bank');
    expect(shops.length).toBeGreaterThan(ofModule(placements, 'of_punch').length);
    // 序号 1 与 11（排序后 0 起）各 1 栋 → 2 个银行
    expect(banks).toHaveLength(2);
    expect(banks.every(placement => yOf(placement) === 0)).toBe(true);
  });
});

describe('标准层与整栋幕墙（T-065）', () => {
  it('整栋只用一种幕墙模块，且变体一致', () => {
    const buildings = Array.from({ length: 6 }, (_, index) => square(`o${index}`, 14.4, 11.4, [index * 40, 0]));
    const { placements } = officeKitLayout(city(buildings), registry());
    const FACADE = ['of_ribbon', 'of_punch', 'of_glass_mid'];
    // 广告牌/女儿墙也在 y>0，这里只看幕墙件
    const upper = placements.filter(placement => yOf(placement) > 0 && FACADE.includes(placement.moduleId));
    expect(upper.length).toBeGreaterThan(0);
    // 按楼分组（x < 40 的第一栋）
    const first = upper.filter(placement => new THREE.Vector3().setFromMatrixPosition(placement.matrix).x < 40);
    expect(new Set(first.map(placement => placement.moduleId)).size).toBe(1);
    expect(new Set(first.map(placement => placement.variant)).size).toBe(1);
    expect(['of_ribbon', 'of_punch', 'of_glass_mid']).toContain(first[0]!.moduleId);
  });

  it('楼顶每栋 1 个女儿墙；广告牌只给约 20% 的楼', () => {
    const buildings = Array.from({ length: 60 }, (_, index) => square(`o${index}`, 14.4, 11.4, [(index % 10) * 40, Math.floor(index / 10) * 40]));
    const { placements, stats } = officeKitLayout(city(buildings), registry());
    expect(ofModule(placements, 'of_parapet')).toHaveLength(stats.processed);
    const billboards = ofModule(placements, 'of_billboard').length;
    expect(billboards).toBeGreaterThan(0);
    expect(billboards).toBeLessThan(stats.processed * 0.35);
  });

  it('两次布局逐矩阵一致（确定性）', () => {
    const buildings = Array.from({ length: 8 }, (_, index) => square(`o${index}`, 14.4 + index * 3.6, 11.4 + index * 3.8, [index * 50, 0]));
    const data = city(buildings);
    const first = officeKitPlacements(data, registry());
    const second = officeKitPlacements(data, registry());
    expect(first.length).toBe(second.length);
    first.forEach((placement, index) => {
      expect(placement.moduleId).toBe(second[index]!.moduleId);
      expect(placement.variant).toBe(second[index]!.variant);
      expect(placement.matrix.equals(second[index]!.matrix)).toBe(true);
    });
  });
});

describe('范围、预算与几何入口（T-065）', () => {
  it('出生点 1.2km 外计 outOfRange；预算超了计 skippedBudget 且总量不超上限', () => {
    const near = Array.from({ length: 200 }, (_, index) =>
      square(`n${index}`, 14.4, 22.8, [(index % 20) * 24, Math.floor(index / 20) * 24]));
    const far = square('far', 14.4, 11.4, [2600, 0]);
    const { stats } = officeKitLayout(city([...near, far]), registry());
    expect(stats.outOfRange).toBe(1);
    expect(stats.triangles).toBeLessThanOrEqual(OFFICE_KIT.triangleBudget);
    expect(stats.drawCalls).toBeLessThanOrEqual(OFFICE_KIT.drawCallBudget);
    expect(stats.skippedBudget).toBeGreaterThan(0);
  });

  it('内芯与碰撞几何非空，内芯按 0.72 缩小', () => {
    const data = city([square('o1', 14.4, 15.2)]);
    const core = officeKitCoreGeometry(data, ['o1']);
    const collision = officeKitCollisionGeometry(data, ['o1']);
    expect(core.getAttribute('position').count).toBeGreaterThan(0);
    expect(collision.getAttribute('position').count).toBeGreaterThan(0);
    core.computeBoundingBox();
    collision.computeBoundingBox();
    const coreWidth = core.boundingBox!.max.x - core.boundingBox!.min.x;
    const collisionWidth = collision.boundingBox!.max.x - collision.boundingBox!.min.x;
    expect(coreWidth / collisionWidth).toBeCloseTo(OFFICE_KIT.coreScale, 1);
  });
});