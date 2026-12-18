import { describe, expect, it } from 'vitest';
import { DELIVERY_BUFFER_SECONDS, DELIVERY_SPEED_MPS, PICKUP_SECONDS, type DeliveryOrder } from './delivery';
import {
  DOUBLE_ORDER,
  OFF_ROUTE_TOLERANCE_M,
  PRESSURE,
  billableKm,
  combinedTiming,
  environmentFromLighting,
  pairingPlan,
  pressuredDeadline,
  pressuredQuote,
  pressureFromEnvironment,
  resumeAfterReload,
  violationIncomeBonus,
} from './delivery-pressure';

function makeOrder(
  merchantX: number,
  merchantZ: number,
  addressX: number,
  addressZ: number,
  routeKm = 1,
  floor = 10,
): DeliveryOrder {
  return {
    orderNo: 'SZ-TEST-O',
    merchant: { id: 'shop/a', name: '店 A', buildingId: 'b1', x: merchantX, z: merchantZ },
    address: {
      buildingId: 'b2', name: '测试楼', kind: 'office', category: 'office',
      floor, floors: 30, x: addressX, z: addressZ,
    },
    routeKm,
    deadlineSeconds: 360,
    expectedIncome: 0,
  };
}

describe('暴雨 / 晚高峰系数（T-132）', () => {
  it('系数与加价就是设计 §3 写的那几个数', () => {
    expect(PRESSURE.rainDrivingFactor).toBe(1.15);
    expect(PRESSURE.rainIncomeBonus).toBe(2);
    expect(PRESSURE.peakDeadlineFactor).toBe(1.2);
    expect(PRESSURE.peakIncomeBonus).toBe(1);
    expect(DOUBLE_ORDER).toMatchObject({ maxOrders: 2, pickupGapM: 120, dropGapM: 300, maxDetourM: 350, incomeFactor: 0.9 });
    expect(OFF_ROUTE_TOLERANCE_M).toBe(40);
  });

  it('暴雨只放大行驶段：多出来的秒数 = 0.15 × 行驶段', () => {
    const routeKm = 2;
    const driving = routeKm * 1000 / DELIVERY_SPEED_MPS;
    const dry = pressuredDeadline(routeKm, 0, {});
    const rainy = pressuredDeadline(routeKm, 0, { rain: true });
    expect(rainy - dry).toBeGreaterThanOrEqual(Math.floor(PRESSURE.rainDrivingFactor * driving - driving) - 1);
    expect(rainy - dry).toBeLessThanOrEqual(Math.ceil(PRESSURE.rainDrivingFactor * driving - driving) + 1);
  });

  it('晚高峰整体 ×1.2（取整误差 ±1s）', () => {
    const routeKm = 2;
    const base = routeKm * 1000 / DELIVERY_SPEED_MPS + PICKUP_SECONDS + DELIVERY_BUFFER_SECONDS;
    const peak = pressuredDeadline(routeKm, 0, { peak: true });
    expect(Math.abs(peak - base * PRESSURE.peakDeadlineFactor)).toBeLessThanOrEqual(1);
  });

  it('暴雨 +2 元、晚高峰 +1 元、叠加 +3 元；楼层/里程照 D1 口径', () => {
    const order = makeOrder(0, 0, 100, 0, 2, 10);
    const base = pressuredQuote(order, {});
    expect(base).toBe(10.5); // 6 + 0.8×2 + 10×0.3 = 10.6 → 四舍五入到 0.5
    expect(pressuredQuote(order, { rain: true }) - base).toBe(PRESSURE.rainIncomeBonus);
    expect(pressuredQuote(order, { peak: true }) - base).toBe(PRESSURE.peakIncomeBonus);
    expect(pressuredQuote(order, { rain: true, peak: true }) - base).toBe(PRESSURE.rainIncomeBonus + PRESSURE.peakIncomeBonus);
  });

  it('环境映射：storm 算暴雨、dusk 算晚高峰、day 两个都不是', () => {
    expect(environmentFromLighting('storm', { rain: 1 })).toEqual({ rain: true, peak: false });
    expect(environmentFromLighting('dusk', { rain: 0 })).toEqual({ rain: false, peak: true });
    expect(environmentFromLighting('day', {})).toEqual({ rain: false, peak: false });
    expect(pressureFromEnvironment({ rain: true, peak: true })).toEqual({ rain: true, peak: true });
  });
});

describe('顺路双单（T-132）', () => {
  it('取餐 ≤120m、收货 ≤300m、绕路 ≤350m 才成立；边界包含等号', () => {
    const first = makeOrder(0, 0, 1000, 0);
    const ok = makeOrder(120, 0, 1300, 0);
    const okPlan = pairingPlan(first, ok, { detourM: 350 });
    expect(okPlan).toMatchObject({ ok: true, pickupGapM: 120, dropGapM: 300, detourM: 350, reasons: [] });

    const farPickup = makeOrder(120.5, 0, 1300, 0);
    expect(pairingPlan(first, farPickup, { detourM: 350 }).reasons).toContain('pickup');

    const farDrop = makeOrder(120, 0, 1300.5, 0);
    expect(pairingPlan(first, farDrop, { detourM: 350 }).reasons).toContain('drop');

    expect(pairingPlan(first, ok, { detourM: 350.5 }).reasons).toContain('detour');
  });

  it('最多 2 单：已经在手上 2 单就不能再拼', () => {
    const first = makeOrder(0, 0, 1000, 0);
    const second = makeOrder(50, 0, 1050, 0);
    expect(pairingPlan(first, second, { currentCount: 2 }).reasons).toContain('orders');
    expect(pairingPlan(first, second, { currentCount: 1 }).ok).toBe(true);
  });

  it('合并且一次计时：里程相加、两次取餐、单份缓冲，收入各 90%', () => {
    const first = makeOrder(0, 0, 1000, 0, 1);
    const second = makeOrder(100, 0, 1100, 0, 1);
    const dry = combinedTiming(first, second, {}, { entryFirst: 20, entrySecond: 6 });
    const expectedDriving = 2.1 * 1000 / DELIVERY_SPEED_MPS;
    expect(dry.routeKm).toBeCloseTo(2.1, 6);
    expect(dry.deadlineSeconds).toBe(Math.round(expectedDriving + PICKUP_SECONDS * 2 + 26 + DELIVERY_BUFFER_SECONDS));
    expect(dry.incomeFactor).toBe(0.9);
    const peak = combinedTiming(first, second, { peak: true }, { entryFirst: 20, entrySecond: 6 });
    expect(peak.deadlineSeconds).toBe(Math.round((expectedDriving + PICKUP_SECONDS * 2 + 26 + DELIVERY_BUFFER_SECONDS) * 1.2));
    const rain = combinedTiming(first, second, { rain: true }, { entryFirst: 20, entrySecond: 6 });
    const rainyDriving = 2.1 * 1000 / DELIVERY_SPEED_MPS * 1.15;
    expect(rain.deadlineSeconds).toBe(Math.round(rainyDriving + PICKUP_SECONDS * 2 + 26 + DELIVERY_BUFFER_SECONDS));
  });
});

describe('不奖励违规 + 断线不退钱（T-132）', () => {
  it('只有路线内里程算钱，偏离路线的额外里程一律不计收入', () => {
    expect(billableKm(2, 3)).toBe(2);
    expect(billableKm(2, 1.5)).toBe(1.5);
    expect(billableKm(2, 0)).toBe(0);
    expect(billableKm(2, -1)).toBe(0);
  });

  it('闯红灯 / 逆行 / 穿人行道加成恒为 0（没有多赚的路径）', () => {
    expect(violationIncomeBonus('redLight')).toBe(0);
    expect(violationIncomeBonus('wrongWay')).toBe(0);
    expect(violationIncomeBonus('sidewalk')).toBe(0);
  });

  it('刷新 / 断线：时间照走、deadline 不重置、不退钱', () => {
    const order = makeOrder(0, 0, 1000, 0, 2, 10); // deadline 360
    const acceptedAt = 1000;
    const resumed = resumeAfterReload(order, acceptedAt, 1100);
    expect(resumed).toEqual({
      elapsedSeconds: 100, remainingSeconds: 260, lateSeconds: 0,
      timedOut: false, failed: false, refunded: false,
    });
    const late = resumeAfterReload(order, acceptedAt, 1400);
    expect(late).toMatchObject({ elapsedSeconds: 400, remainingSeconds: -40, lateSeconds: 40, timedOut: true, failed: false });
    const failed = resumeAfterReload(order, acceptedAt, 1540);
    expect(failed).toMatchObject({ lateSeconds: 180, timedOut: true, failed: true });
    // 时钟回拨不会退还时间（elapsed 不小于 0），也不会重置 deadline。
    expect(resumeAfterReload(order, acceptedAt, 900).elapsedSeconds).toBe(0);
  });
});
