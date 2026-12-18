/**
 * 送外卖 D4（T-131）：进楼等待（电梯 / 楼梯，不做 3D 电梯）。
 *
 * 只做纯逻辑：给定订单地址与“当前是否目标楼门口”，算进楼方式、要等多少秒、
 * 以及计时条每帧的进度。DOM / main / 手机上的计时条由接口申请接线。
 *
 * 用户已定：电梯不做 3D；写字楼等电梯 ≥5s；住宅按楼高分流（D4 任务口径：
 * ≤6 层爬楼、>6 层电梯）；城中村没有电梯，按 2–4 层楼梯计秒。
 * 走错楼只给「不是这栋」，不创建会话、不进入、不扣分。
 */
import type { DeliveryAddress, DeliveryOrder } from './delivery';

export type EntryMode = 'elevator' | 'stairs';

export const ELEVATOR_BASE_SECONDS = 6;
export const ELEVATOR_SECONDS_PER_FLOOR = 0.6;
/** D4 任务口径：住宅 >6 层才等电梯；≤6 层走楼梯。 */
export const RESIDENTIAL_ELEVATOR_MIN_FLOOR = 7;
export const STAIRS_BASE_SECONDS = 4;
export const STAIRS_SECONDS_PER_FLOOR = 0.8;
export const VILLAGE_MIN_FLOORS = 2;
export const VILLAGE_MAX_FLOORS = 4;
export const VILLAGE_SECONDS_PER_FLOOR = 3.5;

export interface EntryPlan {
  mode: EntryMode;
  /** 实际等待/攀爬的层数（写字楼/住宅=订单楼层；城中村夹到 2–4）。 */
  floors: number;
  /** 计时条总时长（秒，保留 1 位小数）。 */
  seconds: number;
  label: string;
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** 三类楼的进楼方案；纯函数，D1 的 address 直接喂。 */
export function entryPlan(address: Pick<DeliveryAddress, 'kind' | 'floor'>): EntryPlan {
  const floor = Math.max(1, Math.floor(address.floor));
  if (address.kind === 'office') {
    const seconds = round1(ELEVATOR_BASE_SECONDS + floor * ELEVATOR_SECONDS_PER_FLOOR);
    return { mode: 'elevator', floors: floor, seconds, label: `等电梯 · ${floor}F` };
  }
  if (address.kind === 'residential') {
    if (floor >= RESIDENTIAL_ELEVATOR_MIN_FLOOR) {
      const seconds = round1(ELEVATOR_BASE_SECONDS + floor * ELEVATOR_SECONDS_PER_FLOOR);
      return { mode: 'elevator', floors: floor, seconds, label: `等电梯 · ${floor}F` };
    }
    const seconds = round1(STAIRS_BASE_SECONDS + (floor - 1) * STAIRS_SECONDS_PER_FLOOR);
    return { mode: 'stairs', floors: floor, seconds, label: `爬楼梯 · ${floor}F` };
  }
  const climb = Math.min(VILLAGE_MAX_FLOORS, Math.max(VILLAGE_MIN_FLOORS, floor));
  const seconds = round1(climb * VILLAGE_SECONDS_PER_FLOOR);
  return { mode: 'stairs', floors: climb, seconds, label: `爬楼 · ${climb}F` };
}

export type EntryStartStatus = 'started' | 'wrong-building' | 'not-at-door';

export interface EntryStart {
  status: EntryStartStatus;
  message: string | null;
  session: DeliveryEntrySession | null;
}

export interface EntryTick {
  status: 'waiting' | 'done';
  /** 0–1，按秒线性。 */
  progress: number;
  remainingSeconds: number;
  label: string;
}

/**
 * 门口按 E：只有目标楼门口才创建会话。
 * `buildingId` 是玩家当前所在楼；`atDoor` 由 D3 的 address 互动点半径决定。
 */
export function startDeliveryEntry(
  order: Pick<DeliveryOrder, 'address'>,
  buildingId: string,
  atDoor: boolean,
  now: number,
): EntryStart {
  if (buildingId !== order.address.buildingId) {
    return { status: 'wrong-building', message: '不是这栋', session: null };
  }
  if (!atDoor) {
    return { status: 'not-at-door', message: null, session: null };
  }
  return { status: 'started', message: null, session: new DeliveryEntrySession(order.address, now) };
}

export class DeliveryEntrySession {
  readonly plan: EntryPlan;
  readonly startedAt: number;

  constructor(address: Pick<DeliveryAddress, 'kind' | 'floor'>, now: number) {
    this.plan = entryPlan(address);
    this.startedAt = now;
  }

  elapsedSeconds(now: number): number {
    return Math.max(0, now - this.startedAt);
  }

  tick(now: number): EntryTick {
    const elapsed = this.elapsedSeconds(now);
    const progress = Math.min(1, Math.max(0, elapsed / this.plan.seconds));
    const done = elapsed >= this.plan.seconds;
    return {
      status: done ? 'done' : 'waiting',
      progress,
      remainingSeconds: round1(Math.max(0, this.plan.seconds - elapsed)),
      label: this.plan.label,
    };
  }
}