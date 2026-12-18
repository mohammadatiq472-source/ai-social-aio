import { describe, it, expect } from 'vitest';
import { buildPathGrid, findPath } from './pathfind';
import type { GridPoint, PathBuilding, PathGrid, PathInput } from './pathfind';
import {
  blocksWalkSegment,
  findPathAroundObstacles,
  withWalkObstacles,
} from './dynamic-path';
import type { WalkObstacle } from './dynamic-path';

function boundsOf(grid: PathGrid): readonly [number, number, number, number] {
  return [grid.minX, grid.minZ, grid.minX + grid.cols * grid.cell, grid.minZ + grid.rows * grid.cell];
}

function inputFor(grid: PathGrid, start: GridPoint, goal: GridPoint): PathInput {
  return { bounds: boundsOf(grid), start, goal };
}

function countBlocked(walk: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < walk.length; i++) if (walk[i] === 0) n++;
  return n;
}

function cellIndex(grid: PathGrid, x: number, z: number): number {
  const c = Math.floor((x - grid.minX) / grid.cell);
  const r = Math.floor((z - grid.minZ) / grid.cell);
  return r * grid.cols + c;
}

function allSegmentsClear(waypoints: readonly GridPoint[], obstacles: readonly WalkObstacle[]): boolean {
  for (let i = 1; i < waypoints.length; i++) {
    if (blocksWalkSegment(waypoints[i - 1]!, waypoints[i]!, obstacles)) return false;
  }
  return true;
}

function maxAbsZDeviation(waypoints: readonly GridPoint[], targetZ: number): number {
  let m = 0;
  for (const p of waypoints) m = Math.max(m, Math.abs(p.z - targetZ));
  return m;
}

describe('blocksWalkSegment — 精确线段-矩形相交（含 0.4m 膨胀）', () => {
  const box: WalkObstacle = { minX: 10, minZ: 10, maxX: 20, maxZ: 20 };

  it('空障碍恒为 false', () => {
    expect(blocksWalkSegment({ x: 0, z: 0 }, { x: 40, z: 40 }, [])).toBe(false);
  });

  it('线段穿过矩形为 true', () => {
    expect(blocksWalkSegment({ x: 0, z: 15 }, { x: 30, z: 15 }, [box])).toBe(true);
  });

  it('线段远离矩形为 false', () => {
    expect(blocksWalkSegment({ x: 0, z: 0 }, { x: 5, z: 5 }, [box])).toBe(false);
  });

  it('进入 0.4m 膨胀带即算阻挡，即使未触到真实矩形', () => {
    // z=9.8 在真实矩形（minZ=10）之外，但在膨胀带（minZ-0.4=9.6）之内。
    expect(blocksWalkSegment({ x: 0, z: 9.8 }, { x: 30, z: 9.8 }, [box])).toBe(true);
  });

  it('刚好在膨胀带外为 false', () => {
    // z=9.5 < 9.6，整条线都在膨胀带之外。
    expect(blocksWalkSegment({ x: 0, z: 9.5 }, { x: 30, z: 9.5 }, [box])).toBe(false);
  });

  it('端点在矩形内为 true', () => {
    expect(blocksWalkSegment({ x: 15, z: 15 }, { x: 15, z: 15 }, [box])).toBe(true);
  });

  it('斜线擦角为 true，斜线从角外侧绕过为 false', () => {
    // (9,9)→(11,11) 会经过膨胀角 (9.6,9.6)。
    expect(blocksWalkSegment({ x: 9, z: 9 }, { x: 11, z: 11 }, [box])).toBe(true);
    // (0,0)→(9,9) 终点仍在膨胀角 (9.6,9.6) 之外。
    expect(blocksWalkSegment({ x: 0, z: 0 }, { x: 9, z: 9 }, [box])).toBe(false);
  });

  it('归一化 min>max 的矩形', () => {
    const reversed: WalkObstacle = { minX: 20, minZ: 20, maxX: 10, maxZ: 10 };
    expect(blocksWalkSegment({ x: 0, z: 15 }, { x: 30, z: 15 }, [reversed])).toBe(true);
  });
});

describe('withWalkObstacles — 本地复制占格，不动静态缓存', () => {
  const grid = buildPathGrid({ bounds: [0, 0, 40, 40], cellSize: 2 });

  it('返回新对象与新数组，原 grid 逐字节不变', () => {
    const beforeWalk = Uint8Array.from(grid.walk);
    const beforeRoad = Uint8Array.from(grid.road);
    const overlay = withWalkObstacles(grid, [{ minX: 18, minZ: 16, maxX: 22, maxZ: 24 }]);

    expect(overlay).not.toBe(grid);
    expect(overlay.walk).not.toBe(grid.walk);
    expect(overlay.road).not.toBe(grid.road);
    expect(Array.from(grid.walk)).toEqual(Array.from(beforeWalk));
    expect(Array.from(grid.road)).toEqual(Array.from(beforeRoad));
    // 原缓存的可走格数不能被改。
    expect(countBlocked(grid.walk)).toBe(countBlocked(beforeWalk));
  });

  it('只标与障碍重叠的格子，远处格子保持可走', () => {
    const overlay = withWalkObstacles(grid, [{ minX: 18, minZ: 16, maxX: 22, maxZ: 24 }]);
    // 障碍中心格不可走。
    expect(overlay.walk[cellIndex(grid, 20, 20)]).toBe(0);
    // 远离障碍的角可走。
    expect(overlay.walk[cellIndex(grid, 2, 2)]).toBe(1);
    // 被标格的数目 > 0。
    expect(countBlocked(overlay.walk)).toBeGreaterThan(countBlocked(grid.walk));
  });

  it('空障碍：内容与原 grid 相同，但仍是独立副本', () => {
    const overlay = withWalkObstacles(grid, []);
    expect(Array.from(overlay.walk)).toEqual(Array.from(grid.walk));
    expect(Array.from(overlay.road)).toEqual(Array.from(grid.road));
    expect(overlay.walk).not.toBe(grid.walk);
  });

  it('保留道路、保留楼体占格，不重烘焙', () => {
    const building: PathBuilding = {
      rings: [[[30, 30], [34, 30], [34, 34], [30, 34]]],
    };
    const base = buildPathGrid({
      bounds: [0, 0, 40, 40],
      cellSize: 2,
      buildings: [building],
      roads: [[[0, 0], [0, 40]]],
    });

    const beforeWalk = Uint8Array.from(base.walk);
    const beforeRoad = Uint8Array.from(base.road);
    const obstacle: WalkObstacle = { minX: 5, minZ: 5, maxX: 8, maxZ: 8 };
    const overlay = withWalkObstacles(base, [obstacle]);

    // 楼体格子仍不可走（没被"重烘焙"抹掉或复活）。
    expect(overlay.walk[cellIndex(base, 32, 32)]).toBe(0);
    // 道路标记原样保留。
    expect(Array.from(overlay.road)).toEqual(Array.from(beforeRoad));
    // 障碍格被标不可走；楼体格之外的差异只来自障碍。
    expect(overlay.walk[cellIndex(base, 6, 6)]).toBe(0);
    expect(Array.from(base.walk)).toEqual(Array.from(beforeWalk));
    expect(overlay.walk.length).toBe(base.walk.length);
  });
});

describe('findPathAroundObstacles — 复用 findPath + 精确逐段校验', () => {
  const grid = buildPathGrid({ bounds: [0, 0, 40, 40], cellSize: 2 });
  const start: GridPoint = { x: 2, z: 20 };
  const goal: GridPoint = { x: 38, z: 20 };

  it('空数组完全等价旧 findPath，且不改缓存', () => {
    const beforeWalk = Uint8Array.from(grid.walk);
    const input = inputFor(grid, start, goal);
    const plain = findPath(input, grid);
    const around = findPathAroundObstacles(input, grid, []);

    expect(around).toEqual(plain);
    expect(around.ok).toBe(true);
    expect(Array.from(grid.walk)).toEqual(Array.from(beforeWalk));
  });

  it('小障碍：给出绕行且每段都不穿障、终点保留', () => {
    const obstacle: WalkObstacle = { minX: 18, minZ: 16, maxX: 22, maxZ: 24 };
    const input = inputFor(grid, start, goal);
    // 先确认直线会被这个障碍挡住——否则这个用例没有意义。
    expect(blocksWalkSegment(start, goal, [obstacle])).toBe(true);

    const beforeWalk = Uint8Array.from(grid.walk);
    const res = findPathAroundObstacles(input, grid, [obstacle]);

    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('预期绕行成功');
    expect(res.waypoints[res.waypoints.length - 1]).toEqual(goal);
    expect(allSegmentsClear(res.waypoints, [obstacle])).toBe(true);
    // 确实绕了：路径上存在明显偏离 z=20 的点。
    expect(maxAbsZDeviation(res.waypoints, 20)).toBeGreaterThan(1);
    // 缓存未变。
    expect(Array.from(grid.walk)).toEqual(Array.from(beforeWalk));
  });

  it('撤除障碍后恢复直路行为', () => {
    const obstacle: WalkObstacle = { minX: 18, minZ: 16, maxX: 22, maxZ: 24 };
    const input = inputFor(grid, start, goal);
    const withObs = findPathAroundObstacles(input, grid, [obstacle]);
    const withoutObs = findPathAroundObstacles(input, grid, []);

    expect(withObs.ok).toBe(true);
    expect(withoutObs.ok).toBe(true);
    if (!withObs.ok || !withoutObs.ok) throw new Error('预期两条都成功');
    // 有障碍时明显绕行；撤除后回到接近直线的路径。
    expect(maxAbsZDeviation(withObs.waypoints, 20)).toBeGreaterThan(1);
    expect(maxAbsZDeviation(withoutObs.waypoints, 20)).toBeLessThan(0.5);
  });

  it('目标被封：给出合法失败（goal_blocked）', () => {
    // 障碍直接盖住终点。
    const obstacle: WalkObstacle = { minX: 37, minZ: 19, maxX: 39, maxZ: 21 };
    const res = findPathAroundObstacles(inputFor(grid, start, goal), grid, [obstacle]);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('预期失败');
    expect(res.reason).toBe('goal_blocked');
  });

  it('目标被环形封死：给出合法失败（no_path）', () => {
    // 在目标 (20,20) 周围砌一圈薄墙，中心留空。
    const ring: WalkObstacle[] = [
      { minX: 16, minZ: 16, maxX: 24, maxZ: 16.5 },
      { minX: 16, minZ: 23.5, maxX: 24, maxZ: 24 },
      { minX: 16, minZ: 16, maxX: 16.5, maxZ: 24 },
      { minX: 23.5, minZ: 16, maxX: 24, maxZ: 24 },
    ];
    const sealedGoal: GridPoint = { x: 20, z: 20 };
    const res = findPathAroundObstacles(inputFor(grid, { x: 2, z: 2 }, sealedGoal), grid, ring);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('预期失败');
    expect(['no_path', 'goal_blocked']).toContain(res.reason);
  });

  it('整墙隔断：给出合法失败（no_path）', () => {
    const wall: WalkObstacle = { minX: 18, minZ: 0, maxX: 22, maxZ: 40 };
    const res = findPathAroundObstacles(inputFor(grid, start, goal), grid, [wall]);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('预期失败');
    expect(res.reason).toBe('no_path');
  });
});

describe('findPathAroundObstacles — 粗网格起点被远处小矩形覆盖时安全逃离', () => {
  it('真实起点在膨胀区外，即使起点格被整格覆盖也能绕行且首段不穿障', () => {
    const grid = buildPathGrid({ bounds: [0, 0, 80, 80], cellSize: 8 });
    expect(grid.cell).toBe(8);
    const start: GridPoint = { x: 2, z: 2 };
    const goal: GridPoint = { x: 70, z: 70 };
    // 小矩形落在起点格 [0,8]×[0,8] 的角落，离真实起点约 5~7m。
    const obstacle: WalkObstacle = { minX: 6, minZ: 6, maxX: 7, maxZ: 7 };

    // 确认这个障碍确实把起点格整格覆盖（粗网格现象），真实起点却不在膨胀区内。
    const overlay = withWalkObstacles(grid, [obstacle]);
    expect(overlay.walk[cellIndex(grid, start.x, start.z)]).toBe(0);
    expect(blocksWalkSegment(start, { x: 6, z: 6 }, [obstacle])).toBe(true); // 通往矩形方向会被挡

    const res = findPathAroundObstacles(inputFor(grid, start, goal), grid, [obstacle]);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('预期安全逃离成功');
    // 真实起点、真实终点都在路径首尾。
    expect(res.waypoints[0]).toEqual(start);
    expect(res.waypoints[res.waypoints.length - 1]).toEqual(goal);
    // 每一段都不穿障（含逃离的第一段）。
    expect(allSegmentsClear(res.waypoints, [obstacle])).toBe(true);
  });
});
