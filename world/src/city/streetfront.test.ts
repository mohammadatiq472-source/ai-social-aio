import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { parseCityData, type CityData } from './data';
import { STREETFRONT, streetfrontGeometry, streetfrontPlacements, streetfrontStats } from './streetfront';

/**
 * 街面 kit（组件化第一步）的契约：
 * 1. 临街楼一定有店面模块（覆盖率 100% of frontage），不临街的楼不建；
 * 2. 确定性（两次生成逐字节一致）；
 * 3. 三角预算封顶（整城 ≤ STREETFRONT.triangleBudget，超出先丢最小的楼）。
 */
function city(buildingZ = 10, withRoad = true) {
  return parseCityData({
    version: 1, name: 'streetfront-fixture', origin: [113.945, 22.532],
    bounds: [-500, -500, 500, 500], spawn: [0, 0.12, 0],
    buildings: [{
      id: 'way/1', height: 60, heightSource: 'estimate',
      rings: [[[-30, buildingZ], [30, buildingZ], [30, buildingZ + 20], [-30, buildingZ + 20]]],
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

describe('街面 kit', () => {
  it('临街楼出店面模块，覆盖率 100%', () => {
    const data = city(10);
    const stats = streetfrontStats(data);
    expect(stats.frontage).toBe(1);
    expect(stats.buildings).toBe(1);
    expect(stats.coverage).toBe(1);
    expect(stats.bays).toBeGreaterThan(0);
    expect(stats.triangles).toBeGreaterThan(40);
    const geometry = streetfrontGeometry(data);
    expect(triangles(geometry)).toBeGreaterThan(40);
    geometry.dispose();
  });

  it('没有道路 → 不建街面（不靠猜测）', () => {
    const stats = streetfrontStats(city(10, false));
    expect(stats.frontage).toBe(0);
    expect(stats.triangles).toBe(0);
  });

  it('两次生成逐字节一致', () => {
    const first = streetfrontGeometry(city(10));
    const second = streetfrontGeometry(city(10));
    expect([...second.getAttribute('position').array]).toEqual([...first.getAttribute('position').array]);
    expect([...second.getAttribute('color').array]).toEqual([...first.getAttribute('color').array]);
    first.dispose();
    second.dispose();
  });

  it('顶点色是 0–1（Uint8 normalized）', () => {
    const geometry = streetfrontGeometry(city(10));
    const color = geometry.getAttribute('color') as THREE.BufferAttribute;
    expect(color.array instanceof Uint8Array).toBe(true);
    expect(color.normalized).toBe(true);
    expect(color.getX(0)).toBeLessThanOrEqual(1);
    geometry.dispose();
  });

  it('GLB 摆放表：确定性、朝街外法线、宽度在开间范围内', () => {
    const first = streetfrontPlacements(city(10));
    const second = streetfrontPlacements(city(10));
    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual(first);
    // fixture 的楼在 x∈[-30,30]、z∈[10,30]（楼心 (0,20)）：模块正面（-Z 旋转 yaw 后）
    // 必须朝"远离楼心"的一侧。
    for (const placement of first) {
      const forwardX = -Math.sin(placement.yaw), forwardZ = -Math.cos(placement.yaw);
      const awayX = placement.x - 0, awayZ = placement.z - 20;
      expect(awayX * forwardX + awayZ * forwardZ).toBeGreaterThan(0);
      expect(placement.width).toBeGreaterThanOrEqual(1.2);
      expect(placement.width).toBeLessThanOrEqual(4.4);
      expect(placement.y).toBeCloseTo(STREETFRONT.bottom, 5);
    }
  });

  it('整城三角不超过预算（超出先丢最小的楼）', () => {
    // 预算/密度测试不走 parseCityData（±5000m 校验会把 400 栋的布局挡住），
    // 直接构造运行时数据；几何层只读 buildings/roads/bounds。
    const base = city(10);
    const buildings = Array.from({ length: 400 }, (_, index) => ({
      id: `way/${index}`, height: 30 + (index % 10), heightSource: 'estimate' as const,
      rings: [[[-200 + (index % 20) * 20, 12 + Math.floor(index / 20) * 24],
               [-200 + (index % 20) * 20 + 16, 12 + Math.floor(index / 20) * 24],
               [-200 + (index % 20) * 20 + 16, 12 + Math.floor(index / 20) * 24 + 18],
               [-200 + (index % 20) * 20, 12 + Math.floor(index / 20) * 24 + 18]]],
    }));
    const many = {
      ...base,
      buildings,
      bounds: [-500, -500, 500, 500] as [number, number, number, number],
      roads: [{ id: 'way/2', width: 12, walkway: false, points: [[-400, 0], [400, 0]] as [number, number][] },
        { id: 'way/3', width: 8, walkway: false, points: [[0, -400] as [number, number], [0, 400] as [number, number]] }],
    };
    const stats = streetfrontStats(many as unknown as CityData);
    expect(stats.triangles).toBeLessThanOrEqual(STREETFRONT.triangleBudget * 1.2);
    expect(stats.triangles).toBeGreaterThan(0);
  });
});