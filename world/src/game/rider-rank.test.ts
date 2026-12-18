import { describe, expect, it } from 'vitest';
import { GAME_WEEK_REAL_SECONDS } from './delivery';
import {
  RIDER_STAGE, applyDelivery, averageRating, canManuallyRide, commissionIncome,
  consecutivePunctualWeeks, emptyRider, riderStage, weekIndexOf, weekPunctuality,
  type RiderProgress,
} from './rider-rank';

/** 在第 week 周塞 count 单：stars 固定、onTime 前 onTimeCount 单准时。 */
function addWeek(
  progress: RiderProgress,
  week: number,
  count: number,
  stars: number,
  onTimeCount: number,
): RiderProgress {
  let next = progress;
  const at = week * GAME_WEEK_REAL_SECONDS + 10;
  for (let index = 0; index < count; index += 1) {
    next = applyDelivery(next, { stars, onTime: index < onTimeCount, atSeconds: at });
  }
  return next;
}

describe('周口径与累计（T-136）', () => {
  it('门槛常量就是设计 §4A 的数字', () => {
    expect(RIDER_STAGE).toEqual({
      skilledOrders: 30, skilledRating: 4.2, managerOrders: 100,
      weeklyPunctuality: 0.9, managerConsecutiveWeeks: 2,
    });
    expect(GAME_WEEK_REAL_SECONDS).toBe(112 * 60);
  });

  it('一周 = 112 现实分钟（6720s）切周，边界与负时间', () => {
    expect(weekIndexOf(0)).toBe(0);
    expect(weekIndexOf(GAME_WEEK_REAL_SECONDS - 1)).toBe(0);
    expect(weekIndexOf(GAME_WEEK_REAL_SECONDS)).toBe(1);
    expect(weekIndexOf(GAME_WEEK_REAL_SECONDS * 2 - 1)).toBe(1);
    expect(weekIndexOf(-5)).toBe(0);
  });

  it('累计是纯函数：不改入参，空进度平均星级为 null', () => {
    const base = emptyRider();
    const next = applyDelivery(base, { stars: 4.5, onTime: true, atSeconds: 0 });
    expect(base).toEqual({ totalOrders: 0, starSum: 0, weeks: {} });
    expect(next.totalOrders).toBe(1);
    expect(averageRating(base)).toBeNull();
    expect(averageRating(next)).toBe(4.5);
  });
});

describe('熟手：30 单且星级 ≥4.2（T-136）', () => {
  it('29 单不够；30 单但星级 4.0 也不够', () => {
    const twentyNine = addWeek(emptyRider(), 0, 29, 5, 29);
    expect(riderStage(twentyNine).stage).toBe('novice');
    expect(riderStage(twentyNine).checks.skilledOrders).toBe(false);

    const thirtyFour = addWeek(emptyRider(), 0, 30, 4, 30);
    const result = riderStage(thirtyFour);
    expect(result.stage).toBe('novice');
    expect(result.checks.skilledOrders).toBe(true);
    expect(result.checks.skilledRating).toBe(false);
  });

  it('30 单平均星级恰好 4.2 算熟手（等号通过）', () => {
    // 24×4.5 + 6×3 = 126 → 126/30 = 4.2
    let progress = addWeek(emptyRider(), 0, 24, 4.5, 24);
    progress = addWeek(progress, 0, 6, 3, 6);
    const result = riderStage(progress);
    expect(result.rating).toBeCloseTo(4.2, 10);
    expect(result.stage).toBe('skilled');
  });

  it('星级 4.0 不到 4.2 仍是新手', () => {
    const progress = addWeek(emptyRider(), 0, 30, 4.0, 30);
    const result = riderStage(progress);
    expect(result.rating).toBe(4);
    expect(result.stage).toBe('novice');
  });
});

describe('准时率统计（T-136）', () => {
  it('某周准时率 = 准时单 / 总单；空周为 null', () => {
    const progress = addWeek(emptyRider(), 0, 10, 5, 9);
    expect(weekPunctuality(progress, 0)).toBeCloseTo(0.9, 10);
    expect(weekPunctuality(progress, 1)).toBeNull();
  });

  it('连续周计数：9/10=90% 达标，8/9≈88.9% 断档', () => {
    let progress = addWeek(emptyRider(), 0, 9, 5, 8); // 88.9%
    progress = addWeek(progress, 1, 10, 5, 10);
    expect(consecutivePunctualWeeks(progress)).toBe(1); // 只有第 1 周达标
    const borderline = addWeek(emptyRider(), 0, 10, 5, 9); // 恰好 90%
    expect(consecutivePunctualWeeks(borderline)).toBe(1);
  });

  it('中间空一周会断档（空周不算准时）', () => {
    let progress = addWeek(emptyRider(), 0, 10, 5, 10);
    progress = addWeek(progress, 2, 10, 5, 10);
    expect(consecutivePunctualWeeks(progress)).toBe(1);
  });
});

describe('站长：100 单 + 连续 2 周准时 ≥90%（T-136）', () => {
  it('99 单（星级 4.5）只能是熟手', () => {
    const progress = addWeek(emptyRider(), 0, 99, 4.5, 99);
    const result = riderStage(progress);
    expect(result.stage).toBe('skilled');
    expect(result.checks.managerOrders).toBe(false);
  });

  it('100 单 + 连续两周 90% → 站长；少一周就退回熟手', () => {
    let manager = addWeek(emptyRider(), 0, 40, 4.5, 36); // 90%
    manager = addWeek(manager, 1, 40, 4.5, 36); // 90%
    manager = addWeek(manager, 2, 20, 4.5, 19); // 95%
    const reached = riderStage(manager);
    expect(reached.punctualWeeks).toBe(3);
    expect(reached.stage).toBe('manager');

    // 去掉第 1 周准时（改 80%）：最新周 95% + 第 1 周 80% 断档 → 只有 1 周
    let broken = addWeek(emptyRider(), 0, 40, 4.5, 36);
    broken = addWeek(broken, 1, 40, 4.5, 32); // 80%
    broken = addWeek(broken, 2, 20, 4.5, 19);
    const result = riderStage(broken);
    expect(result.punctualWeeks).toBe(1);
    expect(result.stage).toBe('skilled');
  });

  it('站长仍可手动跑；抽成按调用方给的单均抽成计', () => {
    expect(canManuallyRide('manager')).toBe(true);
    expect(canManuallyRide('novice')).toBe(true);
    expect(commissionIncome(100, 0.5)).toBe(50);
    expect(commissionIncome(3, 0.25)).toBe(1); // 0.75 → 四舍五入到 0.5 元
    expect(commissionIncome(0, 1)).toBe(0);
    expect(commissionIncome(10, 0)).toBe(0);
  });
});
