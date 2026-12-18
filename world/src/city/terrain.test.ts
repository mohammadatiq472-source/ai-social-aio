/**
 * 地形模块的契约测试。
 *
 * 重点守三件事：
 * 1. **行主序 ↔ 列主序转换正确**——错了会让山体沿对角线镜像，
 *    渲染对、碰撞错，玩家浮空。这类 bug 肉眼极难发现，必须用断言锁住。
 * 2. **三角数与顶点数**——防止有人改网格尺寸时忘了预算。
 * 3. **高度采样与顶点一致**——`sampleTerrainHeight` 在顶点位置必须返回该顶点的高度。
 */
import { describe, expect, it } from 'vitest';

import {
  buildTerrainGeometry,
  sampleTerrainHeight,
  terrainBounds,
  toRapierHeights,
} from './terrain';
import type { TileTerrain } from './tiles';

/** 一个 3x3 的玩具地形：高度就是行号 * 10 + 列号，便于手算断言。 */
function toyTerrain(): TileTerrain {
  return {
    steps: 3,
    gridM: 100,
    originX: 0,
    originZ: 0,
    // 行主序：[row0: 0,1,2] [row1: 10,11,12] [row2: 20,21,22]
    heights: [0, 1, 2, 10, 11, 12, 20, 21, 22],
  };
}

describe('地形网格', () => {
  it('三角数 = (steps-1)^2 * 2', () => {
    const geometry = buildTerrainGeometry(toyTerrain());
    const indices = geometry.getIndex();
    expect(indices).not.toBeNull();
    expect(indices!.count / 3).toBe(8);
  });

  it('顶点位置按行主序展开，y 就是高度', () => {
    const geometry = buildTerrainGeometry(toyTerrain());
    const position = geometry.getAttribute('position');
    expect(position.count).toBe(9);
    // 索引 0 = (row0,col0) → (0, 0, 0)
    expect(position.getX(0)).toBe(0);
    expect(position.getY(0)).toBe(0);
    expect(position.getZ(0)).toBe(0);
    // 索引 1 = (row0,col1) → x+100, 高度 1
    expect(position.getX(1)).toBe(100);
    expect(position.getY(1)).toBe(1);
    // 索引 3 = (row1,col0) → z+100, 高度 10
    expect(position.getZ(3)).toBe(100);
    expect(position.getY(3)).toBe(10);
    // 索引 8 = (row2,col2) → (200, 22, 200)
    expect(position.getX(8)).toBe(200);
    expect(position.getY(8)).toBe(22);
    expect(position.getZ(8)).toBe(200);
  });

  it('Rapier 的列主序转换不镜像', () => {
    const terrain = toyTerrain();
    const rapier = toRapierHeights(terrain);
    // Rapier: heights[col * steps + row]
    // (col0,row0)=0, (col0,row1)=10, (col0,row2)=20
    expect(rapier[0]).toBe(0);
    expect(rapier[1]).toBe(10);
    expect(rapier[2]).toBe(20);
    // (col1,row0)=1, (col1,row1)=11, (col1,row2)=21
    expect(rapier[3]).toBe(1);
    expect(rapier[4]).toBe(11);
    expect(rapier[5]).toBe(21);
    // (col2,*)
    expect(rapier[6]).toBe(2);
    expect(rapier[7]).toBe(12);
    expect(rapier[8]).toBe(22);
  });

  it('转换是纯置换：同一组值、同样长度', () => {
    const terrain = toyTerrain();
    const rapier = toRapierHeights(terrain);
    expect(rapier.length).toBe(terrain.heights.length);
    expect([...rapier].sort((a, b) => a - b)).toEqual([...terrain.heights].sort((a, b) => a - b));
  });

  it('采样在顶点处等于顶点高度', () => {
    const terrain = toyTerrain();
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 3; col++) {
        const value = sampleTerrainHeight(terrain, col * 100, row * 100);
        expect(value).toBeCloseTo(terrain.heights[row * 3 + col]!, 6);
      }
    }
  });

  it('采样在格子中心等于四角平均', () => {
    const terrain = toyTerrain();
    // 左上格中心 (50, 50)：四角 0,1,10,11 → 5.5
    expect(sampleTerrainHeight(terrain, 50, 50)).toBeCloseTo(5.5, 6);
  });

  it('越界采样返回 null（让调用方回退，不是静默给 0）', () => {
    const terrain = toyTerrain();
    expect(sampleTerrainHeight(terrain, -10, 0)).toBeNull();
    expect(sampleTerrainHeight(terrain, 0, -10)).toBeNull();
    expect(sampleTerrainHeight(terrain, 250, 0)).toBeNull();
    expect(sampleTerrainHeight(terrain, 0, 250)).toBeNull();
  });

  it('包围盒覆盖整片网格', () => {
    expect(terrainBounds(toyTerrain())).toEqual([0, 0, 200, 200]);
  });

  it('顶点色数量与顶点数一致', () => {
    const geometry = buildTerrainGeometry(toyTerrain());
    const color = geometry.getAttribute('color');
    expect(color.count).toBe(9);
    expect(color.itemSize).toBe(3);
  });
});

describe('真实尺度（梧桐山 94 步）', () => {
  const steps = 94;
  const terrain: TileTerrain = {
    steps, gridM: 64, originX: -3000, originZ: -3000,
    heights: Array.from({ length: steps * steps }, (_, index) => {
      const row = Math.floor(index / steps);
      const col = index % steps;
      // 一个圆锥：中心 920m，边缘 0m
      const distance = Math.hypot(col - steps / 2, row - steps / 2);
      return Math.max(0, 920 * (1 - distance / (steps / 2)));
    }),
  };

  it('三角数约 1.7 万，远低于城市预算', () => {
    const geometry = buildTerrainGeometry(terrain);
    expect(geometry.getIndex()!.count / 3).toBe((steps - 1) * (steps - 1) * 2);
  });

  it('中心采样接近 920m', () => {
    const value = sampleTerrainHeight(terrain, 0, 0);
    expect(value).not.toBeNull();
    expect(value!).toBeGreaterThan(880);
  });

  it('边缘采样接近 0m', () => {
    const value = sampleTerrainHeight(terrain, -3000, -3000);
    expect(value).not.toBeNull();
    expect(value!).toBeLessThan(40);
  });
});
