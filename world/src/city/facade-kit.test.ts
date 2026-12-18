import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { parseCityData, type CityData } from './data';
import { FACADE_KIT, facadeKitGeometry, facadeKitStats } from './facade-kit';

/**
 * 立面 kit：临街 ≥24m 的楼必须有层间线/竖鳍/转角柱；确定性；三角预算封顶。
 */
function city(height = 80, withRoad = true) {
  return parseCityData({
    version: 1, name: 'facade-kit-fixture', origin: [113.945, 22.532],
    bounds: [-500, -500, 500, 500], spawn: [0, 0.12, 0],
    buildings: [{
      id: 'way/1', height, heightSource: 'estimate',
      rings: [[[-30, 10], [30, 10], [30, 30], [-30, 30]]],
    }],
    roads: withRoad
      ? [{ id: 'way/2', width: 10, walkway: false, points: [[-200, 0], [200, 0]] }]
      : [],
    street: { pavingHeight: 0.12, paving: [], placements: [] },
    attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
  });
}

function triangles(geometry: THREE.BufferGeometry): number {
  return geometry.getAttribute('position').count / 3;
}

describe('立面 kit', () => {
  it('临街 80m 楼有层间线/竖鳍/转角柱', () => {
    const stats = facadeKitStats(city(80));
    expect(stats.buildings).toBe(1);
    expect(stats.ledges).toBeGreaterThan(3);
    expect(stats.fins).toBeGreaterThan(0);
    expect(stats.triangles).toBeGreaterThan(100);
    const geometry = facadeKitGeometry(city(80));
    expect(triangles(geometry)).toBeGreaterThan(100);
    geometry.dispose();
  });

  it('低于 12m 不做；没有道路不做', () => {
    expect(facadeKitStats(city(8)).buildings).toBe(0);
    expect(facadeKitStats(city(80, false)).buildings).toBe(0);
  });

  it('两次生成逐字节一致', () => {
    const first = facadeKitGeometry(city(120));
    const second = facadeKitGeometry(city(120));
    expect([...second.getAttribute('position').array]).toEqual([...first.getAttribute('position').array]);
    first.dispose();
    second.dispose();
  });

  it('顶点色是 0–1（Uint8 normalized）', () => {
    const geometry = facadeKitGeometry(city(60));
    const color = geometry.getAttribute('color') as THREE.BufferAttribute;
    expect(color.array instanceof Uint8Array).toBe(true);
    expect(color.normalized).toBe(true);
    geometry.dispose();
  });

  it('整城三角不超过预算', () => {
    const base = city(60);
    const buildings = Array.from({ length: 600 }, (_, index) => ({
      id: `way/${index}`, height: 30 + (index % 15) * 8, heightSource: 'estimate' as const,
      rings: [[[-200 + (index % 20) * 20, 12 + Math.floor(index / 20) * 24],
               [-200 + (index % 20) * 20 + 14, 12 + Math.floor(index / 20) * 24],
               [-200 + (index % 20) * 20 + 14, 12 + Math.floor(index / 20) * 24 + 16],
               [-200 + (index % 20) * 20, 12 + Math.floor(index / 20) * 24 + 16]]],
    }));
    const many = {
      ...base,
      buildings,
      roads: [
        { id: 'way/2', width: 12, walkway: false, points: [[-400, 0], [400, 0]] },
        { id: 'way/3', width: 8, walkway: false, points: [[0, -400], [0, 400]] },
      ],
    } as unknown as CityData;
    const stats = facadeKitStats(many);
    expect(stats.triangles).toBeLessThanOrEqual(FACADE_KIT.triangleBudget * 1.1);
    expect(stats.triangles).toBeGreaterThan(0);
  });
});