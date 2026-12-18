import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { parseCityData, type CityBuilding, type CityData, type Point2 } from './data';
import { parseKitRegistry, type KitRegistry } from './kit-registry';
import {
  INDUSTRIAL_KIT, industrialKitCollisionGeometry, industrialKitCoreGeometry,
  industrialKitLayout, industrialKitPlacements, type IndustrialKitPlacement,
} from './industrial-kit';

const moduleSpec = (triangles: number, variants: string[]) => ({
  file: Object.fromEntries(variants.map(variant => [variant, `fixture/${variant}.glb`])),
  triangles,
  bounds: { min: [-3, 0, 0] as [number, number, number], max: [3, 6, 1] as [number, number, number] },
});

function registry(): KitRegistry {
  return parseKitRegistry({
    version: 1,
    modules: {
      in_dock: moduleSpec(324, ['v1']),
      in_roof_vent: moduleSpec(204, ['v1']),
      in_signboard: moduleSpec(204, ['v1']),
      in_stair_tower: moduleSpec(396, ['v1']),
      in_wall: moduleSpec(192, ['v1', 'v2', 'v3']),
      in_window_strip: moduleSpec(192, ['v1', 'v2']),
    },
  });
}

function building(id: string, ring: Point2[], height: number): CityBuilding {
  return { id, height, heightSource: 'estimate', rings: [ring], category: 'industrial' } as CityBuilding;
}

function rect(id: string, width = 12, depth = 12, height = 9, at: [number, number] = [0, 0]): CityBuilding {
  const [x, z] = at;
  return building(id, [[x, z], [x + width, z], [x + width, z + depth], [x, z + depth]], height);
}

function city(buildings: CityBuilding[]): CityData {
  return parseCityData({
    version: 1, name: 'industrial-kit-fixture', origin: [113.885, 22.565],
    bounds: [-5000, -5000, 5000, 5000], spawn: [0, 0.12, 0], buildings,
    roads: [], street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
  } as unknown as Parameters<typeof parseCityData>[0]);
}

function ofModule(placements: readonly IndustrialKitPlacement[], moduleId: string): IndustrialKitPlacement[] {
  return placements.filter(placement => placement.moduleId === moduleId);
}

function yOf(placement: IndustrialKitPlacement): number {
  return new THREE.Vector3().setFromMatrixPosition(placement.matrix).y;
}

describe('比例与首层（T-088）', () => {
  it('开间 6m、层高 4.5m：12m 的一边正好 2 个开间', () => {
    expect(INDUSTRIAL_KIT.bay).toBe(6);
    expect(INDUSTRIAL_KIT.floor).toBe(4.5);
    const data = city([rect('i1', 12, 12, 9)]);
    const { placements } = industrialKitLayout(data, registry());
    // 楼梯塔也放在 y=0，首层墙面只数 in_wall / in_dock
    const ground = placements.filter(placement =>
      yOf(placement) === 0 && (placement.moduleId === 'in_wall' || placement.moduleId === 'in_dock'));
    expect(ground).toHaveLength(8); // 4 边 × 2 开间
    expect(new THREE.Vector3().setFromMatrixScale(ground[0]!.matrix).x).toBeCloseTo(1, 6);
  });

  it('首层是 in_wall / in_dock，且每栋至少一个 in_dock', () => {
    const data = city([rect('i1', 30, 18, 9), rect('i2', 12, 12, 9, [80, 0])]);
    const { placements, stats } = industrialKitLayout(data, registry());
    expect(stats.processed).toBe(2);
    const docks = ofModule(placements, 'in_dock');
    expect(docks.length).toBeGreaterThanOrEqual(stats.processed);
    expect(docks.every(placement => yOf(placement) === 0)).toBe(true);
    expect(ofModule(placements, 'in_wall').length).toBeGreaterThan(0);
  });
});

describe('标准层与整栋墙色（T-088）', () => {
  it('标准层有窗带也有墙板，窗带按 6m 原生高缩放而不是压到 4.5m', () => {
    const data = city([rect('i1', 36, 24, 18)]);
    const { placements } = industrialKitLayout(data, registry());
    const strips = ofModule(placements, 'in_window_strip');
    const upperWalls = ofModule(placements, 'in_wall').filter(placement => yOf(placement) > 0);
    expect(strips.length).toBeGreaterThan(0);
    expect(upperWalls.length).toBeGreaterThan(0);
    // 4.5m 层带 / 6m 原生高 = 0.75（若误按 4.5 硬除会得到 1.0）
    const scaleY = new THREE.Vector3().setFromMatrixScale(strips[0]!.matrix).y;
    expect(scaleY).toBeCloseTo(INDUSTRIAL_KIT.floor / INDUSTRIAL_KIT.nativeHeight, 6);
  });

  it('整栋 in_wall 用同一个墙色变体', () => {
    const data = city([rect('i1', 30, 18, 18), rect('i2', 30, 18, 18, [80, 0])]);
    const { placements } = industrialKitLayout(data, registry());
    const first = ofModule(placements, 'in_wall').filter(placement => new THREE.Vector3().setFromMatrixPosition(placement.matrix).x < 60);
    const second = ofModule(placements, 'in_wall').filter(placement => new THREE.Vector3().setFromMatrixPosition(placement.matrix).x >= 60);
    expect(new Set(first.map(placement => placement.variant)).size).toBe(1);
    expect(new Set(second.map(placement => placement.variant)).size).toBe(1);
  });

  it('每栋 1 座楼梯塔 + 1 个屋顶风机 + 1 块招牌', () => {
    const data = city([rect('i1', 30, 18, 18)]);
    const { placements } = industrialKitLayout(data, registry());
    expect(ofModule(placements, 'in_stair_tower')).toHaveLength(1);
    expect(ofModule(placements, 'in_roof_vent')).toHaveLength(1);
    expect(ofModule(placements, 'in_signboard')).toHaveLength(1);
    const height = 18;
    expect(yOf(ofModule(placements, 'in_roof_vent')[0]!)).toBeCloseTo(height, 6);
  });

  it('两次布局逐矩阵一致（确定性）', () => {
    const data = city([rect('i1', 36, 24, 18), rect('i2', 18, 30, 13.5, [60, 20])]);
    const first = industrialKitPlacements(data, registry());
    const second = industrialKitPlacements(data, registry());
    expect(first.length).toBe(second.length);
    first.forEach((placement, index) => {
      expect(placement.moduleId).toBe(second[index]!.moduleId);
      expect(placement.variant).toBe(second[index]!.variant);
      expect(placement.matrix.equals(second[index]!.matrix)).toBe(true);
    });
  });
});

describe('预算与几何入口（T-088）', () => {
  it('预算超了就停止贴并计入 skippedBudget，总量不超上限', () => {
    const many = Array.from({ length: 200 }, (_, index) =>
      rect(`m${index}`, 36, 24, 18, [(index % 20) * 48, Math.floor(index / 20) * 36]));
    const { stats } = industrialKitLayout(city(many), registry());
    expect(stats.triangles).toBeLessThanOrEqual(INDUSTRIAL_KIT.triangleBudget);
    expect(stats.drawCalls).toBeLessThanOrEqual(INDUSTRIAL_KIT.drawCallBudget);
    expect(stats.skippedBudget).toBeGreaterThan(0);
  });

  it('内芯与碰撞几何非空，内芯按 0.72 缩小', () => {
    const data = city([rect('i1', 24, 18, 13.5)]);
    const core = industrialKitCoreGeometry(data, ['i1']);
    const collision = industrialKitCollisionGeometry(data, ['i1']);
    expect(core.getAttribute('position').count).toBeGreaterThan(0);
    expect(collision.getAttribute('position').count).toBeGreaterThan(0);
    core.computeBoundingBox();
    collision.computeBoundingBox();
    const coreWidth = core.boundingBox!.max.x - core.boundingBox!.min.x;
    const collisionWidth = collision.boundingBox!.max.x - collision.boundingBox!.min.x;
    expect(coreWidth / collisionWidth).toBeCloseTo(INDUSTRIAL_KIT.coreScale, 1);
  });
});