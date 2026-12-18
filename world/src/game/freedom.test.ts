import { describe, expect, it } from 'vitest';
import { Mainline } from './mainline';
import {
  FREEDOM_EVENTS, Freedom, MOVING_ITEMS, MOVING_PACK_SIZE, MOVING_WEIGHT_LIMIT_KG,
  OVERWEIGHT_YUAN_PER_KG, packAndMove, planMoving,
} from './freedom';

const LIGHT = ['bedding', 'clothes', 'pot', 'laptop', 'albums', 'shoes'];
const HEAVY = ['books', 'clothes', 'plant', 'bedding', 'shoes', 'pot'];

describe('自由线心情（T-138）', () => {
  it('四种活动都有名字与心情值；梧桐山是手机卡、没有场景', () => {
    expect(Object.keys(FREEDOM_EVENTS)).toEqual(['photo', 'night-run', 'sunset', 'weekend-hike']);
    for (const event of Object.values(FREEDOM_EVENTS)) {
      expect(event.mood).toBeGreaterThan(0);
      expect(event.label.length).toBeGreaterThan(1);
    }
    const card = new Freedom(new Mainline()).weekendCard();
    expect(card.scene).toBeNull();
    expect(card.id).toBe('freedom/weekend-wutong');
    expect(card.title).toContain('梧桐山');
  });

  it('加心情封顶 100；同一活动一天只能一次，换天可以再来', () => {
    const mainline = new Mainline({ mood: 98 });
    const freedom = new Freedom(mainline);
    const sunset = freedom.run('sunset');
    expect(sunset.ok).toBe(true);
    expect(sunset.reward).toBe(FREEDOM_EVENTS.sunset.mood);
    expect(mainline.state.mood).toBe(100);
    const again = freedom.run('sunset');
    expect(again.ok).toBe(false);
    expect(again.reason).toBe('already-today');
    expect(mainline.state.mood).toBe(100);

    mainline.advance(16 * 60);
    expect(freedom.run('sunset').ok).toBe(true);
    expect(mainline.state.mood).toBe(100);
  });

  it('同一天不同活动互不占用；心情低时按实际加成', () => {
    const mainline = new Mainline({ mood: 50 });
    const freedom = new Freedom(mainline);
    expect(freedom.run('photo').mood).toBe(56);
    expect(freedom.run('night-run').mood).toBe(64);
    expect(freedom.run('weekend-hike').ok).toBe(true);
    expect(mainline.state.mood).toBe(76);
  });
});

describe('搬家打包（T-138）', () => {
  it('必须选 6 件且不重复；未知 id 拒绝', () => {
    expect(planMoving('new-home', LIGHT)).not.toBeNull();
    expect(planMoving('new-home', LIGHT.slice(0, 5))).toBeNull();
    expect(planMoving('new-home', [...LIGHT.slice(1), LIGHT[1]!])).toBeNull();
    expect(planMoving('new-home', [...LIGHT.slice(1), 'unknown'])).toBeNull();
    expect(MOVING_ITEMS).toHaveLength(8);
    expect(MOVING_PACK_SIZE).toBe(6);
  });

  it('不超重不扣钱：押金 650、周租切到 650', () => {
    const mainline = new Mainline({ money: 2000 });
    mainline.setRouteLevel('worker', 2);
    const plan = planMoving('new-home', LIGHT)!;
    expect(plan.totalWeightKg).toBeLessThanOrEqual(MOVING_WEIGHT_LIMIT_KG);
    expect(plan.overweightFee).toBe(0);
    const result = packAndMove(mainline, 'new-home', LIGHT);
    expect(result.ok).toBe(true);
    expect(mainline.state.home).toBe('new-home');
    expect(mainline.state.money).toBe(2000 - 650);
    expect(result.weeklyRent).toBe(650);
  });

  it('超重按 ¥5/kg 扣钱；押金与超重费一起查余额再扣', () => {
    const mainline = new Mainline({ money: 3000 });
    mainline.setRouteLevel('worker', 2);
    const plan = planMoving('new-home', HEAVY)!;
    expect(plan.overweightKg).toBe(plan.totalWeightKg - MOVING_WEIGHT_LIMIT_KG);
    expect(plan.overweightFee).toBe(Math.ceil(plan.overweightKg * OVERWEIGHT_YUAN_PER_KG));
    const result = packAndMove(mainline, 'new-home', HEAVY);
    expect(result.ok).toBe(true);
    expect(mainline.state.money).toBe(3000 - plan.deposit - plan.overweightFee);
    expect(result.plan?.totalCost).toBe(plan.deposit + plan.overweightFee);
  });

  it('门槛不满足是 locked；押金+超重费不够是 money，房不切', () => {
    const noLevel = new Mainline({ money: 5000 });
    expect(packAndMove(noLevel, 'new-home', LIGHT).failure).toBe('locked');

    const poor = new Mainline({ money: 300, home: 'new-home' });
    const result = packAndMove(poor, 'gangxia', HEAVY);
    expect(result.failure).toBe('money');
    expect(poor.state.home).toBe('new-home');
    expect(poor.state.money).toBe(300);
  });

  it('深圳湾1号：完成任一条线、押金 1,800、周租 1,800', () => {
    const mainline = new Mainline({ money: 8000 });
    mainline.completeRoute('rider');
    const result = packAndMove(mainline, 'szbay', LIGHT);
    expect(result.ok).toBe(true);
    expect(mainline.state.money).toBe(8000 - 1800);
    expect(result.weeklyRent).toBe(1800);
  });
});