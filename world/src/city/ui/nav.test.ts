import { describe, expect, it } from 'vitest';
import { parseCityData } from '../data';
import { mapOriginOf, navMapFromData, navMapLength, parseNavMap, RADAR_IDLE_MS, radarVisible } from './nav';

/**
 * 雷达地图的纯数据层：预烘 JSON 的解析、从 CityData 回退、坐标口径。
 * 绘制（canvas）不进单测；投影正确性由 `scripts/verify/verify-nav-hud.py` 的点击断言覆盖。
 */
const fixture = parseCityData({
  version: 1, name: 'nav-fixture', origin: [113.945, 22.532],
  bounds: [-400, -300, 600, 500], spawn: [0, 0.12, 0],
  buildings: [{
    id: 'way/1', name: '测试塔', height: 180, heightSource: 'estimate',
    rings: [[[-20, -20], [20, -20], [20, 20], [-20, 20]]],
  }, {
    id: 'way/2', height: 12, heightSource: 'estimate',
    rings: [[[-60, -60], [-40, -60], [-40, -40], [-60, -40]]],
  }],
  roads: [{ id: 'way/3', width: 12, walkway: false, points: [[-200, 0], [200, 0]] }],
  street: { pavingHeight: 0.12, paving: [], placements: [] },
  attribution: [{ label: 'fixture · CC0', url: 'https://example.com/fixture' }],
});

describe('导航雷达地图', () => {
  it('从 CityData 回退：只收 ≥20m 的楼、roads 抽稀、地标取 ≥150m 的具名楼', () => {
    const map = navMapFromData(fixture);
    expect(map.roads.length).toBe(1);
    expect(map.roads[0]![0]).toBe(12);
    expect(map.buildings.length).toBe(1);
    expect(map.buildings[0]!.h).toBe(180);
    expect(map.landmarks).toEqual([{ name: '测试塔', x: 0, z: 0 }]);
    expect(navMapLength(map)).toBeGreaterThanOrEqual(3);
  });

  it('预烘 JSON 解析：缺字段退回空数组，bounds 必须四个数字', () => {
    const map = parseNavMap({ bounds: [-1, -1, 1, 1] });
    expect(map.roads).toEqual([]);
    expect(map.buildings).toEqual([]);
    expect(() => parseNavMap({ roads: [] })).toThrow();
  });

  it('位图坐标口径与 bounds 一致（minX/minZ + 像素/米）', () => {
    const origin = mapOriginOf({ bounds: [-400, -300, 600, 500], roads: [], water: [], buildings: [], landmarks: [] });
    expect(origin.minX).toBe(-400);
    expect(origin.minZ).toBe(-300);
    expect(origin.mPerPx).toBeCloseTo(1000 / 2048, 6);
  });
});

describe('radarVisible（雷达显示策略；圆盘默认只在 ?debug=1 出现）', () => {
  const base = { waypoint: false, lastMove: 0, revealUntil: 0 };
  it('always 永远显示；off 只在临时显示期间；dynamic 静止 4s 隐藏、有航点常显', () => {
    expect(radarVisible('always', 1e9, base)).toBe(true);
    expect(radarVisible('off', 1000, base)).toBe(false);
    expect(radarVisible('dynamic', RADAR_IDLE_MS + 1, base)).toBe(false);
    expect(radarVisible('dynamic', 1e9, { ...base, waypoint: true })).toBe(true);
  });
});
