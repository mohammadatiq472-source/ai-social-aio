import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { validateCityElevated, type CityElevated } from './data';
import { ELEVATED, elevatedGeometry, elevatedStats } from './elevated';

/**
 * 高架桥几何（P1，2026-11-24）的契约：
 * 1. 隧道/贴地不建几何；桥按中心线出桥面 + 栏杆 + 桥墩；
 * 2. 确定性（同一数据两次生成逐字节一致）；
 * 3. 三角预算封顶（nanshan 460 条 bridge way，不能全画）。
 */
const bridge: CityElevated = {
  id: 'way/1', kind: 'bridge', deckY: 6.5, width: 12,
  points: [[0, 0], [200, 0], [400, 120]],
};

const tunnel: CityElevated = {
  id: 'way/2', kind: 'tunnel', deckY: -6, width: 8,
  points: [[0, 100], [300, 100]],
};

function triangles(geometry: THREE.BufferGeometry): number {
  return geometry.getAttribute('position').count / 3;
}

describe('高架桥几何', () => {
  it('桥出几何、隧道不出；三角数与统计一致', () => {
    const onlyBridge = elevatedGeometry([bridge]);
    const withTunnel = elevatedGeometry([bridge, tunnel]);
    expect(triangles(onlyBridge)).toBeGreaterThan(0);
    expect(triangles(withTunnel)).toBe(triangles(onlyBridge));
    const stats = elevatedStats([bridge, tunnel]);
    expect(stats.bridges).toBe(1);
    expect(stats.triangles).toBe(triangles(onlyBridge));
    onlyBridge.dispose();
    withTunnel.dispose();
  });

  it('贴地桥（deckY ≤ 0.5）不建几何', () => {
    const ground: CityElevated = { ...bridge, deckY: 0.4 };
    const geometry = elevatedGeometry([ground]);
    expect(triangles(geometry)).toBe(0);
    geometry.dispose();
  });

  it('两次生成逐字节一致（确定性）', () => {
    const first = elevatedGeometry([bridge]);
    const second = elevatedGeometry([bridge]);
    expect([...second.getAttribute('position').array]).toEqual([...first.getAttribute('position').array]);
    expect([...second.getAttribute('color').array]).toEqual([...first.getAttribute('color').array]);
    first.dispose();
    second.dispose();
  });

  it('顶点色是 0–1（Uint8 normalized），与 mesh-builder 同约定', () => {
    const geometry = elevatedGeometry([bridge]);
    const color = geometry.getAttribute('color') as THREE.BufferAttribute;
    expect(color.array instanceof Uint8Array).toBe(true);
    expect(color.normalized).toBe(true);
    expect(color.getX(0)).toBeLessThanOrEqual(1);
    geometry.dispose();
  });

  it('整城三角不超过预算（超预算的短桥被丢掉）', () => {
    const many: CityElevated[] = Array.from({ length: 40 }, (_, index) => ({
      id: `way/${index}`, kind: 'bridge', deckY: 6, width: 10,
      points: [[index * 500, 0], [index * 500 + 400, 200]],
    }));
    const geometry = elevatedGeometry(many);
    expect(triangles(geometry)).toBeLessThanOrEqual(ELEVATED.triangleBudget);
    expect(triangles(geometry)).toBeGreaterThan(0);
    geometry.dispose();
  });
});

describe('elevated 数据校验', () => {
  it('合法数据通过；deckY / width / points 越界会报错', () => {
    expect(() => validateCityElevated([bridge, tunnel], 'elevated')).not.toThrow();
    expect(() => validateCityElevated([{ ...bridge, deckY: 99 }], 'elevated')).toThrow();
    expect(() => validateCityElevated([{ ...bridge, width: 1 }], 'elevated')).toThrow();
    expect(() => validateCityElevated([{ ...bridge, points: [[0, 0]] }], 'elevated')).toThrow();
    expect(() => validateCityElevated([bridge, bridge], 'elevated')).toThrow();
  });
});