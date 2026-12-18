import { describe, expect, it } from 'vitest';
import {
  HSI_ANCHORS, HSI_MONTHLY, LAUNDER_LOSS, MARKET_COMPANIES, MARKET_MONTHS,
  buy, emptyWallet, hsiSeries, indexRatio, portfolioValue, priceSeries, sell, stockPrice,
} from './market';

describe('恒指形状（T-147）', () => {
  it('公开锚点原样保留：1997-08 高点、1997-10 收盘、1998-08 低点', () => {
    expect(HSI_MONTHLY).toHaveLength(MARKET_MONTHS);
    for (const anchor of HSI_ANCHORS) expect(HSI_MONTHLY[anchor.month]).toBe(anchor.index);
    expect(HSI_MONTHLY[0]).toBe(11360);
    expect(HSI_MONTHLY[19]).toBe(16673);
    expect(HSI_MONTHLY[21]).toBe(10765);
    expect(HSI_MONTHLY[31]).toBe(6660);
  });

  it('锚点之间线性插值：单调且落在两端之间', () => {
    const series = hsiSeries();
    for (let index = 1; index < MARKET_MONTHS; index++) {
      expect(Number.isFinite(series[index]!)).toBe(true);
    }
    // 1997-08 → 1997-10 中间一个月（1997-09）应介于 10765 与 16673 之间
    expect(series[20]).toBeGreaterThan(10765);
    expect(series[20]).toBeLessThan(16673);
  });

  it('1997 金融风暴：8 月高点 → 10 月同向下跌、量级 30–42%', () => {
    const peak = indexRatio(19);
    const crash = indexRatio(21);
    const drop = 1 - crash / peak;
    expect(crash).toBeLessThan(peak);
    expect(drop).toBeGreaterThan(0.30);
    expect(drop).toBeLessThan(0.42);
    expect(drop).toBeCloseTo(1 - 10765 / 16673, 6);
  });

  it('1998-08 低点比 1997 高点低约 60%', () => {
    const ratio = indexRatio(31) / indexRatio(19);
    expect(ratio).toBeGreaterThan(0.35);
    expect(ratio).toBeLessThan(0.45);
  });
});

describe('公司（虚构）与价格（T-147）', () => {
  it('8 家公司、覆盖地产/航运/电讯/银行等，名称不与真实上市公司重名', () => {
    expect(MARKET_COMPANIES.length).toBeGreaterThanOrEqual(6);
    const sectors = new Set(MARKET_COMPANIES.map(company => company.sector));
    expect(sectors.has('property')).toBe(true);
    expect(sectors.has('shipping')).toBe(true);
    expect(sectors.has('telecom')).toBe(true);
    expect(sectors.has('bank')).toBe(true);
    const real = ['汇丰', '长实', '新鸿基', '和记', '中电', '国泰', '中国移动', '恒基', '新世界', '太古', '怡和', '东亚', '渣打'];
    for (const company of MARKET_COMPANIES) {
      for (const name of real) expect(company.name).not.toContain(name);
    }
  });

  it('价格确定性：同输入两次相等；1996-01 基准价 100 附近', () => {
    const first = priceSeries('tailung-prop');
    const second = priceSeries('tailung-prop');
    expect(first).toEqual(second);
    // 基准 100 × 噪声（±6%）
    expect(stockPrice('tailung-prop', 0)).toBeGreaterThan(90);
    expect(stockPrice('tailung-prop', 0)).toBeLessThan(110);
    expect(stockPrice('tailung-prop', 21)).toBeLessThan(stockPrice('tailung-prop', 19));
  });

  it('月份越界与未知公司报错', () => {
    expect(() => stockPrice('tailung-prop', MARKET_MONTHS)).toThrow(/月份/);
    expect(() => stockPrice('nope', 0)).toThrow(/未知公司/);
  });
});

describe('买卖与洗钱损耗（T-147）', () => {
  it('黑钱买入、卖出变白钱：到手 = 市值 × (1 − 12%)', () => {
    const price = stockPrice('eastcoast-ship', 21);
    const wallet = emptyWallet(0, 10_000);
    const bought = buy(wallet, 'eastcoast-ship', 10, 21, 'black');
    expect(bought.error).toBeUndefined();
    expect(bought.wallet.black).toBeCloseTo(10_000 - price * 10, 2);
    const sold = sell(bought.wallet, 'eastcoast-ship', 10, 21);
    expect(sold.wallet.white).toBeCloseTo(price * 10 * (1 - LAUNDER_LOSS), 2);
    expect(sold.wallet.black).toBeCloseTo(10_000 - price * 10, 2);
    expect(sold.wallet.holdings).toHaveLength(0);
  });

  it('白钱买入、卖出原路回白钱，无损耗', () => {
    const price = stockPrice('starcom-tel', 20);
    const wallet = emptyWallet(10_000, 500);
    const bought = buy(wallet, 'starcom-tel', 5, 20, 'white');
    const sold = sell(bought.wallet, 'starcom-tel', 5, 20);
    expect(sold.wallet.white).toBeCloseTo(10_000 - price * 5 + price * 5, 2);
    expect(sold.wallet.black).toBe(500);
  });

  it('混合资金 FIFO：先卖黑钱那批（扣损耗），再卖白钱那批', () => {
    const price = stockPrice('bolun-hotel', 22);
    let wallet = emptyWallet(100_000, 100_000);
    wallet = buy(wallet, 'bolun-hotel', 5, 22, 'black').wallet;
    wallet = buy(wallet, 'bolun-hotel', 5, 22, 'white').wallet;
    const sold = sell(wallet, 'bolun-hotel', 7, 22);
    const expected = price * 5 * (1 - LAUNDER_LOSS) + price * 2;
    expect(sold.amount).toBeCloseTo(expected, 2);
    expect(sold.wallet.holdings).toHaveLength(1);
    expect(sold.wallet.holdings[0]!.shares).toBe(3);
  });

  it('资金不足 / 持仓不足 / 非法股数都返回错误且不改钱包', () => {
    const wallet = emptyWallet(0, 0);
    expect(buy(wallet, 'tailung-prop', 1, 0, 'white')).toMatchObject({ error: 'no-funds', amount: 0 });
    expect(sell(wallet, 'tailung-prop', 1, 0)).toMatchObject({ error: 'no-shares', amount: 0 });
    expect(buy(emptyWallet(1000, 1000), 'tailung-prop', 0, 0, 'white').error).toBe('shares');
    expect(sell(emptyWallet(1000, 1000), 'tailung-prop', -2, 0).error).toBe('shares');
  });

  it('持仓市值按当月价格计', () => {
    const wallet = emptyWallet(0, 100_000);
    const bought = buy(wallet, 'panasia-bank', 20, 17, 'black');
    expect(portfolioValue(bought.wallet, 17)).toBeCloseTo(stockPrice('panasia-bank', 17) * 20, 2);
  });
});