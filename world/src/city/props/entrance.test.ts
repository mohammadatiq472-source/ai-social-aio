import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { CityData } from '../data';
import {
  civicEntrancePaving, civicEntrancePlazas, civicFrontageKeepClear, inRect,
} from './entrance';

const futian = JSON.parse(readFileSync(
  fileURLToPath(new URL('../../../assets/city/futian.json', import.meta.url)),
  'utf8',
)) as CityData;

function synthetic(): Pick<CityData, 'interiors' | 'roads' | 'buildings'> {
  return {
    interiors: [{
      buildingId: 'b/civic',
      portal: { center: [0, 0], radius: 6, yaw: 0 },  // 法向 +x
      room: { rings: [[[-5, -5], [5, -5], [5, 5], [-5, 5]]], height: 12, style: 'lobby' },
      spawn: [0, 0],
    }],
    roads: [
      { id: 'way/east', width: 10, walkway: false, points: [[30, -50], [30, 50]] },
      { id: 'way/walk', width: 6, walkway: true, points: [[10, -50], [10, 50]] },
    ],
    buildings: [{
      id: 'b/civic', name: '测试政务楼', kind: 'civic', height: 60,
      heightSource: 'estimate', rings: [[[-10, -10], [0, -10], [0, 10], [-10, 10]]],
    }],
  };
}

describe('地标入口前区（T-civic）', () => {
  it('福田：只给市民中心算出 1 个入口前区，法向朝南、广场止于门前服务道', () => {
    const plazas = civicEntrancePlazas(futian);
    expect(plazas).toHaveLength(1);
    const plaza = plazas[0]!;
    expect(plaza.buildingId).toBe('globfp:2265:100315:0');
    expect(plaza.buildingName).toContain('市民中心');
    // data.ts 口径 yaw -1.57 → 法向 (cos, sin) ≈ (0, -1)：朝南（z 变小）
    expect(Math.abs(plaza.normal[0])).toBeLessThan(0.01);
    expect(plaza.normal[1]).toBeLessThan(-0.99);
    // 门前服务道宽 4m、离门约 26m：广场深度 = 26 - 2 - 0.2 ≈ 23.8m
    expect(plaza.crossing.roadWidth).toBe(4);
    expect(plaza.crossing.roadId).toBe('way/616988584:0');
    expect(plaza.crossing.halfAlong).toBeCloseTo(1.4, 6);
    expect(plaza.crossing.halfAcross).toBeCloseTo(6.5, 6);
    // 广场铺装四角都在门的南侧、在 22m 宽走廊里
    const ring = plaza.rings[0]!;
    expect(Math.min(...ring.map(p => p[1]))).toBeLessThan(-770);
    expect(Math.max(...ring.map(p => p[1]))).toBeLessThan(-755);
    for (const p of ring) {
      // 法向 x 分量 ≈ 8e-4 × 深 24m ≈ 0.02m 的横向漂移，容差给到 11.1
      expect(Math.abs(p[0] - plaza.portal[0])).toBeLessThanOrEqual(11.1);
    }
    // 跨过车道后还有对面人行道
    expect(plaza.sidewalk).not.toBeNull();
    expect(plaza.bollards).toHaveLength(4);
    expect(plaza.planters).toHaveLength(2);
    // 铺装环扁平表 = 广场 + 人行道
    expect(civicEntrancePaving(futian)).toHaveLength(2);
  });

  it('门前禁停矩形盖住正门轴线上的路边停车，不误伤远处', () => {
    const rects = civicFrontageKeepClear(futian);
    expect(rects.length).toBeGreaterThan(0);
    const clear = (x: number, z: number) => rects.some(area => inRect(x, z, area.rect));
    // 实测的两台正对门轴停车（z≈-807.6）
    expect(clear(95.8, -807.6)).toBe(true);
    expect(clear(102.8, -807.6)).toBe(true);
    // 远离地标的同一条路
    expect(clear(400, -807.6)).toBe(false);
    expect(clear(100.6, -900)).toBe(false);
  });

  it('合成城：最近车行道 30m、宽 10m → 广场深 24.8m，斑马线落在路中心', () => {
    const plazas = civicEntrancePlazas(synthetic());
    expect(plazas).toHaveLength(1);
    const plaza = plazas[0]!;
    expect(plaza.portal).toEqual([0, 0]);
    expect(plaza.normal).toEqual([1, 0]);
    expect(plaza.crossing.center[0]).toBeCloseTo(30, 6);
    expect(plaza.crossing.halfAlong).toBeCloseTo(4.4, 6);
    const depth = Math.max(...plaza.rings[0]!.map(p => p[0]));
    expect(depth).toBeCloseTo(24.8, 6);
    // 人行道从路对面 5m 外开始
    const sidewalkMinX = Math.min(...plaza.sidewalk![0]!.map(p => p[0]));
    expect(sidewalkMinX).toBeCloseTo(35.6, 6);
    // 楼高/用途不满足就跳过：mall 与 30m 楼都不算
    expect(civicEntrancePlazas(synthetic(), { kinds: ['mall'] })).toHaveLength(0);
    expect(civicEntrancePlazas(synthetic(), { minBuildingHeight: 80 })).toHaveLength(0);
  });

  it('没有 interiors 的场景返回空（南山/宝安零影响）', () => {
    const empty = { roads: futian.roads, buildings: futian.buildings };
    expect(civicEntrancePlazas(empty)).toEqual([]);
    expect(civicEntrancePaving(empty)).toEqual([]);
  });

  it('确定性：同输入两次逐字段一致', () => {
    expect(civicEntrancePlazas(futian)).toEqual(civicEntrancePlazas(futian));
    expect(civicFrontageKeepClear(futian)).toEqual(civicFrontageKeepClear(futian));
  });
});
