import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DELIVERY_SPEED_MPS, DeliverySession, GAME_DAY_REAL_SECONDS, GAME_WEEK_REAL_MINUTES,
  GAME_WEEK_REAL_SECONDS, LATE_ZERO_INCOME_SECONDS, PICKUP_SECONDS, DELIVERY_BUFFER_SECONDS,
  deadlineSeconds, floorsOf, kindOfCategory, nextOrder, quoteIncome, roundHalf, scoreOrder,
  type DeliveryData, type DeliveryMerchant, type DeliveryOrder,
} from './delivery';

const futian = JSON.parse(readFileSync(new URL('../../assets/city/futian.json', import.meta.url), 'utf8')) as {
  buildings: { id: string; name?: string; height: number; category?: string; rings: [number, number][][] }[];
};
const buildings = futian.buildings.map(building => {
  const ring = building.rings[0]!;
  return {
    id: building.id,
    name: building.name,
    height: building.height,
    category: building.category,
    x: ring.reduce((sum, point) => sum + point[0], 0) / ring.length,
    z: ring.reduce((sum, point) => sum + point[1], 0) / ring.length,
  };
});
const byId = new Map(buildings.map(building => [building.id, building]));
const merchantSpecs = [
  ['shop/pafc', 'PAFC Mall · 1F 底商', 'globfp:2265:92252:0'],
  ['shop/excellence', '卓越时代广场 · 1F 底商', 'globfp:2265:92589:0'],
  ['shop/huangting', '皇庭广场 · 1F 底商', 'globfp:2265:92413:0'],
] as const;
const merchants: DeliveryMerchant[] = merchantSpecs.map(([id, name, buildingId]) => {
  const building = byId.get(buildingId)!;
  return { id, name, buildingId, x: building.x, z: building.z };
});
const data: DeliveryData = {
  merchants,
  buildings,
  routeKm: (merchant, building) => Math.hypot(merchant.x - building.x, merchant.z - building.z) / 1000,
  entrySeconds: address => address.kind === 'office' ? 20 : address.kind === 'residential' ? 8 : 6,
};

function fixtureOrder(routeKm = 2, floor = 10, kind: DeliveryOrder['address']['kind'] = 'office'): DeliveryOrder {
  return {
    orderNo: 'SZ-TEST-O',
    merchant: merchants[0]!,
    address: {
      buildingId: 'way/535860513', name: '测试楼', kind, category: kind,
      floor, floors: 30, x: 100, z: 100,
    },
    routeKm,
    deadlineSeconds: 360,
    expectedIncome: 0,
  };
}

describe('时间口径（T-128）', () => {
  it('1 游戏日 = 16 现实分钟，1 周 = 112 现实分钟', () => {
    expect(GAME_DAY_REAL_SECONDS).toBe(16 * 60);
    expect(GAME_WEEK_REAL_MINUTES).toBe(112);
    expect(GAME_WEEK_REAL_SECONDS).toBe(112 * 60);
    expect(GAME_WEEK_REAL_SECONDS).toBe(GAME_DAY_REAL_SECONDS * 7);
  });

  it('限时公式：路线/6.8 + 取餐45 + 进楼 + 缓冲45；暴雨只加行驶段、晚高峰整体 ×1.2', () => {
    const plain = deadlineSeconds(2, 10);
    expect(plain).toBe(Math.round(2 * 1000 / DELIVERY_SPEED_MPS + PICKUP_SECONDS + 10 + DELIVERY_BUFFER_SECONDS));
    const rain = deadlineSeconds(2, 10, { rain: true });
    const expectedRain = Math.round(2 * 1000 / DELIVERY_SPEED_MPS * 1.15 + PICKUP_SECONDS + 10 + DELIVERY_BUFFER_SECONDS);
    expect(rain).toBe(expectedRain);
    expect(deadlineSeconds(2, 10, { peak: true })).toBe(Math.round(plain * 1.2));
    expect(deadlineSeconds(0, 0)).toBe(90);
  });
});

describe('确定性下单（T-128）', () => {
  const orders = Array.from({ length: 30 }, (_, seed) => nextOrder(seed, data));

  it('30 单：同 seed 完全一致、单号唯一、商家都是真实宿主', () => {
    expect(orders).toHaveLength(30);
    expect(new Set(orders.map(order => order.orderNo)).size).toBe(30);
    const merchantIds = new Set(merchants.map(merchant => merchant.id));
    for (const order of orders) {
      expect(merchantIds.has(order.merchant.id)).toBe(true);
      expect(order.routeKm).toBeGreaterThan(0);
      expect(order.deadlineSeconds).toBeGreaterThan(90);
      expect(order.expectedIncome).toBeGreaterThan(0);
      expect(order.address.floor).toBeGreaterThanOrEqual(1);
      expect(order.address.floor).toBeLessThanOrEqual(order.address.floors);
      expect(order.address.floors).toBe(floorsOf(byId.get(order.address.buildingId)!.height));
    }
    expect(nextOrder(7, data)).toEqual(nextOrder(7, data));
  });

  it('三类地址都出现：写字楼 / 住宅 / 城中村', () => {
    expect(new Set(orders.map(order => order.address.kind))).toEqual(new Set(['office', 'residential', 'village']));
    expect(orders.filter(order => order.address.kind === 'office')).toHaveLength(10);
    expect(orders.filter(order => order.address.kind === 'residential')).toHaveLength(10);
    expect(orders.filter(order => order.address.kind === 'village')).toHaveLength(10);
    expect(kindOfCategory('tower')).toBe('office');
    expect(kindOfCategory('urban_village')).toBe('village');
    expect(kindOfCategory('industrial')).toBeNull();
  });

  it('楼层/门牌由 hash 决定；楼型没有伪造名字', () => {
    for (const order of orders) {
      const building = byId.get(order.address.buildingId)!;
      expect(order.address.name).toContain(building.name ?? '楼');
      expect(order.address.floor).toBeGreaterThanOrEqual(1);
      expect(Number.isInteger(order.address.floor)).toBe(true);
    }
  });
});

describe('计分边界（T-128）', () => {
  const order = fixtureOrder();

  it('准时无碰撞：5 星、收入含准时 +2 并四舍五入到 0.5', () => {
    const score = scoreOrder(order, 0, 300);
    expect(score.onTime).toBe(true);
    expect(score.timedOut).toBe(false);
    expect(score.income).toBe(12.5); // 6+1.6+3 + 2 = 12.6 → 12.5
    expect(score.stars).toBe(5);
    expect(score.lateSeconds).toBe(0);
    expect(score.lateDeduction).toBe(0);
  });

  it('超时 1 秒：不再拿准时 +2，收入开始线性扣，星级不变', () => {
    const atDeadline = scoreOrder(order, 0, 360);
    expect(atDeadline.onTime).toBe(true);
    expect(atDeadline.income).toBe(12.5);
    const late = scoreOrder(order, 0, 361);
    expect(late.onTime).toBe(false);
    expect(late.timedOut).toBe(true);
    expect(late.income).toBeLessThan(atDeadline.income);
    expect(late.stars).toBe(5);
  });

  it('每超时 60 秒星级 −0.5；180 秒收入归零、额外 −1 但不失败', () => {
    expect(scoreOrder(order, 0, 360 + 59).stars).toBe(5);
    expect(scoreOrder(order, 0, 360 + 60).stars).toBe(4.5);
    expect(scoreOrder(order, 0, 360 + 120).stars).toBe(4);
    const severe = scoreOrder(order, 0, 360 + 180);
    expect(severe.lateSeconds).toBe(180);
    expect(severe.income).toBe(0);
    expect(severe.lateDeduction).toBeGreaterThan(0);
    expect(severe.stars).toBe(2.5);
    expect(severe.severeTimeout).toBe(true);
    expect(severe.timedOut).toBe(true);
    expect(severe.abandoned).toBe(false);
  });

  it('撞车只扣分（每次 −0.5，最多 −2），不改变收入/是否超时', () => {
    const clean = scoreOrder(order, 0, 300);
    const one = scoreOrder(order, 0, 300, 1);
    const many = scoreOrder(order, 0, 300, 9);
    expect(one.income).toBe(clean.income);
    expect(one.stars).toBe(4.5);
    expect(many.stars).toBe(3);
    expect(many.collisions).toBe(9);
  });

  it('暴雨 +2、晚高峰 +1 进收入；家境/楼层照算', () => {
    const village = fixtureOrder(2, 3, 'village');
    expect(quoteIncome(village)).toBe(roundHalf(6 + 1.6 + 0.9));
    expect(quoteIncome(order, { rain: true, peak: true })).toBe(roundHalf(6 + 1.6 + 3 + 3));
  });
});

describe('配送会话（T-128）', () => {
  const order = fixtureOrder(2, 10);
  const deadline = order.deadlineSeconds;

  it('接单 → 取餐 → 送达；没取餐送达返回 null', () => {
    const session = new DeliverySession(order, 0);
    expect(session.deliver(50)).toBeNull();
    expect(session.phase).toBe('accepted');
    expect(session.pickup(50, false)).toBe(false);
    expect(session.phase).toBe('accepted');
    expect(session.pickup(60, true)).toBe(true);
    expect(session.phase).toBe('picked');
    expect(session.pickup(70, true)).toBe(false);
    const result = session.deliver(deadline)!;
    expect(session.phase).toBe('delivered');
    expect(result.income).toBe(12.5);
    expect(result.stars).toBe(5);
  });

  it('弃单只在未取餐时允许：0 收入、星级 −1', () => {
    const before = new DeliverySession(order, 0);
    const abandoned = before.abandon(100)!;
    expect(before.phase).toBe('abandoned');
    expect(abandoned.abandoned).toBe(true);
    expect(abandoned.income).toBe(0);
    expect(abandoned.stars).toBe(4);

    const after = new DeliverySession(order, 0);
    after.pickup(10, true);
    expect(after.abandon(20)).toBeNull();
    expect(after.phase).toBe('picked');
  });

  it('撞车记事实；严重超时仍是 delivered（不判失败）', () => {
    const session = new DeliverySession(order, 0);
    session.pickup(10, true);
    session.recordCollision();
    session.recordCollision();
    const result = session.deliver(10 + deadline + LATE_ZERO_INCOME_SECONDS)!;
    expect(session.phase).toBe('delivered');
    expect(result.income).toBe(0);
    expect(result.collisions).toBe(2);
    expect(result.stars).toBe(1.5); // 5 − 1.5 超时 − 1 严重 − 1 撞车 = 1.5 
    expect(session.elapsedSeconds(10 + deadline + 180)).toBeGreaterThan(0);
  });
});