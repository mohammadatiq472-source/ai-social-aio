/**
 * 高程感知路径适配。
 *
 * `pathfind.ts` 目前只负责平面 `(x,z)` 网格。这个模块把平面路径交给一个
 * 可选采样器，得到真实可站立面的 y，并在提交给角色控制器前检查坡度与单步高差。
 * 没有采样器时使用起点 y，保持现有平面城市的行为。
 */

import type { GridPoint } from './pathfind';

export interface Point3D {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type ElevationResult =
  | { ok: true; y: number; source: 'ground' | 'step' | 'platform'; distance: number }
  | { ok: false; reason: 'no_collider' | 'out_of_bounds' | 'too_steep'; message: string };

export interface ElevationSampler {
  sample(x: number, z: number): ElevationResult;
}

export class DefaultSampler implements ElevationSampler {
  constructor(private readonly defaultY: number) {}

  sample(_x: number, _z: number): ElevationResult {
    return { ok: true, y: this.defaultY, source: 'ground', distance: 0 };
  }
}

export function elevateWaypoints(
  points: readonly GridPoint[],
  sampler: ElevationSampler,
  startY: number,
): Point3D[] {
  const result: Point3D[] = [];
  let previousY = startY;

  for (const point of points) {
    const sample = sampler.sample(point.x, point.z);
    const y = sample.ok && Number.isFinite(sample.y) ? sample.y : previousY;
    result.push({ x: point.x, y, z: point.z });
    previousY = y;
  }

  return result;
}

export interface SlopeConstraints {
  maxSlope: number;
  maxStep: number;
}

export type ElevationPathValidation =
  | { ok: true }
  | { ok: false; index: number; reason: string };

export function validateElevationPath(
  points: readonly Point3D[],
  constraints: SlopeConstraints,
): ElevationPathValidation {
  if (!Number.isFinite(constraints.maxSlope) || constraints.maxSlope < 0
    || !Number.isFinite(constraints.maxStep) || constraints.maxStep < 0) {
    return { ok: false, index: 0, reason: '高程约束无效' };
  }

  for (let index = 0; index < points.length; index += 1) {
    const point = points[index]!;
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) {
      return { ok: false, index, reason: '路径包含非有限坐标' };
    }
  }

  for (let i = 1; i < points.length; i += 1) {
    const previous = points[i - 1]!;
    const current = points[i]!;
    const horizontal = Math.hypot(current.x - previous.x, current.z - previous.z);
    const vertical = Math.abs(current.y - previous.y);

    if (vertical > constraints.maxStep + 1e-6) {
      return { ok: false, index: i, reason: `高差 ${vertical.toFixed(3)}m 超过单步最大 ${constraints.maxStep.toFixed(3)}m` };
    }
    if (horizontal < 1e-6) {
      if (vertical > 1e-6) {
        return { ok: false, index: i, reason: '同一水平位置出现不可走的垂直跳变' };
      }
      continue;
    }

    const slope = vertical / horizontal;
    if (slope > constraints.maxSlope + 1e-6) {
      return { ok: false, index: i, reason: `坡度 ${slope.toFixed(3)} 超过最大 ${constraints.maxSlope.toFixed(3)}` };
    }
  }

  return { ok: true };
}

function crossMagnitude(a: Point3D, b: Point3D, c: Point3D): number {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const abz = b.z - a.z;
  const bcx = c.x - b.x;
  const bcy = c.y - b.y;
  const bcz = c.z - b.z;
  return Math.hypot(
    aby * bcz - abz * bcy,
    abz * bcx - abx * bcz,
    abx * bcy - aby * bcx,
  );
}

export function simplifyElevationPath(points: readonly Point3D[]): Point3D[] {
  if (points.length <= 2) return [...points];

  const result: Point3D[] = [points[0]!];
  for (let i = 1; i < points.length - 1; i += 1) {
    const previous = result[result.length - 1]!;
    const current = points[i]!;
    const next = points[i + 1]!;
    if (crossMagnitude(previous, current, next) > 1e-6) result.push(current);
  }
  result.push(points[points.length - 1]!);
  return result;
}
