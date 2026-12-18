import { describe, expect, it } from 'vitest';
import { busStopPlacements, nearestOnPolyline, pointInRing } from './bus-stops';
import type { CityData } from '../data';

const road = (id: string, points: number[][], walkway = true, width = 8) =>
  ({ id, points, walkway, width } as unknown as CityData['roads'][number]);
const building = (id: string, rings: number[][][]) =>
  ({ id, rings } as unknown as CityData['buildings'][number]);
const city = (roads: CityData['roads'], buildings: CityData['buildings']) =>
  ({ roads, buildings } as unknown as CityData);

describe('公交站 3D 摆放（T-122）', () => {
  it('吸附到人行道边（width/2 - inset）并朝向车道', () => {
    const data = city([road('w1', [[0, 0], [100, 0]], true, 8)], []);
    const out = busStopPlacements([{ id: 'a', name: 'A', x: 50, z: 2 }], data);
    expect(out).toHaveLength(1);
    expect(out[0]!.skip).toBe(false);
    expect(out[0]!.z).toBeCloseTo(2, 2); // 8/2 - 2 = 2
    expect(out[0]!.snapDistance).toBe(2);
    expect(out[0]!.yawErrorDeg).toBeLessThanOrEqual(1);
    expect(out[0]!.moduleId).toBe('st2_bus_stop');
    expect(out[0]!.variant).toMatch(/^st2_bus_stop#v[1-6]$/);
  });

  it('压在车行道面内 → on-driveway 跳过', () => {
    const data = city([road('d1', [[0, 0], [100, 0]], false, 8)], []);
    const out = busStopPlacements([{ id: 'b', name: 'B', x: 50, z: 2 }], data);
    expect(out[0]!.skip).toBe(true);
    expect(out[0]!.reason).toBe('on-driveway');
  });

  it('两侧都落楼 → inside-building 跳过', () => {
    const data = city(
      [road('w1', [[0, 0], [100, 0]], true, 8)],
      [building('b1', [[[40, -3], [60, -3], [60, 3], [40, 3]]])],
    );
    const out = busStopPlacements([{ id: 'c', name: 'C', x: 50, z: 2 }], data);
    expect(out[0]!.skip).toBe(true);
    expect(out[0]!.reason).toBe('inside-building');
  });

  it('30m 内没有人行道 → no-walkway', () => {
    const data = city([road('w1', [[0, 0], [100, 0]], true, 8)], []);
    const out = busStopPlacements([{ id: 'd', name: 'D', x: 50, z: 100 }], data);
    expect(out[0]!.skip).toBe(true);
    expect(out[0]!.reason).toBe('no-walkway');
  });

  it('确定性：同输入逐字段一致、输出按 id 排序', () => {
    const data = city([road('w1', [[0, 0], [100, 0]], true, 8)], []);
    const stops = [{ id: 'z', name: 'Z', x: 90, z: 2 }, { id: 'a', name: 'A', x: 10, z: 2 }];
    const first = busStopPlacements(stops, data);
    const second = busStopPlacements([...stops].reverse(), data);
    expect(second).toEqual(first);
    expect(first.map(item => item.id)).toEqual(['a', 'z']);
  });

  it('nearestOnPolyline / pointInRing 基础', () => {
    expect(nearestOnPolyline([[0, 0], [10, 0]], 5, 3)!.distance).toBeCloseTo(3, 6);
    expect(nearestOnPolyline([[0, 0]], 0, 0)).toBeNull();
    expect(pointInRing([[0, 0], [10, 0], [10, 10], [0, 10]], 5, 5)).toBe(true);
    expect(pointInRing([[0, 0], [10, 0], [10, 10], [0, 10]], 15, 5)).toBe(false);
  });
});