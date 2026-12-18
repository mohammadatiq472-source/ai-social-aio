import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { parseCityData, type CityData } from './data';
import { ROOF_KIT, ROOF_KIT_MODULES, roofKitGeometry, roofKitPlacements, roofKitStats } from './roof-kit';

/**
 * 屋顶 kit：满足门槛的楼都有 1–3 件设备；确定性；预算封顶；顶点色 0–1。
 */
function city(height = 60, footprint = 40) {
  return parseCityData({
    version: 1, name: 'roof-kit-fixture', origin: [113.945, 22.532],
    bounds: [-500, -500, 500, 500], spawn: [0, 0.12, 0],
    buildings: [{
      id: 'way/1', height, heightSource: 'estimate',
      rings: [[[-footprint / 2, -footprint / 2], [footprint / 2, -footprint / 2],
               [footprint / 2, footprint / 2], [-footprint / 2, footprint / 2]]],
    }],
    roads: [{ id: 'way/2', width: 10, walkway: false, points: [[-200, 0], [200, 0]] }],
    street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
  });
}

describe('屋顶 kit', () => {
  it('60m 楼有 1–3 件设备', () => {
    const stats = roofKitStats(city(60));
    expect(stats.eligible).toBe(1);
    expect(stats.buildings).toBe(1);
    expect(stats.modules).toBeGreaterThanOrEqual(1);
    expect(stats.modules).toBeLessThanOrEqual(ROOF_KIT.maxPerBuilding);
    expect(stats.triangles).toBeGreaterThan(20);
  });

  it('低于门槛的楼不做', () => {
    expect(roofKitStats(city(2, 40)).buildings).toBe(0);
    expect(roofKitStats(city(40, 5)).buildings).toBe(0);
  });

  it('两次生成逐字节一致', () => {
    const first = roofKitGeometry(city(80));
    const second = roofKitGeometry(city(80));
    expect([...second.getAttribute('position').array]).toEqual([...first.getAttribute('position').array]);
    first.dispose();
    second.dispose();
  });

  it('顶点色是 0–1（Uint8 normalized）', () => {
    const geometry = roofKitGeometry(city(40, 30));
    const color = geometry.getAttribute('color') as THREE.BufferAttribute;
    expect(color.array instanceof Uint8Array).toBe(true);
    expect(color.normalized).toBe(true);
    geometry.dispose();
  });

  it('GLB 摆放表：确定性、模块 id 合法、y 落在楼顶', () => {
    const first = roofKitPlacements(city(60));
    const second = roofKitPlacements(city(60));
    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual(first);
    for (const placement of first) {
      expect(ROOF_KIT_MODULES).toContain(placement.moduleId as typeof ROOF_KIT_MODULES[number]);
      expect(placement.y).toBeCloseTo(60, 5);
    }
  });

  it('整城三角不超过预算', () => {
    const base = city(30, 20);
    const buildings = Array.from({ length: 500 }, (_, index) => ({
      id: `way/${index}`, height: 20 + (index % 12) * 5, heightSource: 'estimate' as const,
      rings: [[[-200 + (index % 20) * 20, -200 + Math.floor(index / 20) * 20],
               [-200 + (index % 20) * 20 + 14, -200 + Math.floor(index / 20) * 20],
               [-200 + (index % 20) * 20 + 14, -200 + Math.floor(index / 20) * 20 + 14],
               [-200 + (index % 20) * 20, -200 + Math.floor(index / 20) * 20 + 14]]],
    }));
    const many = { ...base, buildings } as unknown as CityData;
    const stats = roofKitStats(many);
    expect(stats.triangles).toBeLessThanOrEqual(ROOF_KIT.triangleBudget * 1.1);
    expect(stats.triangles).toBeGreaterThan(0);
  });
});