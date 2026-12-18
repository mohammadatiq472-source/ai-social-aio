import { describe, expect, it } from 'vitest';
import {
  DefaultSampler,
  elevateWaypoints,
  simplifyElevationPath,
  validateElevationPath,
  type ElevationSampler,
  type Point3D,
} from './elevation-path';

describe('elevation-path', () => {
  it('没有高程数据时保持平面路径的起点高度', () => {
    const sampler = new DefaultSampler(0.85);
    expect(elevateWaypoints([{ x: 0, z: 0 }, { x: 4, z: 0 }], sampler, 0.85)).toEqual([
      { x: 0, y: 0.85, z: 0 },
      { x: 4, y: 0.85, z: 0 },
    ]);
  });

  it('把连续采样的坡面映射到三维路径', () => {
    const sampler: ElevationSampler = {
      sample: (_x, z) => ({ ok: true, y: z * 0.1, source: 'ground', distance: 0 }),
    };
    const path = elevateWaypoints([{ x: 0, z: 0 }, { x: 4, z: 2 }, { x: 8, z: 4 }], sampler, 0);
    expect(path.map((point) => point.y)).toEqual([0, 0.2, 0.4]);
    expect(validateElevationPath(path, { maxSlope: 0.5, maxStep: 0.35 })).toEqual({ ok: true });
  });

  it('采样失败时沿用上一可站高度', () => {
    const sampler: ElevationSampler = {
      sample: (x, z) => x === 4
        ? { ok: false, reason: 'no_collider', message: '没有碰撞体' }
        : { ok: true, y: z, source: 'step', distance: 0 },
    };
    expect(elevateWaypoints([{ x: 0, z: 1 }, { x: 4, z: 2 }], sampler, 0)).toEqual([
      { x: 0, y: 1, z: 1 },
      { x: 4, y: 1, z: 2 },
    ]);
  });

  it('拒绝超出角色能力的坡度与高差', () => {
    const steep: Point3D[] = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0.6, z: 0 }];
    expect(validateElevationPath(steep, { maxSlope: 0.5, maxStep: 0.35 }).ok).toBe(false);
    const highStep: Point3D[] = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0.4, z: 0 }];
    expect(validateElevationPath(highStep, { maxSlope: 1, maxStep: 0.35 }).ok).toBe(false);
  });

  it('拒绝没有水平位移的垂直跳变', () => {
    expect(validateElevationPath([
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0.2, z: 0 },
    ], { maxSlope: 1, maxStep: 0.35 }).ok).toBe(false);
  });

  it('简化三维共线点并保留转折点', () => {
    const points: Point3D[] = [
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0.1, z: 0 },
      { x: 2, y: 0.2, z: 0 },
      { x: 2, y: 0.2, z: 1 },
    ];
    expect(simplifyElevationPath(points)).toEqual([points[0], points[2], points[3]]);
  });
});
