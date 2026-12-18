import { describe, expect, it } from 'vitest';
import type { DeliveryOrder } from '../../game/delivery';
import { DELIVERY_RECORD_LIMIT, DELIVERY_STORAGE_KEY, DeliveryAppModel } from './delivery-app';
import type { SettingsStorage } from './settings';

function memoryStorage(): SettingsStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
  };
}

function order(no: string): DeliveryOrder {
  return {
    orderNo: no,
    merchant: { id: 'm1', name: '岗厦奶茶', buildingId: 'b1', x: 0, z: 0 },
    address: { buildingId: 'b2', name: '岗厦写字楼', kind: 'office', category: 'office', floor: 3, floors: 12, x: 40, z: 0 },
    routeKm: 1.2,
    deadlineSeconds: 900,
    expectedIncome: 30,
  };
}

describe('DeliveryAppModel：接单 → 取餐 → 送达', () => {
  it('取餐必须在商家旁边；送达后进入记录', () => {
    const model = new DeliveryAppModel(null);
    expect(model.accept(order('A1'), 100)).toBe(true);
    expect(model.pickup(110, false)).toBe(false);
    expect(model.state.current?.phase).toBe('accepted');
    expect(model.pickup(120, true)).toBe(true);
    expect(model.state.current?.phase).toBe('picked');
    const score = model.deliver(300);
    expect(score).not.toBeNull();
    expect(model.state.current?.phase).toBe('delivered');
    expect(model.state.records).toHaveLength(1);
    expect(model.state.records[0]).toMatchObject({ orderNo: 'A1', outcome: 'delivered' });
  });

  it('未取餐时弃单记为 abandoned，收入 0', () => {
    const model = new DeliveryAppModel(null);
    model.accept(order('A2'), 0);
    model.abandon(50);
    expect(model.state.records[0]).toMatchObject({ orderNo: 'A2', outcome: 'abandoned', income: 0 });
  });

  it('上一单没结束时不能再接', () => {
    const model = new DeliveryAppModel(null);
    model.accept(order('A3'), 0);
    expect(model.accept(order('A4'), 1)).toBe(false);
    expect(model.state.current?.order.orderNo).toBe('A3');
  });
});

describe('DeliveryAppModel：记录与消费', () => {
  it('记录最多保留 20 条，新的在前', () => {
    const model = new DeliveryAppModel(null);
    for (let i = 0; i < DELIVERY_RECORD_LIMIT + 5; i++) {
      model.accept(order(`N${i}`), i * 10);
      model.pickup(i * 10 + 1, true);
      model.deliver(i * 10 + 2);
    }
    expect(model.state.records).toHaveLength(DELIVERY_RECORD_LIMIT);
    expect(model.state.records[0]?.orderNo).toBe(`N${DELIVERY_RECORD_LIMIT + 4}`);
  });

  it('消费记录可写入，且最新在前', () => {
    const model = new DeliveryAppModel(null);
    model.addConsumption({ text: '奶茶', price: 12, at: 1 });
    model.addConsumption({ text: '便当', price: 22, at: 2 });
    expect(model.state.consumption.map((c) => c.text)).toEqual(['便当', '奶茶']);
  });

  it('刷新后记录与消费还在（同一份存储重新构造）', () => {
    const storage = memoryStorage();
    const first = new DeliveryAppModel(storage);
    first.accept(order('S1'), 0);
    first.pickup(1, true);
    first.deliver(2);
    first.addConsumption({ text: '咖啡', price: 15, at: 3 });
    expect(storage.data.has(DELIVERY_STORAGE_KEY)).toBe(true);

    const reloaded = new DeliveryAppModel(storage);
    expect(reloaded.state.records[0]?.orderNo).toBe('S1');
    expect(reloaded.state.consumption[0]?.text).toBe('咖啡');
  });

  it('存储里是坏数据时回到空状态，不抛错', () => {
    const storage = memoryStorage();
    storage.data.set(DELIVERY_STORAGE_KEY, '{不是 json');
    const model = new DeliveryAppModel(storage);
    expect(model.state.records).toEqual([]);
    expect(model.state.consumption).toEqual([]);
  });
});
