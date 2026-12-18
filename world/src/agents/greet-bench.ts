import type { CityRoad } from '../city/data';
import type { PropPlacement } from '../city/props/placement';
import { seatsFromBenches } from '../city/props/seats';
import type { SeatLike } from './greet';

type Point2 = readonly [number, number];
type Ring = readonly Point2[];
type Polygon = readonly Ring[];

export interface GreetBenchPlan {
  placement: PropPlacement;
  seats: SeatLike[];
}

const BENCH_HALF_WIDTH = 1.1;
const BENCH_HALF_DEPTH = 0.325;
const BENCH_ROAD_CLEARANCE = 0.35;

function distanceToSegment(point: Point2, a: Point2, b: Point2): number {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const lengthSquared = dx * dx + dz * dz;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1,
    ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / lengthSquared));
  return Math.hypot(point[0] - (a[0] + t * dx), point[1] - (a[1] + t * dz));
}

function pointInPolygon(point: Point2, polygon: Ring): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[j]!, b = polygon[i]!;
    if ((a[1] > point[1]) !== (b[1] > point[1])
      && point[0] < (b[0] - a[0]) * (point[1] - a[1]) / (b[1] - a[1]) + a[0]) {
      inside = !inside;
    }
  }
  return inside;
}

function benchCorners(x: number, z: number, yaw: number): Point2[] {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return ([
    [-BENCH_HALF_WIDTH, -BENCH_HALF_DEPTH],
    [BENCH_HALF_WIDTH, -BENCH_HALF_DEPTH],
    [BENCH_HALF_WIDTH, BENCH_HALF_DEPTH],
    [-BENCH_HALF_WIDTH, BENCH_HALF_DEPTH],
  ] as const).map(([lx, lz]) => [x + c * lx + s * lz, z - s * lx + c * lz] as const);
}

function nearestRoadYaw(point: Point2, roads: readonly CityRoad[]): number {
  let nearest = Infinity;
  let target: Point2 = [point[0], point[1] + 1];
  for (const road of roads) {
    for (let i = 1; i < road.points.length; i++) {
      const a = road.points[i - 1]!, b = road.points[i]!;
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const lengthSquared = dx * dx + dz * dz;
      const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1,
        ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / lengthSquared));
      const closest: Point2 = [a[0] + t * dx, a[1] + t * dz];
      const distance = Math.hypot(closest[0] - point[0], closest[1] - point[1]);
      if (distance < nearest) {
        nearest = distance;
        target = closest;
      }
    }
  }
  return Math.atan2(target[0] - point[0], target[1] - point[1]);
}

function fits(point: Point2, yaw: number, roads: readonly CityRoad[], paving: readonly Polygon[], buildings: readonly Polygon[]): boolean {
  const corners = benchCorners(point[0], point[1], yaw);
  if (!paving.some(polygon => polygon.some(ring => [point, ...corners].every(corner => pointInPolygon(corner, ring))))) return false;
  if (buildings.some(polygon => polygon.some(ring => [point, ...corners].some(corner => pointInPolygon(corner, ring))))) return false;
  return [point, ...corners].every(corner => roads.every(road =>
    cornerDistanceToRoad(corner, road) >= road.width / 2 + BENCH_ROAD_CLEARANCE));
}

function cornerDistanceToRoad(point: Point2, road: CityRoad): number {
  let nearest = Infinity;
  for (let i = 1; i < road.points.length; i++) {
    nearest = Math.min(nearest, distanceToSegment(point, road.points[i - 1]!, road.points[i]!));
  }
  return nearest;
}

/** 在出生点 15–25m 的铺装面上放一张专用长椅，并复用 T-043 的双座位换算。 */
export function greetBench(
  spawn: readonly [number, number, number],
  roads: readonly CityRoad[],
  paving: readonly Polygon[],
  buildings: readonly Polygon[] = [],
): GreetBenchPlan | null {
  for (const radius of [20, 22, 24]) {
    for (let step = 0; step < 16; step++) {
      const angle = step * Math.PI / 8;
      const point: Point2 = [spawn[0] + Math.cos(angle) * radius, spawn[2] + Math.sin(angle) * radius];
      const yaw = nearestRoadYaw(point, roads);
      if (!fits(point, yaw, roads, paving, buildings)) continue;
      const placement: PropPlacement = { kind: 'bench', x: point[0], z: point[1], yaw, variant: 0 };
      const seats = seatsFromBenches([placement], { pavingHeight: spawn[1] })
        .map((seat, index) => ({ ...seat, id: `greet-bench-${index === 0 ? 'l' : 'r'}` }));
      return { placement, seats };
    }
  }
  return null;
}
