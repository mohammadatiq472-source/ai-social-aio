/**
 * 表世界主线 M3（T-136）：骑手线终章——熟手 / 站长。
 *
 * 只做纯逻辑，不碰 DOM / three / 物理。口径来自主设计 §4A：
 * - 熟手：累计 30 单且星级 ≥ 4.2；
 * - 站长：累计 100 单、**连续 2 周**准时率 ≥ 90%（被动抽成，仍可手动跑）。
 *
 * 「周」按用户定的时间口径切（1 周 = 112 现实分钟 = GAME_WEEK_REAL_SECONDS），
 * 所有时间都是现实秒，由调用方注入，不读 performance.now（同 D1）。
 *
 * 计分不在这里重复：星级 / 准时事实来自 D1 `scoreOrder()` 的结果，
 * 本模块只做累计与门槛判定，避免两套公式漂移。
 */
import { GAME_WEEK_REAL_SECONDS, roundHalf } from './delivery';

/** 阶段门槛（设计 §4A）。改数值只改这里，测试盯着这几个常量。 */
export const RIDER_STAGE = {
  skilledOrders: 30,
  skilledRating: 4.2,
  managerOrders: 100,
  weeklyPunctuality: 0.9,
  managerConsecutiveWeeks: 2,
} as const;

export type RiderStage = 'novice' | 'skilled' | 'manager';

export interface RiderWeek {
  onTime: number;
  total: number;
}

/** 累计进度：总单数、星级总和、按周（周序号 = floor(现实秒 / 一周秒数)）的准时统计。 */
export interface RiderProgress {
  totalOrders: number;
  starSum: number;
  weeks: Readonly<Record<number, RiderWeek>>;
}

export const RIDER_STAGE_LABEL: Record<RiderStage, string> = {
  novice: '新手骑手',
  skilled: '熟手',
  manager: '站长',
};

export function emptyRider(): RiderProgress {
  return { totalOrders: 0, starSum: 0, weeks: {} };
}

/** 把一周订单按现实秒归到第几周（0 起；一周 = 112 现实分钟）。负时间夹到第 0 周。 */
export function weekIndexOf(atSeconds: number): number {
  return Math.max(0, Math.floor(atSeconds / GAME_WEEK_REAL_SECONDS));
}

/**
 * 记一笔已送达的订单（纯函数，不改入参）。
 * `stars` 与 `onTime` 直接取 D1 `scoreOrder()` 的结果，调用方不要另算。
 */
export function applyDelivery(
  progress: RiderProgress,
  delivery: { stars: number; onTime: boolean; atSeconds: number },
): RiderProgress {
  const week = weekIndexOf(delivery.atSeconds);
  const previous = progress.weeks[week] ?? { onTime: 0, total: 0 };
  const weeks: Record<number, RiderWeek> = {
    ...progress.weeks,
    [week]: { onTime: previous.onTime + (delivery.onTime ? 1 : 0), total: previous.total + 1 },
  };
  return {
    totalOrders: progress.totalOrders + 1,
    starSum: progress.starSum + Math.max(0, delivery.stars),
    weeks,
  };
}

/** 平均星级；没有订单时返回 null。 */
export function averageRating(progress: RiderProgress): number | null {
  if (progress.totalOrders === 0) return null;
  return progress.starSum / progress.totalOrders;
}

/** 某周准时率；该周没有订单返回 null。 */
export function weekPunctuality(progress: RiderProgress, week: number): number | null {
  const entry = progress.weeks[week];
  if (!entry || entry.total === 0) return null;
  return entry.onTime / entry.total;
}

/**
 * 以「最近一个有订单的周」为结尾，向前数连续几周准时率 ≥ min。
 * 中间遇到没有订单的周按断档处理（不算达标，也不继续往前数）——空周不代表准时。
 */
export function consecutivePunctualWeeks(progress: RiderProgress, min: number = RIDER_STAGE.weeklyPunctuality): number {
  const weeksWithData = Object.keys(progress.weeks).map(Number).filter(week => (progress.weeks[week]?.total ?? 0) > 0);
  if (!weeksWithData.length) return 0;
  const newest = Math.max(...weeksWithData);
  let streak = 0;
  for (let week = newest; week >= 0; week -= 1) {
    const ratio = weekPunctuality(progress, week);
    if (ratio === null || ratio + 1e-9 < min) break;
    streak += 1;
  }
  return streak;
}

export interface RiderStageResult {
  stage: RiderStage;
  rating: number | null;
  punctualWeeks: number;
  /** 逐条门槛是否达标，方便 UI 显示差多少。 */
  checks: {
    skilledOrders: boolean;
    skilledRating: boolean;
    managerOrders: boolean;
    managerPunctuality: boolean;
  };
}

/** 当前阶段（取已达成的最高阶段）与逐条门槛。 */
export function riderStage(progress: RiderProgress): RiderStageResult {
  const rating = averageRating(progress);
  const punctualWeeks = consecutivePunctualWeeks(progress);
  const checks = {
    skilledOrders: progress.totalOrders >= RIDER_STAGE.skilledOrders,
    skilledRating: rating !== null && rating + 1e-9 >= RIDER_STAGE.skilledRating,
    managerOrders: progress.totalOrders >= RIDER_STAGE.managerOrders,
    managerPunctuality: punctualWeeks >= RIDER_STAGE.managerConsecutiveWeeks,
  };
  let stage: RiderStage = 'novice';
  if (checks.skilledOrders && checks.skilledRating) stage = 'skilled';
  if (checks.managerOrders && checks.managerPunctuality) stage = 'manager';
  return { stage, rating, punctualWeeks, checks };
}

/** 站长不再亲自跑也不影响收入来源，但**仍可手动跑**（设计 §4A：被动抽成，仍可手动跑）。 */
export function canManuallyRide(_stage: RiderStage): true {
  return true;
}

/**
 * 站点被动抽成：`ratePerOrder` 由调用方（经济配置）给，模块不写死一个拍出来的单价。
 * 四舍五入到 0.5 元，与收入口径一致。
 */
export function commissionIncome(weeklyOrders: number, ratePerOrder: number): number {
  if (weeklyOrders <= 0 || ratePerOrder <= 0) return 0;
  return roundHalf(weeklyOrders * ratePerOrder);
}
