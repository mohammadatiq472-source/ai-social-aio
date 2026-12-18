import { describe, expect, it } from 'vitest';
import { GAME_DAY_REAL_SECONDS, Mainline, RENT_SCHEDULE } from '../../game/mainline';
import { HUAQIANGBEI_CHOICES, lifeCardHeader, resolveHuaqiangbei, weeklyRentNotice } from './mainline-card';

describe('weeklyRentNotice：周租提示', () => {
  it('离到期还远时不出通知', () => {
    const m = new Mainline();
    const due = RENT_SCHEDULE.nextDueAfter(0);
    expect(weeklyRentNotice(m, due - 3 * GAME_DAY_REAL_SECONDS)).toBeNull();
  });

  it('到期前 1 天内出「周租到期」，金额取当前住所的周租', () => {
    const m = new Mainline({ home: 'gangxia' });
    const due = RENT_SCHEDULE.nextDueAfter(0);
    const notice = weeklyRentNotice(m, due - 0.5 * GAME_DAY_REAL_SECONDS);
    expect(notice?.title).toBe('周租到期');
    expect(notice?.body).toContain(`¥${m.home.weeklyRent}`);
    expect(notice?.body).toContain(m.home.label);
  });

  it('欠租时写清欠额并标紧急', () => {
    const m = new Mainline();
    m.state.arrears = 180;
    m.state.arrearsDeadline = 2 * GAME_DAY_REAL_SECONDS;
    const notice = weeklyRentNotice(m, 0);
    expect(notice?.title).toBe('房租欠款');
    expect(notice?.body).toContain('¥180');
    expect(notice?.urgent).toBe(true);
  });
});

describe('resolveHuaqiangbei：华强北卡只改钱和心情', () => {
  it('进货要先付钱，钱不够时不变', () => {
    const m = new Mainline({ money: 100 });
    expect(resolveHuaqiangbei(m, 'stock', 0.5)).toBeNull();
    expect(m.state.money).toBe(100);
  });

  it('进货：扣成本，收入按 roll 落在区间内，心情按卡定义变化', () => {
    const m = new Mainline({ money: 500, mood: 60 });
    const out = resolveHuaqiangbei(m, 'stock', 0.5);
    const [low, high] = HUAQIANGBEI_CHOICES.stock.incomeRange;
    expect(out).not.toBeNull();
    expect(out!.income).toBeGreaterThanOrEqual(low);
    expect(out!.income).toBeLessThanOrEqual(high);
    expect(m.state.money).toBe(500 - HUAQIANGBEI_CHOICES.stock.cost + out!.income);
    expect(m.state.mood).toBe(60 + HUAQIANGBEI_CHOICES.stock.moodDelta);
  });

  it('砍价不花钱，收入区间内', () => {
    const m = new Mainline({ money: 300, mood: 60 });
    const out = resolveHuaqiangbei(m, 'haggle', 1);
    expect(out!.income).toBe(HUAQIANGBEI_CHOICES.haggle.incomeRange[1]);
    expect(m.state.money).toBe(300 + out!.income);
  });

  it('roll 超出 0–1 时被夹到区间两端，不会越界', () => {
    const m = new Mainline({ money: 500 });
    const out = resolveHuaqiangbei(m, 'haggle', 9);
    expect(out!.income).toBe(HUAQIANGBEI_CHOICES.haggle.incomeRange[1]);
  });
});

describe('lifeCardHeader：卡片头部', () => {
  it('开局是第 1 周第 1 天 08:00', () => {
    expect(lifeCardHeader(new Mainline(), 0)).toBe('第 1 周 · 第 1 天 08:00');
  });
});
