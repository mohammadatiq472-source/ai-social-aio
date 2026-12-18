/**
 * 年代线：虚构股市（T-147）。纯逻辑，不碰 DOM / three；年代线代码只在 `world/src/era/**`，
 * 不改深圳表世界（深圳场景逐字节不变）。
 *
 * 数据口径（详见 `docs/agents/reports/era-market.md`）：
 * - 指数形状按 **1996-01 → 1998-12 恒生指数的公开点位**取锚点（1997-08 高点 16,673、
 *   1997-10 收 10,765、1998-08 低点 6,660），锚点之间的月份**线性插值**，不假装是月度收盘；
 * - 6–10 只公司**全部虚构**（人物/公司/家族虚构、地名可用，见 era-hk-design §1–§2）；
 * - 个股价格 = 指数归一化↑beta × 确定性噪声（只依赖公司 id 与月份，禁止 Math.random）；
 * - 买卖与洗钱：黑钱买股、卖出变白钱，按比例损耗（`LAUNDER_LOSS`）。
 */

/** 真实恒指点位锚点（公开行情整理；链接见报告）。`month` 为 0 起的月序号（1996-01 = 0）。 */
export interface HsiAnchor {
  month: number;
  label: string;
  index: number;
  note: string;
}

export const HSI_ANCHORS: readonly HsiAnchor[] = [
  { month: 0, label: '1996-01', index: 11360, note: '1996 年 1 月底 11,360 点' },
  { month: 11, label: '1996-12', index: 13451, note: '1996 年底全年最高点 13,451 点收盘' },
  { month: 16, label: '1997-05', index: 14758, note: '1997 年 5 月底 14,758 点' },
  { month: 17, label: '1997-06', index: 15196, note: '1997-06 收盘 15,196 点（首破 15,000）' },
  { month: 18, label: '1997-07', index: 16365, note: '1997-07-31 收盘 16,365.70 点' },
  { month: 19, label: '1997-08', index: 16673, note: '1997-08-07 高点 16,673.3 点（金融风暴前高点）' },
  { month: 21, label: '1997-10', index: 10765, note: '1997-10-29 收盘 10,765.3 点（风暴暴跌）' },
  { month: 23, label: '1997-12', index: 10722, note: '1997 年底收盘 10,722 点（全年 −33.5%）' },
  { month: 31, label: '1998-08', index: 6660, note: '1998-08-13 低点 6,660.42 点（年内最低）' },
  { month: 35, label: '1998-12', index: 10123, note: '1998-08 低点后两个半月回升约 52%（6,660×1.52）的近似' },
];

export const MARKET_START = '1996-01';
export const MARKET_MONTHS = 36;
/** 洗钱损耗：卖出黑钱买入的股票时扣掉的比例。 */
export const LAUNDER_LOSS = 0.12;

function monthLabel(month: number): string {
  const year = 1996 + Math.floor(month / 12);
  const monthInYear = (month % 12) + 1;
  return `${year}-${String(monthInYear).padStart(2, '0')}`;
}

/** 锚点之间线性插值得到 36 个月的指数点位（真实锚点原样保留）。 */
export function hsiSeries(): number[] {
  const series = new Array<number>(MARKET_MONTHS).fill(NaN);
  for (const anchor of HSI_ANCHORS) series[anchor.month] = anchor.index;
  for (let index = 0; index < MARKET_MONTHS; index++) {
    if (!Number.isNaN(series[index])) continue;
    let before: HsiAnchor | null = null;
    let after: HsiAnchor | null = null;
    for (const anchor of HSI_ANCHORS) {
      if (anchor.month < index) before = anchor;
      if (anchor.month > index) { after = anchor; break; }
    }
    if (!before || !after) throw new Error(`恒指插值缺少锚点（${monthLabel(index)}）`);
    const t = (index - before.month) / (after.month - before.month);
    series[index] = before.index + (after.index - before.index) * t;
  }
  return series;
}

export const HSI_MONTHLY: readonly number[] = hsiSeries();

/** 归一化指数：1996-01 = 1。 */
export function indexRatio(month: number): number {
  return HSI_MONTHLY[month]! / HSI_MONTHLY[0]!;
}

export type Sector = 'property' | 'shipping' | 'telecom' | 'bank' | 'trading' | 'energy' | 'hotel';

export interface MarketCompany {
  id: string;
  /** 虚构名（design §2：公司/家族全部虚构）。 */
  name: string;
  sector: Sector;
  /** 对指数的敏感度（1 = 同步）。 */
  beta: number;
  /** 确定性噪声的相位（由 id 推出来，不手填）。 */
  phase: number;
}

/** 8 只虚构公司（地产/航运/电讯/银行/贸易/能源/酒店）。 */
export const MARKET_COMPANIES: readonly MarketCompany[] = [
  { id: 'tailung-prop', name: '泰隆地产', sector: 'property', beta: 1.35, phase: 0.13 },
  { id: 'eastcoast-ship', name: '东岸航运', sector: 'shipping', beta: 1.15, phase: 0.47 },
  { id: 'starcom-tel', name: '星讯电讯', sector: 'telecom', beta: 0.95, phase: 0.71 },
  { id: 'panasia-bank', name: '环亚银行', sector: 'bank', beta: 0.85, phase: 0.29 },
  { id: 'wingfat-trade', name: '永发贸易', sector: 'trading', beta: 1.05, phase: 0.83 },
  { id: 'goldsea-energy', name: '金海能源', sector: 'energy', beta: 0.9, phase: 0.37 },
  { id: 'bolun-hotel', name: '宝伦酒店', sector: 'hotel', beta: 1.2, phase: 0.59 },
  { id: 'lunshing-fin', name: '联盛财务', sector: 'bank', beta: 1.1, phase: 0.91 },
];

/** 上市基准价（1996-01 = 100，纯玩法尺度，不是任何真实股价）。 */
const BASE_PRICE = 100;

/**
 * 某公司某月的价格：指数归一化 ^ beta × 基准价 × 确定性噪声（±6% 以内）。
 * 同输入永远同输出；不依赖 Math.random。
 */
export function stockPrice(companyId: string, month: number): number {
  const company = MARKET_COMPANIES.find(item => item.id === companyId);
  if (!company) throw new Error(`未知公司：${companyId}`);
  if (!Number.isInteger(month) || month < 0 || month >= MARKET_MONTHS) {
    throw new Error(`月份越界：${month}`);
  }
  const wave = Math.sin(month * 0.9 + company.phase * Math.PI * 2);
  const noise = 1 + 0.06 * wave;
  return Math.round(BASE_PRICE * Math.pow(indexRatio(month), company.beta) * noise * 100) / 100;
}

/** 36 个月的价格序列（报告/图表用）。 */
export function priceSeries(companyId: string): number[] {
  return Array.from({ length: MARKET_MONTHS }, (_, month) => stockPrice(companyId, month));
}

export type Funding = 'white' | 'black';

export interface HoldingLot {
  companyId: string;
  shares: number;
  price: number;
  month: number;
  funding: Funding;
}

export interface MarketWallet {
  /** 合法资金（可付房租/消费）。 */
  white: number;
  /** 赃款（只能用于灰色用途；买股后卖出可洗白，但有损耗）。 */
  black: number;
  holdings: HoldingLot[];
}

export function emptyWallet(white = 0, black = 0): MarketWallet {
  return { white, black, holdings: [] };
}

export type TradeError = 'no-funds' | 'no-shares' | 'shares';

export interface TradeResult {
  wallet: MarketWallet;
  /** 本次买入/卖出的金额（卖出时为**到手**金额）。 */
  amount: number;
  error?: TradeError;
}

export function buy(
  wallet: MarketWallet,
  companyId: string,
  shares: number,
  month: number,
  funding: Funding,
): TradeResult {
  if (!Number.isInteger(shares) || shares <= 0) return { wallet, amount: 0, error: 'shares' };
  const price = stockPrice(companyId, month);
  const cost = Math.round(price * shares * 100) / 100;
  const balance = funding === 'white' ? wallet.white : wallet.black;
  if (balance < cost) return { wallet, amount: 0, error: 'no-funds' };
  const next: MarketWallet = {
    white: funding === 'white' ? Math.round((wallet.white - cost) * 100) / 100 : wallet.white,
    black: funding === 'black' ? Math.round((wallet.black - cost) * 100) / 100 : wallet.black,
    holdings: [...wallet.holdings, { companyId, shares, price, month, funding }],
  };
  return { wallet: next, amount: cost };
}

/**
 * 卖出：按 FIFO 从该公司的持仓里扣。**黑钱买入的部分到手要扣 `LAUNDER_LOSS`，且只能进白钱**；
 * 白钱买入的按原价进白钱。卖出金额四舍五入到分。
 */
export function sell(
  wallet: MarketWallet,
  companyId: string,
  shares: number,
  month: number,
): TradeResult {
  if (!Number.isInteger(shares) || shares <= 0) return { wallet, amount: 0, error: 'shares' };
  const owned = wallet.holdings
    .filter(lot => lot.companyId === companyId)
    .reduce((sum, lot) => sum + lot.shares, 0);
  if (owned < shares) return { wallet, amount: 0, error: 'no-shares' };

  const price = stockPrice(companyId, month);
  let remaining = shares;
  let proceeds = 0;
  const holdings: HoldingLot[] = [];
  for (const lot of wallet.holdings) {
    if (lot.companyId !== companyId || remaining === 0) {
      holdings.push(lot);
      continue;
    }
    const take = Math.min(lot.shares, remaining);
    const gross = price * take;
    proceeds += lot.funding === 'black' ? gross * (1 - LAUNDER_LOSS) : gross;
    remaining -= take;
    if (lot.shares > take) holdings.push({ ...lot, shares: lot.shares - take });
  }
  const next: MarketWallet = {
    white: Math.round((wallet.white + proceeds) * 100) / 100,
    black: wallet.black,
    holdings,
  };
  return { wallet: next, amount: Math.round(proceeds * 100) / 100 };
}

/** 当前持仓市值（按给定月份价格）。 */
export function portfolioValue(wallet: MarketWallet, month: number): number {
  const total = wallet.holdings.reduce((sum, lot) =>
    sum + stockPrice(lot.companyId, month) * lot.shares, 0);
  return Math.round(total * 100) / 100;
}