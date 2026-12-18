import { describe, expect, it } from 'vitest';
import { DeliveryAppModel } from '../city/ui/delivery-app';
import type { DeliveryData } from './delivery';
import { DeliveryGame } from './delivery-wiring';

const data: DeliveryData = {
  merchants: [{ id: 'm1', name: '岗厦奶茶', buildingId: 'bm', x: 0, z: 0 }],
  buildings: [
    { id: 'ba', name: '岗厦写字楼', height: 120, category: 'office', x: 40, z: 0 },
    { id: 'bb', name: '岗厦村民房', height: 14, category: 'urban_village', x: 80, z: 0 },
  ],
  routeKm: () => 1.2,
};

function game(): { game: DeliveryGame; app: DeliveryAppModel } {
  const app = new DeliveryAppModel(null);
  return { game: new DeliveryGame(data, app), app };
}

describe('DeliveryGame：接单 → 取餐 → 进楼 → 送达', () => {
  it('空闲时只能接一单，接单后手机记录里还没有结果', () => {
    const { game: g, app } = game();
    const order = g.accept(1, 0);
    expect(order).not.toBeNull();
    expect(g.snapshot.phase).toBe('accepted');
    expect(g.accept(2, 1)).toBeNull();
    expect(app.state.current?.order.orderNo).toBe(order?.orderNo);
    expect(app.state.records).toHaveLength(0);
  });

  it('取餐必须在商家旁边，否则状态不变', () => {
    const { game: g } = game();
    g.accept(1, 0);
    expect(g.pickup(10, false)).toBe(false);
    expect(g.snapshot.phase).toBe('accepted');
    expect(g.pickup(20, true)).toBe(true);
    expect(g.snapshot.phase).toBe('picked');
  });

  it('进楼只接受订单地址对应的楼，且必须在门口', () => {
    const { game: g } = game();
    const order = g.accept(1, 0);
    g.pickup(10, true);
    const wrongBuilding = order?.address.buildingId === 'ba' ? 'bb' : 'ba';
    expect(g.startEntry(wrongBuilding, true, 20).status).toBe('wrong-building');
    expect(g.startEntry(order!.address.buildingId, false, 20).status).toBe('not-at-door');
    expect(g.startEntry(order!.address.buildingId, true, 20).status).toBe('started');
    expect(g.snapshot.phase).toBe('entering');
  });

  it('进楼计时没走完之前送达不计分，走完后计分并写入手机记录一次', () => {
    const { game: g, app } = game();
    const order = g.accept(1, 0)!;
    g.pickup(10, true);
    g.startEntry(order.address.buildingId, true, 20);
    expect(g.complete(21)).toBeNull();
    const score = g.complete(20 + 10_000);
    expect(score).not.toBeNull();
    expect(app.state.records).toHaveLength(1);
    expect(app.state.records[0]).toMatchObject({ orderNo: order.orderNo, outcome: 'delivered' });
    expect(g.complete(20 + 10_001)).toBeNull();
    expect(app.state.records).toHaveLength(1);
  });

  it('未取餐时弃单记为 abandoned，收入 0，手机记录里出现一条', () => {
    const { game: g, app } = game();
    g.accept(1, 0);
    const score = g.abandon(50);
    expect(score?.abandoned).toBe(true);
    expect(app.state.records[0]).toMatchObject({ outcome: 'abandoned', income: 0 });
  });

  it('送达后可以接下一单', () => {
    const { game: g } = game();
    const order = g.accept(1, 0)!;
    g.pickup(10, true);
    g.startEntry(order.address.buildingId, true, 20);
    g.complete(20 + 10_000);
    expect(g.accept(3, 99_999)).not.toBeNull();
  });
});
