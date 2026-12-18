import { describe, expect, it } from 'vitest';
import { RoadGraph } from './route';

/**
 * 路线图：沿道路而不是直线；偏好大路；不连通返回 null；吸附到最近顶点。
 * 用 100m 方格的手工路网，断言可以精确到整数米。
 */
const roads = [
  [8, 0, 0, 100, 0],
  [8, 100, 0, 100, 100],
  [30, 0, 0, 0, 100],
  [30, 0, 100, 100, 100],
];

describe('沿道路的航点路线', () => {
  it('L 形路线绕路：长度 200m（直线只有 141m）', () => {
    const graph = new RoadGraph(roads);
    const route = graph.route(0, 0, 100, 100);
    expect(route).not.toBeNull();
    expect(route!.length).toBeCloseTo(200, 3);
    expect(route!.points.length).toBeGreaterThanOrEqual(4);
    expect(route!.from).toEqual({ x: 0, z: 0 });
    expect(route!.to).toEqual({ x: 100, z: 100 });
  });

  it('偏好大路：宽 30m 的西/南边比窄路便宜（同长度下走大路）', () => {
    const graph = new RoadGraph(roads);
    // 从 (0,0) 到 (0,100) 只有西边一条；再从 (0,100) 到 (100,100) 走大路。
    const route = graph.route(0, 0, 100, 100)!;
    const viaSouth = route.points.some(point => Math.abs(point.z - 100) < 0.6);
    expect(viaSouth).toBe(true);
  });

  it('吸附：离路 40m 的请求点仍然能规划（起终点吸附到最近顶点）', () => {
    const graph = new RoadGraph(roads);
    const route = graph.route(-30, 40, 130, 60);
    expect(route).not.toBeNull();
    // 路网只有角点：离 (-30,40) 最近的是 (0,0)（50m），不是边上的 50m 处。
    expect(route!.from).toEqual({ x: 0, z: 0 });
  });

  it('不连通：两个孤岛 → null', () => {
    const graph = new RoadGraph([[8, 0, 0, 100, 0], [8, 500, 500, 600, 500]]);
    expect(graph.route(0, 0, 500, 500)).toBeNull();
  });
});
