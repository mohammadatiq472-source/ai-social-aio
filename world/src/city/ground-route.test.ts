import { describe, expect, it } from 'vitest';
import { clampStep, GROUND_ROUTE, resampleAhead, ribbon } from './ground-route';

describe('地面导航线：重采样', () => {
  const L = [{ x: 0, z: 0 }, { x: 100, z: 0 }, { x: 100, z: 100 }];

  it('从玩家在路线上的投影开始，走过的部分不画', () => {
    const pts = resampleAhead(L, { x: 40, z: 3 }, 2, 500);
    expect(pts[0]).toEqual({ x: 40, z: 0 });
    expect(pts.every(p => !(p.z === 0 && p.x < 40))).toBe(true);
  });

  it('等距采样、拐角连续、画到终点', () => {
    const pts = resampleAhead(L, { x: 90, z: 0 }, 2, 500);
    for (let i = 1; i < pts.length - 1; i++) {
      expect(Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.z - pts[i - 1]!.z)).toBeLessThanOrEqual(2 + 1e-6);
    }
    expect(pts.at(-1)).toEqual({ x: 100, z: 100 });
    expect(pts.some(p => p.x === 100 && p.z > 0 && p.z < 100)).toBe(true);
  });

  it('只铺前方 maxAhead 米', () => {
    const pts = resampleAhead(L, { x: 0, z: 0 }, 2, 30);
    let len = 0;
    for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.z - pts[i - 1]!.z);
    expect(len).toBeLessThanOrEqual(30 + 1e-6);
    expect(len).toBeGreaterThan(27);
  });

  it('少于两个点返回空', () => {
    expect(resampleAhead([{ x: 0, z: 0 }], { x: 0, z: 0 }, 2, 10)).toEqual([]);
  });
});

describe('地面导航线：带子', () => {
  it('每点左右两顶点、宽度正确、uv.v 沿长度递增', () => {
    const r = ribbon([{ x: 0, y: 1, z: 0 }, { x: 0, y: 1, z: 3 }, { x: 0, y: 1, z: 6 }], 1.6, 3);
    expect(r.positions.length).toBe(3 * 2 * 3);
    expect(r.indices.length).toBe(2 * 6);
    const w = Math.hypot(r.positions[0]! - r.positions[3]!, r.positions[2]! - r.positions[5]!);
    expect(w).toBeCloseTo(1.6, 6);
    expect(r.positions[1]).toBe(1);
    expect([r.uvs[1], r.uvs[5], r.uvs[9]]).toEqual([0, 1, 2]);
    expect(r.length).toBeCloseTo(6, 6);
  });
});

describe('地面导航线：高度钳制（T-027 贴墙）', () => {
  const L = [{ x: 0, z: 0 }, { x: 100, z: 0 }];
  const flatPoints = resampleAhead(L, { x: 0, z: 0 }, 2, 40);

  it('射线打到楼顶（某点 40m）→ 丢弃该次命中，改用前一点高度', () => {
    const ys = flatPoints.map((_, i) => (i === 8 ? 40 : 0));
    // 模拟 rebuild：起点高度取玩家脚下 0
    const clamped = clampStep(ys, 0, 0, GROUND_ROUTE.maxStep);
    const center = clamped.map(y => y + GROUND_ROUTE.lift);
    expect(Math.max(...center)).toBeLessThanOrEqual(0 + GROUND_ROUTE.lift + 1e-9);
    expect(clamped[8]).toBe(0);
    // 之后正常点恢复原样
    expect(clamped[9]).toBe(0);
  });

  it('沿墙连续多点打楼：线保持前一点高度，不会台阶式爬升', () => {
    const ys = flatPoints.map((_, i) => (i >= 8 && i <= 20 ? 40 : 0));
    const clamped = clampStep(ys, 0, 0, GROUND_ROUTE.maxStep);
    expect(Math.max(...clamped)).toBe(0);
  });

  it('个别点小跳（+1.4）仍被接受，只有超过 maxStep 才丢弃', () => {
    expect(clampStep([1.4], 0, 0, 1.5)).toEqual([1.4]);
    expect(clampStep([1.6], 0, 0, 1.5)).toEqual([0]);
  });

  it('正常缓坡每步 +0.3 不被截断', () => {
    const ys = flatPoints.map((_, i) => i * 0.3);
    const clamped = clampStep(ys, 0, 0, GROUND_ROUTE.maxStep);
    expect(clamped).toEqual(ys);
  });

  it('下坡不设限（-40m 也照原样）', () => {
    const ys = [0, -5, -40, -41];
    expect(clampStep(ys, 0, 0, GROUND_ROUTE.maxStep)).toEqual(ys);
  });

  it('打不到地面（null）用兜底高度，且同样受钳制', () => {
    expect(clampStep([null, null], 0, 0.5, GROUND_ROUTE.maxStep)).toEqual([0.5, 0.5]);
    // 兜底高度本身跳高：沿用前一点高度
    expect(clampStep([null], 0, 40, GROUND_ROUTE.maxStep)).toEqual([0]);
  });

  it('第一个点参考玩家脚下高度：脚下正对楼时不整条线抬高', () => {
    expect(clampStep([40, 40], 0.2, 0, GROUND_ROUTE.maxStep)).toEqual([0.2, 0.2]);
  });
});
