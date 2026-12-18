/**
 * 送外卖 D1（T-128）：订单、配送会话、计分。
 *
 * 只做纯逻辑，不碰 DOM / three / 物理；D2 的手机 App、D3 的商家点、D4 的进楼、
 * D5 的天气压力都拿这里的类型和函数，不另造一套订单。
 *
 * 时间口径（用户 2026-11-28 定）：1 游戏日 = 16 现实分钟，1 周 = 112 现实分钟。
 * 这里所有时长都是**现实秒**，D1 不推进时间，只由调用方传 acceptedAt / now。
 *
 * 计分口径（T-123 设计 §3/§5）：
 * - 收入 = 6 + 0.8×km + 楼层×0.3 + 暴雨 2 + 晚高峰 1 + 准时 2，四舍五入到 0.5 元；
 * - 超时后按分钟线性扣：deadline 时全额，deadline+180s 时归零；**不判失败**；
 * - 每超时 60s 星级 −0.5；deadline+180s 后再 −1；每次碰撞 −0.5（最多 −2）；弃单 −1；
 * - 撞车只记事实（不改变车辆手感），弃单只在未取餐时允许。
 */

export const GAME_DAY_REAL_SECONDS = 16 * 60;
export const GAME_WEEK_REAL_MINUTES = 112;
export const GAME_WEEK_REAL_SECONDS = GAME_WEEK_REAL_MINUTES * 60;
export const DELIVERY_SPEED_MPS = 6.8;
export const PICKUP_SECONDS = 45;
export const DELIVERY_BUFFER_SECONDS = 45;
export const LATE_ZERO_INCOME_SECONDS = 180;

export type AddressKind = 'office' | 'residential' | 'village';

export interface DeliveryBuilding {
  id: string;
  name?: string;
  height: number;
  /** futian/nanshan 数据里的 category（tower/office/residential/urban_village/...）。 */
  category?: string;
  /** 楼体中心（世界米制）；D1 不依赖几何。 */
  x: number;
  z: number;
}

export interface DeliveryMerchant {
  id: string;
  name: string;
  buildingId: string;
  x: number;
  z: number;
}

export interface DeliveryData {
  merchants: readonly DeliveryMerchant[];
  buildings: readonly DeliveryBuilding[];
  /** 可选：由 RoadGraph 算出的公里数；缺省用商家→楼中心的直线距离。 */
  routeKm?: (merchant: DeliveryMerchant, building: DeliveryBuilding) => number;
  /** 可选：D4 的进楼耗时（秒）；缺省 0。 */
  entrySeconds?: (address: DeliveryAddress) => number;
}

export interface DeliveryAddress {
  buildingId: string;
  name: string;
  kind: AddressKind;
  category: string;
  /** 1 起；门牌/楼层是确定性生成，不手填。 */
  floor: number;
  floors: number;
  x: number;
  z: number;
}

export interface DeliveryOrder {
  orderNo: string;
  merchant: DeliveryMerchant;
  address: DeliveryAddress;
  /** 路线公里数（由数据/调用方提供，不用直线冒充真实路网）。 */
  routeKm: number;
  /** 接单后到可送达的限时（现实秒）。 */
  deadlineSeconds: number;
  /** 准时且无天气加价的预计收入（手机 App 用来显示）。 */
  expectedIncome: number;
}

export type SessionPhase = 'accepted' | 'picked' | 'delivered' | 'abandoned';

export interface DeliveryConditions {
  /** 暴雨：行驶段 ×1.15、收入 +2。 */
  rain?: boolean;
  /** 晚高峰：deadline ×1.2、收入 +1。 */
  peak?: boolean;
}

export interface OrderScore {
  orderNo: string;
  income: number;
  stars: number;
  elapsedSeconds: number;
  lateSeconds: number;
  onTime: boolean;
  /** 超过 deadline 但不失败；超过 deadline+180s 时收入 0。 */
  timedOut: boolean;
  severeTimeout: boolean;
  abandoned: boolean;
  collisions: number;
  baseIncome: number;
  /** 超时线性扣掉的钱（正数）。 */
  lateDeduction: number;
}

const ADDRESS_KINDS: readonly AddressKind[] = ['office', 'residential', 'village'];
const KIND_CODE: Record<AddressKind, string> = { office: 'O', residential: 'R', village: 'V' };

export function kindOfCategory(category: string | undefined): AddressKind | null {
  if (category === 'tower' || category === 'office' || category === 'civic') return 'office';
  if (category === 'residential') return 'residential';
  if (category === 'urban_village') return 'village';
  return null;
}

function hash32(value: string | number): number {
  let h = 2166136261;
  const text = String(value);
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function roundHalf(value: number): number {
  return Math.round(value * 2) / 2;
}

export function floorsOf(height: number): number {
  return Math.max(2, Math.round(height / 3.3));
}

/** 按小时/路线给限时；暴雨 ×1.15、晚高峰 ×1.2 只作用于行驶段。 */
export function deadlineSeconds(
  routeKm: number,
  entry = 0,
  conditions: DeliveryConditions = {},
): number {
  const driving = routeKm * 1000 / DELIVERY_SPEED_MPS
    * (conditions.rain ? 1.15 : 1);
  const total = (driving + PICKUP_SECONDS + entry + DELIVERY_BUFFER_SECONDS)
    * (conditions.peak ? 1.2 : 1);
  return Math.max(1, Math.round(total));
}

/** 准时且按当前天气的预计收入（不含超时扣）。 */
export function quoteIncome(
  input: Pick<DeliveryOrder, 'routeKm' | 'address' | 'merchant'>,
  conditions: DeliveryConditions = {},
): number {
  const floorBump = input.address.floor * 0.3;
  const base = 6 + 0.8 * input.routeKm + floorBump
    + (conditions.rain ? 2 : 0) + (conditions.peak ? 1 : 0);
  return roundHalf(base);
}

/**
 * 确定性下单：`seed` 相同 → 订单完全相同。
 * 三类地址按 seed 轮转（office/residential/village），保证 30 个样本里每类都出现；
 * 商家与楼由 hash 选，楼层由 `hash(orderNo+buildingId)` 决定。
 */
export function nextOrder(seed: number, data: DeliveryData): DeliveryOrder {
  if (!data.merchants.length) throw new Error('delivery: 没有商家');
  if (!data.buildings.length) throw new Error('delivery: 没有可送楼');
  const kind = ADDRESS_KINDS[((seed % 3) + 3) % 3]!;
  const merchant = data.merchants[hash32(seed) % data.merchants.length]!;

  const candidates = data.buildings.filter(building => kindOfCategory(building.category) === kind);
  const pool = candidates.length ? candidates : data.buildings;
  const building = pool[hash32(`${seed}:${kind}`) % pool.length]!;
  const addressKind = kindOfCategory(building.category) ?? kind;
  const floors = floorsOf(building.height);
  const floor = (hash32(`${seed}:${building.id}`) % floors) + 1;
  const routeKm = data.routeKm
    ? data.routeKm(merchant, building)
    : Math.hypot(merchant.x - building.x, merchant.z - building.z) / 1000;
  const address: DeliveryAddress = {
    buildingId: building.id,
    name: building.name ?? `${addressKind} · 楼${building.id.slice(-5)}`,
    kind: addressKind,
    category: building.category ?? addressKind,
    floor,
    floors,
    x: building.x,
    z: building.z,
  };
  const orderNo = `SZ-${String(seed).padStart(4, '0')}-${KIND_CODE[addressKind]}`;
  const order: DeliveryOrder = {
    orderNo,
    merchant,
    address,
    routeKm,
    deadlineSeconds: deadlineSeconds(routeKm, data.entrySeconds?.(address) ?? 0),
    expectedIncome: 0,
  };
  order.expectedIncome = roundHalf(quoteIncome(order) + 2);
  return order;
}

/** 一单的最终计分（纯函数）。`deliveredAt/acceptedAt` 都是现实秒。 */
export function scoreOrder(
  order: DeliveryOrder,
  acceptedAt: number,
  deliveredAt: number,
  collisions = 0,
  conditions: DeliveryConditions = {},
): OrderScore {
  const elapsed = Math.max(0, deliveredAt - acceptedAt);
  const late = Math.max(0, elapsed - order.deadlineSeconds);
  const onTime = late === 0;
  const severe = late >= LATE_ZERO_INCOME_SECONDS;
  const base = quoteIncome(order, conditions) + (onTime ? 2 : 0);
  const factor = onTime ? 1 : Math.max(0, 1 - late / LATE_ZERO_INCOME_SECONDS);
  const income = severe ? 0 : roundHalf(base * factor);
  const latePenalty = Math.floor(late / 60) * 0.5;
  const collisionPenalty = Math.min(2, Math.max(0, collisions) * 0.5);
  const severePenalty = severe ? 1 : 0;
  return {
    orderNo: order.orderNo,
    income,
    stars: Math.max(1, 5 - latePenalty - collisionPenalty - severePenalty),
    elapsedSeconds: elapsed,
    lateSeconds: late,
    onTime,
    timedOut: !onTime,
    severeTimeout: severe,
    abandoned: false,
    collisions: Math.max(0, collisions),
    baseIncome: roundHalf(base),
    lateDeduction: roundHalf(base - income),
  };
}

/**
 * 配送会话：接单 → （到商家）取餐 → 送达；弃单只允许在取餐前。
 * 时间由调用方注入（现实秒），不读 performance.now，便于单测与离线重放。
 */
export class DeliverySession {
  readonly order: DeliveryOrder;
  readonly acceptedAt: number;
  private readonly conditions: DeliveryConditions;
  phase: SessionPhase = 'accepted';
  pickedAt: number | null = null;
  deliveredAt: number | null = null;
  collisions = 0;
  result: OrderScore | null = null;

  constructor(order: DeliveryOrder, acceptedAt: number, conditions: DeliveryConditions = {}) {
    this.order = order;
    this.acceptedAt = acceptedAt;
    this.conditions = conditions;
  }

  /** 只有真在商家 3m 内才允许取餐；否则返回 false 且不改状态。 */
  pickup(now: number, atMerchant: boolean): boolean {
    if (this.phase !== 'accepted' || !atMerchant) return false;
    this.phase = 'picked';
    this.pickedAt = Math.max(now, this.acceptedAt);
    return true;
  }

  /** 撞车只记事实；评分时一次 −0.5（最多 −2），不碰车辆手感。 */
  recordCollision(): void {
    if (this.phase === 'accepted' || this.phase === 'picked') this.collisions += 1;
  }

  /** 送达才计分；未取餐直接返回 null（餐不在手上）。 */
  deliver(now: number): OrderScore | null {
    if (this.phase !== 'picked') return null;
    this.phase = 'delivered';
    this.deliveredAt = Math.max(now, this.pickedAt ?? this.acceptedAt);
    this.result = scoreOrder(this.order, this.acceptedAt, this.deliveredAt, this.collisions, this.conditions);
    return this.result;
  }

  /** 弃单只在未取餐时允许；0 收入、星级 −1。 */
  abandon(now: number): OrderScore | null {
    if (this.phase !== 'accepted') return null;
    this.phase = 'abandoned';
    this.deliveredAt = Math.max(now, this.acceptedAt);
    this.result = {
      orderNo: this.order.orderNo,
      income: 0,
      stars: 4,
      elapsedSeconds: this.deliveredAt - this.acceptedAt,
      lateSeconds: 0,
      onTime: false,
      timedOut: false,
      severeTimeout: false,
      abandoned: true,
      collisions: this.collisions,
      baseIncome: 0,
      lateDeduction: 0,
    };
    return this.result;
  }

  elapsedSeconds(now: number): number {
    return Math.max(0, now - this.acceptedAt);
  }
}