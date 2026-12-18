import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseHudData } from './hud';
import { projectToMap, roadNear, yawFromDirection } from './minimap';
import { HUD_CSS } from './tokens';
import { nearestPoi } from '../poi';

const hud = () => parseHudData(JSON.parse(readFileSync(new URL('../../../assets/city/baoan-pilot/hud.json', import.meta.url), 'utf8')));

describe('小地图投影（朝向向上）', () => {
  it('yaw=0 时朝 -Z 看：正前方在上，+X 在右', () => {
    expect(yawFromDirection(0, -1)).toBeCloseTo(0);
    const [fx, fy] = projectToMap(0, -10, 0, 0, 0, 1, 100);
    expect(fx).toBeCloseTo(100); expect(fy).toBeCloseTo(90);
    const [rx, ry] = projectToMap(10, 0, 0, 0, 0, 1, 100);
    expect(rx).toBeCloseTo(110); expect(ry).toBeCloseTo(100);
  });

  it('转身后，前方的点依然在上方', () => {
    for (const [dx, dz] of [[1, 0], [0, 1], [-0.6, 0.8]] as const) {
      const yaw = yawFromDirection(dx, dz);
      const [px, py] = projectToMap(dx * 50, dz * 50, 0, 0, yaw, 1, 100);
      expect(px).toBeCloseTo(100); expect(py).toBeCloseTo(50);
    }
  });
});

describe('小地图粗筛', () => {
  it('从远处伸到脚下的长路不被丢掉（Codex 指出的 (1226,-148)→(1409,1416)）', () => {
    const road = [14, 1226.1, -147.8, 1409.1, 1415.9];
    expect(roadNear(road, 1409.1, 1415.9, 675)).toBe(true);
    expect(roadNear(road, -1400, -1400, 675)).toBe(false);
  });
});

describe('宝安 HUD 数据', () => {
  it('能解析：片区名、路网、水面、4 个互动点', () => {
    const data = hud();
    expect(data.region.zh).toBe('宝安中心区');
    expect(data.map.roads.length).toBeGreaterThan(1000);
    expect(data.map.water.length).toBeGreaterThan(0);
    expect(data.pois.map(p => p.id)).toEqual(['bay-light', 'happy-harbour', 'sunset-point', 'task-board']);
    for (const road of data.map.roads) expect((road.length - 1) % 2).toBe(0);
  });

  it('出生点旁边就能触发委托板，摩天轮在原点附近', () => {
    const data = hud();
    const board = data.pois.find(p => p.id === 'task-board')!;
    expect(nearestPoi(data.pois, board.position[0], board.position[2])?.id).toBe('task-board');
    expect(nearestPoi(data.pois, 0, 0)?.id).toBe('bay-light');
    expect(nearestPoi(data.pois, 2000, 2000)).toBeNull();
  });

  it('坏数据报错而不是静默', () => {
    expect(() => parseHudData({ region: { zh: 'x', en: 'y' }, map: { roads: [[1, 'a']], water: [] } })).toThrow();
    expect(() => parseHudData({ map: { roads: [], water: [] } })).toThrow();
  });
});

describe('HUD 样式', () => {
  it('Token 齐全，键位提示不占用调试键', () => {
    for (const token of ['--ba-sea', '--ba-signal', '--ba-bougain', '--ba-z-card', 'prefers-reduced-motion']) {
      expect(HUD_CSS).toContain(token);
    }
  });
});
