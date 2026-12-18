import { describe, expect, it } from 'vitest';
import {
  ARREARS_GRACE_REAL_SECONDS, EVICTION_MOOD_PENALTY, FINAL_REAL_SECONDS, GAME_DAY_REAL_SECONDS,
  HOMES, MAINLINE_WEEK_REAL_SECONDS, Mainline, RENT_OFFSET_REAL_SECONDS,
  dayOf, hourOf, weekOf,
} from './mainline';

const DUE_DAY_7 = RENT_OFFSET_REAL_SECONDS + 6 * GAME_DAY_REAL_SECONDS;

describe('时间与三数值（T-134）', () => {
  it('开局 300 元 / 心情 60 / 岗厦；1 周 112 现实分钟', () => {
    const m = new Mainline();
    expect(m.state.money).toBe(300);
    expect(m.state.mood).toBe(60);
    expect(m.state.home).toBe('gangxia');
    expect(MAINLINE_WEEK_REAL_SECONDS).toBe(112 * 60);
    expect(dayOf(0)).toBe(1);
    expect(weekOf(0)).toBe(1);
    expect(hourOf(0)).toBe(8);
    expect(hourOf(DUE_DAY_7)).toBe(23);
    expect(dayOf(DUE_DAY_7)).toBe(7);
    expect(weekOf(DUE_DAY_7)).toBe(1);
  });

  it('钱和心情有边界；心情 0–100，花钱不够返回 false', () => {
    const m = new Mainline();
    expect(m.spendMoney(301)).toBe(false);
    expect(m.state.money).toBe(300);
    expect(m.spendMoney(50)).toBe(true);
    expect(m.state.money).toBe(250);
    m.changeMood(1000);
    expect(m.state.mood).toBe(100);
    m.changeMood(-1000);
    expect(m.state.mood).toBe(0);
  });
});

describe('周租与欠租（T-134）', () => {
  it('周日 23:00 扣租边界：前一秒不扣，到点扣', () => {
    const m = new Mainline();
    const before = m.advance(DUE_DAY_7 - 1);
    expect(before).toEqual([]);
    expect(m.state.money).toBe(300);
    const at = m.advance(1);
    expect(at).toHaveLength(1);
    expect(at[0]).toMatchObject({ kind: 'rent-paid', amount: 280, home: 'gangxia', day: 7 });
    expect(m.state.money).toBe(20);
    expect(m.state.arrears).toBe(0);
  });

  it('欠租 3 天宽限：宽限最后一秒不赶，仍欠才回岗厦 + 心情 −20', () => {
    const m = new Mainline({ money: 0 });
    m.advance(DUE_DAY_7);
    expect(m.state.arrears).toBe(280);
    expect(m.state.arrearsDeadline).toBe(DUE_DAY_7 + ARREARS_GRACE_REAL_SECONDS);
    expect(m.state.mood).toBe(60);
    m.advance(ARREARS_GRACE_REAL_SECONDS - 1);
    expect(m.state.mood).toBe(60);
    const events = m.advance(1);
    expect(events.some(event => event.kind === 'evicted')).toBe(true);
    expect(m.state.home).toBe('gangxia');
    expect(m.state.mood).toBe(60 - EVICTION_MOOD_PENALTY);
    expect(m.state.arrears).toBe(0);
    expect(m.state.arrearsDeadline).toBeNull();
  });

  it('宽限内补缴：清欠、不赶人，缴完继续过周', () => {
    const m = new Mainline({ money: 0 });
    m.advance(DUE_DAY_7);
    m.addMoney(280);
    expect(m.payArrears()).toBe(true);
    expect(m.state.money).toBe(0);
    expect(m.state.arrears).toBe(0);
    m.advance(ARREARS_GRACE_REAL_SECONDS + 1);
    expect(m.state.mood).toBe(60);
    expect(m.state.home).toBe('gangxia');
  });

  it('住更贵的房，周日扣更高租金', () => {
    const m = new Mainline({ money: 5000, home: 'new-home' });
    m.advance(DUE_DAY_7);
    const rent = m.state.money;
    expect(5000 - rent).toBe(HOMES['new-home'].weeklyRent);
  });
});

describe('搬家门槛（T-134）', () => {
  it('新住宅：现金 ≥2,000 且任一线路 ≥2；押金 650', () => {
    const m = new Mainline({ money: 2000 });
    expect(m.canMoveTo('new-home')).toBe(false);
    m.setRouteLevel('worker', 2);
    expect(m.canMoveTo('new-home')).toBe(true);
    expect(m.moveTo('new-home')).toBe(true);
    expect(m.state.home).toBe('new-home');
    expect(m.state.money).toBe(2000 - HOMES['new-home'].deposit);
    expect(m.moveTo('new-home')).toBe(false);
  });

  it('深圳湾1号：现金 ≥8,000 且完成任一条线；押金 1,800', () => {
    const m = new Mainline({ money: 7999 });
    m.completeRoute('rider');
    expect(m.canMoveTo('szbay')).toBe(false);
    m.addMoney(1);
    expect(m.canMoveTo('szbay')).toBe(true);
    expect(m.moveTo('szbay')).toBe(true);
    expect(m.state.home).toBe('szbay');
    expect(m.state.money).toBe(8000 - HOMES.szbay.deposit);
    expect(m.state.completedRoutes.has('rider')).toBe(true);
  });
});

describe('第 4 周年终（T-134）', () => {
  it('4 周结算：只有「留在深圳」，之后仍可继续', () => {
    const m = new Mainline({ money: 1_000_000 });
    expect(m.advance(FINAL_REAL_SECONDS - 1).some(event => event.kind === 'final')).toBe(false);
    const events = m.advance(1);
    expect(events.some(event => event.kind === 'final')).toBe(true);
    expect(m.state.finished).toBe(true);
    expect(m.state.ending).toBe('stay-in-shenzhen');
    expect('go-home' in (m.state as unknown as Record<string, unknown>)).toBe(false);
    m.advance(MAINLINE_WEEK_REAL_SECONDS);
    expect(m.state.finished).toBe(true);
    expect(m.state.ending).toBe('stay-in-shenzhen');
    expect(m.day).toBeGreaterThan(29);
  });

  it('90 游戏日模拟：钱够时 12 次周租全付、照常结算', () => {
    const m = new Mainline({ money: 1_000_000 });
    const events = m.advance(90 * GAME_DAY_REAL_SECONDS);
    expect(m.day).toBe(91);
    expect(m.state.finished).toBe(true);
    expect(events.filter(event => event.kind === 'rent-paid')).toHaveLength(12);
    expect(events.filter(event => event.kind === 'final')).toHaveLength(1);
    expect(m.state.ending).toBe('stay-in-shenzhen');
    expect(m.state.mood).toBe(60);
  });

  it('没钱 90 天也不崩：欠租会赶回岗厦，金钱/心情不越界', () => {
    const m = new Mainline({ money: 0 });
    m.advance(90 * GAME_DAY_REAL_SECONDS);
    expect(m.state.elapsedRealSeconds).toBe(90 * GAME_DAY_REAL_SECONDS);
    expect(m.state.home).toBe('gangxia');
    expect(m.state.money).toBeGreaterThanOrEqual(0);
    expect(m.state.mood).toBeGreaterThanOrEqual(0);
    expect(m.state.mood).toBeLessThanOrEqual(100);
    expect(m.state.finished).toBe(true);
  });
});