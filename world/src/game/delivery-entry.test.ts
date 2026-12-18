import { describe, expect, it } from 'vitest';
import type { DeliveryAddress, DeliveryOrder } from './delivery';
import {
  ELEVATOR_BASE_SECONDS, ELEVATOR_SECONDS_PER_FLOOR, RESIDENTIAL_ELEVATOR_MIN_FLOOR,
  STAIRS_BASE_SECONDS, STAIRS_SECONDS_PER_FLOOR, VILLAGE_MAX_FLOORS, VILLAGE_SECONDS_PER_FLOOR,
  DeliveryEntrySession, entryPlan, startDeliveryEntry,
} from './delivery-entry';

function address(kind: DeliveryAddress['kind'], floor: number, buildingId = 'way/pafc'): DeliveryAddress {
  return { buildingId, name: '测试楼', kind, category: kind, floor, floors: 40, x: 0, z: 0 };
}

function order(kind: DeliveryAddress['kind'], floor: number, buildingId = 'way/pafc'): Pick<DeliveryOrder, 'address'> {
  return { address: address(kind, floor, buildingId) };
}

describe('三类楼进楼方案（T-131）', () => {
  it('写字楼：电梯 6 + 层×0.6，≥5 秒', () => {
    const plan = entryPlan(address('office', 30));
    expect(plan.mode).toBe('elevator');
    expect(plan.floors).toBe(30);
    expect(plan.seconds).toBe(ELEVATOR_BASE_SECONDS + 30 * ELEVATOR_SECONDS_PER_FLOOR);
    expect(plan.seconds).toBeGreaterThanOrEqual(5);
    expect(plan.label).toBe('等电梯 · 30F');
    expect(entryPlan(address('office', 1)).seconds).toBe(6.6);
  });

  it('住宅按 D4 口径：≤6 层爬楼，>6 层电梯', () => {
    const stairs = entryPlan(address('residential', 6));
    expect(stairs.mode).toBe('stairs');
    expect(stairs.seconds).toBe(STAIRS_BASE_SECONDS + 5 * STAIRS_SECONDS_PER_FLOOR);
    expect(stairs.label).toBe('爬楼梯 · 6F');
    expect(entryPlan(address('residential', RESIDENTIAL_ELEVATOR_MIN_FLOOR - 1)).mode).toBe('stairs');
    const elevator = entryPlan(address('residential', RESIDENTIAL_ELEVATOR_MIN_FLOOR));
    expect(elevator.mode).toBe('elevator');
    expect(elevator.seconds).toBe(ELEVATOR_BASE_SECONDS + 7 * ELEVATOR_SECONDS_PER_FLOOR);
  });

  it('城中村：不管订单写几层，都按 2–4 层楼梯计秒', () => {
    expect(entryPlan(address('village', 1))).toMatchObject({ mode: 'stairs', floors: 2, seconds: 7 });
    expect(entryPlan(address('village', 3)).seconds).toBe(3 * VILLAGE_SECONDS_PER_FLOOR);
    expect(entryPlan(address('village', 6))).toMatchObject({ mode: 'stairs', floors: VILLAGE_MAX_FLOORS, seconds: 14 });
    expect(entryPlan(address('village', 99)).floors).toBe(VILLAGE_MAX_FLOORS);
  });
});

describe('进楼触发（T-131）', () => {
  it('走错楼：提示「不是这栋」，不创建会话、不扣分', () => {
    const result = startDeliveryEntry(order('office', 30), 'way/other', true, 0);
    expect(result.status).toBe('wrong-building');
    expect(result.message).toBe('不是这栋');
    expect(result.session).toBeNull();
  });

  it('不是门口 / 目标楼不触发；目标楼门口才创建会话', () => {
    const target = order('office', 30);
    expect(startDeliveryEntry(target, target.address.buildingId, false, 0).status).toBe('not-at-door');
    const started = startDeliveryEntry(target, target.address.buildingId, true, 100);
    expect(started.status).toBe('started');
    expect(started.message).toBeNull();
    expect(started.session).toBeInstanceOf(DeliveryEntrySession);
  });
});

describe('进楼计时（T-131）', () => {
  it('按秒线性：0 → 一半 → 完成；完成后保持 done', () => {
    const session = new DeliveryEntrySession(address('office', 30), 1000);
    expect(session.plan.seconds).toBe(24);
    expect(session.elapsedSeconds(1000)).toBe(0);
    expect(session.tick(1000)).toMatchObject({ status: 'waiting', progress: 0, remainingSeconds: 24 });

    const half = session.tick(1000 + 12);
    expect(half.status).toBe('waiting');
    expect(half.progress).toBeCloseTo(0.5, 6);
    expect(half.remainingSeconds).toBe(12);
    expect(half.label).toBe('等电梯 · 30F');

    const done = session.tick(1000 + 24);
    expect(done.status).toBe('done');
    expect(done.progress).toBe(1);
    expect(done.remainingSeconds).toBe(0);
    expect(session.tick(1000 + 500).status).toBe('done');
  });

  it('住宅/城中村也按各自方案计时', () => {
    const stairs = new DeliveryEntrySession(address('residential', 6), 0);
    expect(stairs.plan.seconds).toBe(8);
    expect(stairs.tick(4).progress).toBeCloseTo(0.5, 6);
    const village = new DeliveryEntrySession(address('village', 3), 0);
    expect(village.plan.seconds).toBe(10.5);
    expect(village.tick(10.5).status).toBe('done');
  });
});