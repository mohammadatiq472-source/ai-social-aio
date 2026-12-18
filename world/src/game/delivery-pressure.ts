/**
 * 送外卖 D5（T-132）：雨天 / 晚高峰 / 顺路双单 / 离线不退钱。
 *
 * 只做纯逻辑，不碰 DOM / three / 物理；数值口径来自 T-123 设计 §3/§5：
 * - 暴雨：行驶段 ×1.15，收入 +2；晚高峰：整体时限 ×1.2，收入 +1；
 * - 顺路双单：第二单取餐点距第一商家 ≤120m、收货点距第一地址 ≤300m、绕路 ≤350m；
 *   两单合并计时，收入各按 90% 计；最多 2 单；
 * - 偏离路线 >40m 的里程不计收入；逆行 / 闯红灯**没有任何加成**（设计 §5 明说不奖励）；
 * - 断线 / 刷新：时间照走（deadline 不重置）、不退钱也不吞钱，回来按真实经过时间继续判。
 *
 * 不重造订单：类型和单笔时限 / 收入都复用 D1（`./delivery`），这里只加"压力"这一层，
 * 避免两份公式各自漂移（T-128 的注释也这么要求）。
 */
import {
  DELIVERY_BUFFER_SECONDS,
  DELIVERY_SPEED_MPS,
  PICKUP_SECONDS,
  deadlineSeconds,
  quoteIncome,
  type DeliveryConditions,
  type DeliveryOrder,
} from './delivery';

/** 暴雨 / 晚高峰的系数与加价（设计 §3）。 */
export const PRESSURE = {
  rainDrivingFactor: 1.15,
  rainIncomeBonus: 2,
  peakDeadlineFactor: 1.2,
  peakIncomeBonus: 1,
} as const;

/** 顺路双单的门槛（设计 §3）。 */
export const DOUBLE_ORDER = {
  maxOrders: 2,
  pickupGapM: 120,
  dropGapM: 300,
  maxDetourM: 350,
  incomeFactor: 0.9,
} as const;

/** 偏离路线超过这个距离的里程不计收入（设计 §5）。 */
export const OFF_ROUTE_TOLERANCE_M = 40;

export interface EnvironmentFlags {
  rain: boolean;
  peak: boolean;
}

/** 从只读环境（PhoneHost.environment）取两个开关，映射成 D1 的 DeliveryConditions。 */
export function pressureFromEnvironment(environment: EnvironmentFlags): DeliveryConditions {
  return { rain: environment.rain, peak: environment.peak };
}

/**
 * 从现有灯光预设判定压力：暴雨看 `preset.rain > 0`，晚高峰看预设名 `dusk`。
 * 只读，不改 lighting 模块（T-123 设计 §3「天气/时段」）。
 */
export function environmentFromLighting(
  presetName: string,
  preset: { rain?: number } | null | undefined,
): EnvironmentFlags {
  return { rain: (preset?.rain ?? 0) > 0, peak: presetName === 'dusk' };
}

function gapM(a: { x: number; z: number }, b: { x: number; z: number }): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

export interface PairingPlan {
  ok: boolean;
  /** 取餐点两商家直线距离（米）。 */
  pickupGapM: number;
  /** 两个收货点直线距离（米）。 */
  dropGapM: number;
  /** 绕路（米）：默认按「先绕去第二商家再送第一单」的直线增量估算，可用 options.detourM 传路网实测值。 */
  detourM: number;
  /** 不满足的原因，空数组 = 可以拼单。 */
  reasons: ('orders' | 'pickup' | 'drop' | 'detour')[];
}

/**
 * 顺路双单是否成立。纯几何判断，不读路网；路网真实绕路请由调用方算好传 `detourM`。
 * 边界按「≤」算（120.0m / 300.0m / 350.0m 都算通过）。
 */
export function pairingPlan(
  first: DeliveryOrder,
  second: DeliveryOrder,
  options: { detourM?: number; currentCount?: number } = {},
): PairingPlan {
  const pickupGap = gapM(first.merchant, second.merchant);
  const dropGap = gapM(first.address, second.address);
  const detour = options.detourM
    ?? (pickupGap + gapM(second.merchant, second.address)) - gapM(first.merchant, first.address);
  const reasons: PairingPlan['reasons'] = [];
  if ((options.currentCount ?? 1) >= DOUBLE_ORDER.maxOrders) reasons.push('orders');
  if (pickupGap > DOUBLE_ORDER.pickupGapM) reasons.push('pickup');
  if (dropGap > DOUBLE_ORDER.dropGapM) reasons.push('drop');
  if (detour > DOUBLE_ORDER.maxDetourM) reasons.push('detour');
  return { ok: reasons.length === 0, pickupGapM: pickupGap, dropGapM: dropGap, detourM: detour, reasons };
}

export interface CombinedTiming {
  /** 合并后的时限（现实秒），已过暴雨/晚高峰系数。 */
  deadlineSeconds: number;
  /** 每单收入系数（设计 §3：双单各按 90%）。 */
  incomeFactor: number;
  /** 合并里程（公里）：第一单路线 + 两商家之间 + 第二单路线。 */
  routeKm: number;
}

/**
 * 两单合并计时：一次取餐 + 一次绕路取第二单 + 两次上楼 + 单份缓冲。
 * `entryFirst/entrySecond` 是 D4 的进楼耗时（电梯/楼梯），缺省 0。
 */
export function combinedTiming(
  first: DeliveryOrder,
  second: DeliveryOrder,
  conditions: DeliveryConditions = {},
  options: { interMerchantKm?: number; entryFirst?: number; entrySecond?: number } = {},
): CombinedTiming {
  const legKm = options.interMerchantKm ?? gapM(first.merchant, second.merchant) / 1000;
  const routeKm = first.routeKm + legKm + second.routeKm;
  const driving = routeKm * 1000 / DELIVERY_SPEED_MPS * (conditions.rain ? PRESSURE.rainDrivingFactor : 1);
  const total = (driving + PICKUP_SECONDS * 2 + (options.entryFirst ?? 0) + (options.entrySecond ?? 0)
    + DELIVERY_BUFFER_SECONDS) * (conditions.peak ? PRESSURE.peakDeadlineFactor : 1);
  return {
    deadlineSeconds: Math.max(1, Math.round(total)),
    incomeFactor: DOUBLE_ORDER.incomeFactor,
    routeKm,
  };
}

/** 单笔报价（复用 D1），仅在这里强调暴雨/晚高峰的加价项。 */
export function pressuredQuote(
  order: Pick<DeliveryOrder, 'routeKm' | 'address' | 'merchant'>,
  conditions: DeliveryConditions = {},
): number {
  return quoteIncome(order, conditions);
}

/** 单笔时限（复用 D1），供测试确认系数边界。 */
export function pressuredDeadline(
  routeKm: number,
  entry = 0,
  conditions: DeliveryConditions = {},
): number {
  return deadlineSeconds(routeKm, entry, conditions);
}

/**
 * 计收入的行驶里程：只有路线内的里程算钱，偏离路线 >40m 的额外里程一律不算。
 * 这条就是「逆行 / 闯红灯没有加成」的落地方式——不存在"抄近道多赚"的路径。
 */
export function billableKm(routeKm: number, riddenKm: number): number {
  return Math.max(0, Math.min(routeKm, riddenKm));
}

/** 违规加成一律为 0（设计 §5：逆行/闯红灯不奖励）。保留函数是为了让调用方明确传参而不留想象空间。 */
export function violationIncomeBonus(_kind: 'redLight' | 'wrongWay' | 'sidewalk'): number {
  return 0;
}

export interface ReloadResume {
  /** 从接单到现在的真实经过秒数（断线期间照走）。 */
  elapsedSeconds: number;
  /** 剩余秒数（可为负 = 已超时多少秒）。 */
  remainingSeconds: number;
  lateSeconds: number;
  /** 已超时（超过 deadline）。 */
  timedOut: boolean;
  /** 超过 deadline+180s，本单失败。 */
  failed: boolean;
  /** 断线不退钱：返回恒为 false，提示调用方不要发放退款。 */
  refunded: false;
}

/**
 * 刷新 / 断线重连：时间只增不减，deadline 不重置，退钱恒为 false。
 * 收入结算仍由 `scoreOrder(order, acceptedAt, deliveredAt, ...)` 统一算，避免两份公式。
 */
export function resumeAfterReload(
  order: DeliveryOrder,
  acceptedAt: number,
  now: number,
  severeTimeoutSeconds = 180,
): ReloadResume {
  const elapsed = Math.max(0, now - acceptedAt);
  const late = Math.max(0, elapsed - order.deadlineSeconds);
  return {
    elapsedSeconds: elapsed,
    remainingSeconds: order.deadlineSeconds - elapsed,
    lateSeconds: late,
    timedOut: late > 0,
    failed: late >= severeTimeoutSeconds,
    refunded: false,
  };
}
