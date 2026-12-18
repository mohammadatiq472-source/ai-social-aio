import { describe, it, expect } from 'vitest';
import { buildPathGrid, findPath } from './pathfind';
import type { PathGrid, PathBuilding } from './pathfind';
import { findExplorationOptions } from './exploration';

const COMPASS = new Set(['北', '东北', '东', '东南', '南', '西南', '西', '西北']);

function boundsOf(grid: PathGrid): readonly [number, number, number, number] {
  return [grid.minX, grid.minZ, grid.minX + grid.cols * grid.cell, grid.minZ + grid.rows * grid.cell];
}

function pathLength(points: readonly { x: number; z: number }[]): number {
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    sum += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.z - points[i - 1]!.z);
  }
  return sum;
}

function insideRect(x: number, z: number, x0: number, z0: number, x1: number, z1: number): boolean {
  return x >= x0 && x <= x1 && z >= z0 && z <= z1;
}

describe('findExplorationOptions — 开阔小场景', () => {
  const grid = buildPathGrid({ bounds: [0, 0, 40, 40], cellSize: 2 });

  it('给出 3~6 个候选，方向互不重复，且都在可走区', () => {
    const options = findExplorationOptions({ x: 20, z: 20 }, grid);
    expect(options.length).toBeGreaterThanOrEqual(3);
    expect(options.length).toBeLessThanOrEqual(6);

    const directions = options.map((o) => o.direction);
    expect(new Set(directions).size).toBe(directions.length);
    for (const direction of directions) expect(COMPASS.has(direction)).toBe(true);

    const bounds = boundsOf(grid);
    for (const option of options) {
      expect(option.target.x).toBeGreaterThanOrEqual(bounds[0]);
      expect(option.target.x).toBeLessThanOrEqual(bounds[2]);
      expect(option.target.z).toBeGreaterThanOrEqual(bounds[1]);
      expect(option.target.z).toBeLessThanOrEqual(bounds[3]);
      // 每个落点都必须真能走到，否则等于给模型一个假目标。
      const route = findPath({ bounds, start: { x: 20, z: 20 }, goal: option.target }, grid);
      expect(route.ok).toBe(true);
    }
  });

  it('distance_m / turns 与 findPath 结果一致', () => {
    const bounds = boundsOf(grid);
    for (const option of findExplorationOptions({ x: 20, z: 20 }, grid)) {
      const route = findPath({ bounds, start: { x: 20, z: 20 }, goal: option.target }, grid);
      if (!route.ok) throw new Error('候选目标不可达');
      expect(option.distance_m).toBeCloseTo(pathLength(route.waypoints), 1);
      expect(option.turns).toBe(Math.max(0, route.waypoints.length - 2));
      expect(option.distance_m).toBeGreaterThan(0);
    }
  });

  it('结果确定：同一输入两次调用逐字段相同', () => {
    const first = findExplorationOptions({ x: 20, z: 20 }, grid);
    const second = findExplorationOptions({ x: 20, z: 20 }, grid);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it('maxOptions 生效，且至少保留 1 个', () => {
    const options = findExplorationOptions({ x: 20, z: 20 }, grid, { maxOptions: 2 });
    expect(options.length).toBeGreaterThanOrEqual(1);
    expect(options.length).toBeLessThanOrEqual(2);
  });
});

describe('findExplorationOptions — 福田级粗栅格', () => {
  // 福田场景 buildPathGrid 会把 cell 抬到约 5.85m（MAX_CELLS 反推）。
  // 直接用 5.85m 造一个 10×10 的开阔样区，验证粗栅格下仍能给出 3~4 个以上选择。
  const cell = 5.85;
  const grid = buildPathGrid({ bounds: [0, 0, cell * 10, cell * 10], cellSize: cell });

  it('5.85m 栅格仍能给 3~6 个方向', () => {
    expect(grid.cell).toBeCloseTo(cell, 6);
    const options = findExplorationOptions({ x: cell * 5, z: cell * 5 }, grid);
    expect(options.length).toBeGreaterThanOrEqual(3);
    expect(options.length).toBeLessThanOrEqual(6);
    const directions = options.map((o) => o.direction);
    expect(new Set(directions).size).toBe(directions.length);
  });
});

describe('findExplorationOptions — 楼体分割', () => {
  const grid = buildPathGrid({
    bounds: [0, 0, 40, 40],
    cellSize: 2,
    // 一道从 z=0 到 z=40 的实心墙，把东侧隔开，起点在墙西。
    buildings: [{ rings: [[[20, 0], [30, 0], [30, 40], [20, 40]]] }],
  });

  it('落点不落进楼体，也不跳到墙另一侧', () => {
    const options = findExplorationOptions({ x: 10, z: 20 }, grid);
    expect(options.length).toBeGreaterThanOrEqual(3);
    const bounds = boundsOf(grid);
    for (const option of options) {
      // 墙占据 20..30 的 x 区间，落点不能在其中。
      expect(insideRect(option.target.x, option.target.z, 20, 0, 30, 40)).toBe(false);
      // 起点在墙西，可达也只在墙西（东侧 30..40 被完全隔开）。
      expect(option.target.x).toBeLessThan(20);
      const route = findPath({ bounds, start: { x: 10, z: 20 }, goal: option.target }, grid);
      expect(route.ok).toBe(true);
    }
  });
});

describe('findExplorationOptions — 边界与坏输入', () => {
  const grid = buildPathGrid({ bounds: [0, 0, 40, 40], cellSize: 2 });

  it('起点在场景外返回空数组', () => {
    expect(findExplorationOptions({ x: 1000, z: 1000 }, grid)).toEqual([]);
    expect(findExplorationOptions({ x: -5, z: 20 }, grid)).toEqual([]);
  });

  it('非法坐标（NaN）返回空数组，不抛异常', () => {
    expect(findExplorationOptions({ x: Number.NaN, z: 20 }, grid)).toEqual([]);
  });

  it('起点贴墙时仍能基于吸附点生成候选', () => {
    const walled = buildPathGrid({
      bounds: [0, 0, 40, 40],
      cellSize: 2,
      buildings: [{ rings: [[[18, 18], [22, 18], [22, 22], [18, 22]]] }],
    });
    // (20,20) 正好在楼里，应吸附到楼外可走格后再生成。
    const options = findExplorationOptions({ x: 20, z: 20 }, walled);
    const bounds = boundsOf(walled);
    for (const option of options) {
      expect(insideRect(option.target.x, option.target.z, 18, 18, 22, 22)).toBe(false);
      const route = findPath({ bounds, start: { x: 20, z: 20 }, goal: option.target }, walled);
      expect(route.ok).toBe(true);
    }
  });
});

describe('findExplorationOptions — 方位/绕行以真实起点为准（回归）', () => {
  const COMPASS_ORDER = ['南', '东南', '东', '东北', '北', '西北', '西', '西南'] as const;
  function compassOf(dx: number, dz: number): string {
    const angle = Math.atan2(dx, dz);
    const index = ((Math.round(angle / (Math.PI / 4)) % 8) + 8) % 8;
    return COMPASS_ORDER[index]!;
  }

  const openGrid = buildPathGrid({ bounds: [0, 0, 40, 40], cellSize: 2 });

  it('起点偏离格心时方位标签仍对真实起点成立（东/东南旧偏差回归）', () => {
    // 该起点偏离所在格中心。旧实现按格心算方位，会返回"东"，而真实从起点看是"东南"。
    const start = { x: 27.4, z: 2.1 };
    const options = findExplorationOptions(start, openGrid);
    expect(options.length).toBeGreaterThanOrEqual(1);
    const seen = new Set<string>();
    for (const option of options) {
      expect(option.direction).toBe(compassOf(option.target.x - start.x, option.target.z - start.z));
      seen.add(option.direction);
    }
    expect(seen.size).toBe(options.length);
  });

  it('开阔地偏离格心起点仍保留 ≥3 个铺开方向', () => {
    const start = { x: 18.7, z: 21.3 };
    const options = findExplorationOptions(start, openGrid);
    expect(options.length).toBeGreaterThanOrEqual(3);
    const seen = new Set<string>();
    for (const option of options) {
      expect(option.direction).toBe(compassOf(option.target.x - start.x, option.target.z - start.z));
      seen.add(option.direction);
    }
    expect(seen.size).toBe(options.length);
  });

  // 16 根立柱组成的密集障碍网格。起点偏离格心时，旧实现用格心算精确绕行比，
  // 会放过实际（从起点算）绕行比 1.927 的候选；修复后必须 ≤ 默认 maxDetour 1.8。
  const pillarBuildings: PathBuilding[] = Array.from({ length: 16 }, (_, k): PathBuilding => {
    const gx = (k % 4) * 9 + 4;
    const gz = Math.floor(k / 4) * 9 + 4;
    return { rings: [[[gx, gz], [gx + 2, gz], [gx + 2, gz + 2], [gx, gz + 2]]] };
  });
  const pillarGrid = buildPathGrid({ bounds: [0, 0, 40, 40], cellSize: 2, buildings: pillarBuildings });
  const pillarBounds = boundsOf(pillarGrid);

  it('精确绕行比对真实起点生效（立柱网格回归）', () => {
    const start = { x: 31.25, z: 31.75 };
    const options = findExplorationOptions(start, pillarGrid);
    expect(options.length).toBeGreaterThanOrEqual(1);
    for (const option of options) {
      const route = findPath({ bounds: pillarBounds, start, goal: option.target }, pillarGrid);
      if (!route.ok) throw new Error('候选目标不可达');
      const straightFromStart = Math.hypot(option.target.x - start.x, option.target.z - start.z);
      expect(straightFromStart).toBeGreaterThan(1e-6);
      expect(pathLength(route.waypoints) / straightFromStart).toBeLessThanOrEqual(1.8 + 1e-6);
    }
  });
});
