import { describe, expect, it } from 'vitest';
import {
  FOLLOW_ARRIVE, FOLLOW_GAP_BELOW_ONBOARDING, followTopBelow, IMMINENT_METERS, nextTurn, TURN_THRESHOLD_DEG, WALK_SPEED,
} from './follow';

/**
 * 导航跟随态的纯几何层：下一个转角 / 左右 / 剩余距离。
 *
 * 左右口径：俯视 x 东、z 南（手机地图画布 y 向下），叉积 > 0 = 顺时针 = 右手边。
 * 下面每个用例都按"玩家面朝行进方向，抬手是哪边"写清楚，防止正负号某天被"修"反。
 */

const L_RIGHT = [
  { x: 0, z: 0 }, { x: 100, z: 0 }, { x: 100, z: 100 },
] as const; // 东 → 南：面朝东时南在右手边
const L_LEFT = [
  { x: 0, z: 0 }, { x: 100, z: 0 }, { x: 100, z: -100 },
] as const; // 东 → 北：面朝东时北在左手边

describe('nextTurn（下一个转角）', () => {
  it('直线没有转角：straight，距离 = 剩余', () => {
    const t = nextTurn([{ x: 0, z: 0 }, { x: 100, z: 0 }], { x: 30, z: 0 });
    expect(t.dir).toBe('straight');
    expect(t.distance).toBeCloseTo(70, 6);
    expect(t.remaining).toBeCloseTo(70, 6);
  });

  it('L 形：面朝东向南拐 = 右转，转角距离 50、剩余 150', () => {
    const t = nextTurn(L_RIGHT, { x: 50, z: 0 });
    expect(t.dir).toBe('right');
    expect(t.distance).toBeCloseTo(50, 6);
    expect(t.remaining).toBeCloseTo(150, 6);
  });

  it('镜像 L：面朝东向北拐 = 左转', () => {
    const t = nextTurn(L_LEFT, { x: 50, z: 0 });
    expect(t.dir).toBe('left');
    expect(t.distance).toBeCloseTo(50, 6);
  });

  it('刚过一个拐角：只报下一个（已过去的转角不算）', () => {
    // 东 → 南 → 东。站在第二段上（x=100, z=30），面朝南；下一个拐角 (100,100) 往东 = 左手边。
    const route = [{ x: 0, z: 0 }, { x: 100, z: 0 }, { x: 100, z: 100 }, { x: 200, z: 100 }];
    const t = nextTurn(route, { x: 100, z: 30 });
    expect(t.dir).toBe('left');
    expect(t.distance).toBeCloseTo(70, 6);
    expect(t.remaining).toBeCloseTo(170, 6);
  });

  it('多段路线：剩余距离是沿线累加（不是直线距离）', () => {
    const route = [
      { x: 0, z: 0 }, { x: 100, z: 0 }, { x: 100, z: 100 }, { x: 0, z: 100 },
    ] as const;
    const t = nextTurn(route, { x: 50, z: 0 });
    expect(t.dir).toBe('right');
    expect(t.distance).toBeCloseTo(50, 6);
    expect(t.remaining).toBeCloseTo(250, 6);
    // 直线距离只有 111.8m，沿线是 250m —— 时间估算必须用后者。
    expect(t.remaining).not.toBeCloseTo(Math.hypot(50, 100), 1);
  });

  it('在最后一段上：没有下一个角就 straight，distance = remaining', () => {
    const route = [
      { x: 0, z: 0 }, { x: 100, z: 0 }, { x: 100, z: 100 }, { x: 0, z: 100 },
    ] as const;
    const t = nextTurn(route, { x: 50, z: 100 });
    expect(t.dir).toBe('straight');
    expect(t.remaining).toBeCloseTo(50, 6);
    expect(t.distance).toBeCloseTo(50, 6);
  });

  it('小于阈值的斜折角不算转角（默认 35°）', () => {
    // 东 → 东偏南 5.7°：道路抽稀的抖动不该让提示条喊"右转"。
    const route = [{ x: 0, z: 0 }, { x: 100, z: 0 }, { x: 200, z: 10 }] as const;
    const t = nextTurn(route, { x: 10, z: 0 });
    expect(t.dir).toBe('straight');
    expect(t.remaining).toBeCloseTo(90 + Math.hypot(100, 10), 6);
  });

  it('阈值可调：21.8° 的折角在 threshold=20 时算右转', () => {
    // 东 → 东偏南 21.8°（第二段方向 100,40）
    const route = [{ x: 0, z: 0 }, { x: 100, z: 0 }, { x: 200, z: 40 }] as const;
    const deg = (Math.atan2(40, 100) * 180) / Math.PI;
    expect(deg).toBeGreaterThan(20);
    expect(deg).toBeLessThan(TURN_THRESHOLD_DEG);
    expect(nextTurn(route, { x: 10, z: 0 }).dir).toBe('straight');
    const t = nextTurn(route, { x: 10, z: 0 }, 20);
    expect(t.dir).toBe('right');
    expect(t.distance).toBeCloseTo(90, 6);
  });

  it('玩家不在路线上：先投影再算（横向偏移 10m 不影响转角距离）', () => {
    const t = nextTurn(L_RIGHT, { x: 50, z: 10 });
    expect(t.dir).toBe('right');
    expect(t.distance).toBeCloseTo(50, 6);
    expect(t.remaining).toBeCloseTo(150, 6);
  });

  it('玩家越过终点：剩余 0、直行（夹到终点）', () => {
    const t = nextTurn([{ x: 0, z: 0 }, { x: 100, z: 0 }], { x: 150, z: 20 });
    expect(t.dir).toBe('straight');
    expect(t.remaining).toBeCloseTo(0, 6);
    expect(t.distance).toBeCloseTo(0, 6);
  });

  it('重复点不制造假转角', () => {
    const route = [{ x: 0, z: 0 }, { x: 50, z: 0 }, { x: 50, z: 0 }, { x: 100, z: 0 }];
    const t = nextTurn(route, { x: 10, z: 0 });
    expect(t.dir).toBe('straight');
    expect(t.remaining).toBeCloseTo(90, 6);
  });

  it('空路线 / 单点：全零', () => {
    expect(nextTurn([], { x: 0, z: 0 })).toEqual({ distance: 0, dir: 'straight', remaining: 0, imminent: false });
    expect(nextTurn([{ x: 1, z: 2 }], { x: 0, z: 0 })).toEqual({ distance: 0, dir: 'straight', remaining: 0, imminent: false });
  });
});

describe('nextTurn.imminent（马上拐）', () => {
  it('离转角 15 米：imminent=true', () => {
    const t = nextTurn(L_RIGHT, { x: 85, z: 0 });
    expect(t.dir).toBe('right');
    expect(t.distance).toBeCloseTo(15, 6);
    expect(t.imminent).toBe(true);
  });

  it('离转角 30 米：imminent=false', () => {
    const t = nextTurn(L_RIGHT, { x: 70, z: 0 });
    expect(t.distance).toBeCloseTo(30, 6);
    expect(t.imminent).toBe(false);
  });

  it('恰好 20 米（边界）：imminent=true', () => {
    expect(nextTurn(L_RIGHT, { x: 80, z: 0 }).imminent).toBe(true);
  });

  it('直线没有转角：imminent=false', () => {
    expect(nextTurn([{ x: 0, z: 0 }, { x: 100, z: 0 }], { x: 95, z: 0 }).imminent).toBe(false);
  });

  it('旧字段不变：distance / dir / remaining 与阈值语义一致', () => {
    const t = nextTurn(L_RIGHT, { x: 50, z: 0 });
    expect(t).toMatchObject({ dir: 'right', distance: expect.any(Number), remaining: expect.any(Number) });
    expect(IMMINENT_METERS).toBe(20);
  });
});

describe('followTopBelow（引导卡片避让）', () => {
  it('没有引导卡片：返回空串，走 CSS 默认 18px', () => {
    expect(followTopBelow(null)).toBe('');
    expect(followTopBelow(Number.NaN)).toBe('');
  });

  it('引导卡片底边 + 12px，按实测高度算（不再写死 86px）', () => {
    expect(FOLLOW_GAP_BELOW_ONBOARDING).toBe(12);
    expect(followTopBelow(74)).toBe('86px');
    expect(followTopBelow(96)).toBe('108px');
    // 卡片高度随步骤变：小数像素向上取整，避免和卡片底边叠 1px。
    expect(followTopBelow(80.4)).toBe('93px');
  });
});

describe('口径常量', () => {
  it('到达半径与步行速度（UI 的"5 分钟"= 剩余 / 1.35 / 60）', () => {
    expect(FOLLOW_ARRIVE).toBe(12);
    expect(WALK_SPEED).toBe(1.35);
    expect(Math.round(420 / (WALK_SPEED * 60))).toBe(5);
  });
});