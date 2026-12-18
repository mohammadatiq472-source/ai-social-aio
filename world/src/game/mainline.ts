/**
 * 表世界主线 M1（T-134）：钱 / 时间 / 心情 + 周租 / 欠租回村 / 搬家 / 第 4 周年终。
 *
 * 纯逻辑，不碰 DOM / three。时间口径沿用 D1：1 游戏日 = 16 现实分钟。
 * 开局：钱 ¥300、心情 60、住岗厦村；1 周 = 7 游戏日 = 112 现实分钟；
 * 每周日 23:00 扣租；欠租 3 天宽限，仍欠则回岗厦、心情 −20、进度保留；
 * 第 4 周结算后只有「留在深圳继续玩」，没有回家结局。
 */
import { GAME_DAY_REAL_SECONDS } from './delivery';
export { GAME_DAY_REAL_SECONDS };

export const MAINLINE_WEEK_DAYS = 7;
export const MAINLINE_WEEK_REAL_SECONDS = GAME_DAY_REAL_SECONDS * MAINLINE_WEEK_DAYS;
export const MAINLINE_DAY_START_HOUR = 8;
export const MAINLINE_RENT_HOUR = 23;
/** 08:00 开局 → 周日 23:00 的偏移。 */
export const RENT_OFFSET_REAL_SECONDS =
  (MAINLINE_RENT_HOUR - MAINLINE_DAY_START_HOUR) / 24 * GAME_DAY_REAL_SECONDS;
export const ARREARS_GRACE_REAL_SECONDS = 3 * GAME_DAY_REAL_SECONDS;
/** 第 4 周（28 天）结算。 */
export const FINAL_REAL_SECONDS = 4 * MAINLINE_WEEK_REAL_SECONDS;
export const STARTING_MONEY = 300;
export const STARTING_MOOD = 60;
export const EVICTION_MOOD_PENALTY = 20;

export type HomeId = 'gangxia' | 'new-home' | 'szbay';
export type RouteId = 'rider' | 'worker' | 'founder' | 'free';

export interface HomeSpec {
  id: HomeId;
  label: string;
  weeklyRent: number;
  deposit: number;
  unlockCash: number;
  /** 任一线路达到这个等级才解锁；缺省不限。 */
  unlockLevel?: number;
  /** 需要完成任一条线终章；缺省不需要。 */
  unlockCompletedRoute?: boolean;
}

export const HOMES: Readonly<Record<HomeId, HomeSpec>> = {
  gangxia: { id: 'gangxia', label: '岗厦村 6F 单间', weeklyRent: 280, deposit: 280, unlockCash: 0 },
  'new-home': {
    id: 'new-home', label: '新住宅（一房一厅）', weeklyRent: 650, deposit: 650,
    unlockCash: 2000, unlockLevel: 2,
  },
  szbay: {
    id: 'szbay', label: '深圳湾1号（高层江景）', weeklyRent: 1800, deposit: 1800,
    unlockCash: 8000, unlockCompletedRoute: true,
  },
};

export interface MainlineState {
  money: number;
  /** 0–100。 */
  mood: number;
  /** 从开局 08:00 起的现实秒。 */
  elapsedRealSeconds: number;
  home: HomeId;
  /** 每条线独立等级，可随时切换。 */
  routes: Record<RouteId, number>;
  completedRoutes: Set<RouteId>;
  /** 未缴房租累计。 */
  arrears: number;
  /** 欠租宽限到期时刻（现实秒）；没有欠租时为 null。 */
  arrearsDeadline: number | null;
  /** 第 4 周结算后置 true；之后仍可继续 advance。 */
  finished: boolean;
  /** 用户定：没有回家结局，只有留深。 */
  ending: 'stay-in-shenzhen' | null;
}

export type MainlineEvent =
  | { kind: 'rent-paid'; at: number; day: number; amount: number; home: HomeId }
  | { kind: 'arrears'; at: number; day: number; amount: number; owed: number }
  | { kind: 'evicted'; at: number; day: number; owed: number; from: HomeId }
  | { kind: 'final'; at: number; day: number };

export interface RentSchedule {
  /** 每周日 23:00（第 7/14/21… 游戏日）。 */
  nextDueAfter(realSeconds: number): number;
}

export const RENT_SCHEDULE: RentSchedule = {
  nextDueAfter(realSeconds: number): number {
    let week = Math.floor((realSeconds - RENT_OFFSET_REAL_SECONDS) / MAINLINE_WEEK_REAL_SECONDS) + 1;
    if (week < 1) week = 1;
    let at = RENT_OFFSET_REAL_SECONDS + (week * MAINLINE_WEEK_DAYS - 1) * GAME_DAY_REAL_SECONDS;
    while (at <= realSeconds) {
      week += 1;
      at = RENT_OFFSET_REAL_SECONDS + (week * MAINLINE_WEEK_DAYS - 1) * GAME_DAY_REAL_SECONDS;
    }
    return at;
  },
};

export function dayOf(elapsedRealSeconds: number): number {
  return 1 + Math.floor(Math.max(0, elapsedRealSeconds) / GAME_DAY_REAL_SECONDS);
}

export function weekOf(elapsedRealSeconds: number): number {
  return 1 + Math.floor(Math.max(0, elapsedRealSeconds) / MAINLINE_WEEK_REAL_SECONDS);
}

/** 0–24 的游戏时刻（开局 08:00）。 */
export function hourOf(elapsedRealSeconds: number): number {
  const hours = MAINLINE_DAY_START_HOUR + Math.max(0, elapsedRealSeconds) / GAME_DAY_REAL_SECONDS * 24;
  return ((hours % 24) + 24) % 24;
}

function clampMood(mood: number): number {
  return Math.min(100, Math.max(0, mood));
}

export class Mainline {
  readonly state: MainlineState;

  constructor(initial: Partial<Pick<MainlineState, 'money' | 'mood' | 'home'>> = {}) {
    this.state = {
      money: initial.money ?? STARTING_MONEY,
      mood: clampMood(initial.mood ?? STARTING_MOOD),
      elapsedRealSeconds: 0,
      home: initial.home ?? 'gangxia',
      routes: { rider: 0, worker: 0, founder: 0, free: 0 },
      completedRoutes: new Set(),
      arrears: 0,
      arrearsDeadline: null,
      finished: false,
      ending: null,
    };
  }

  get day(): number { return dayOf(this.state.elapsedRealSeconds); }
  get week(): number { return weekOf(this.state.elapsedRealSeconds); }
  get hour(): number { return hourOf(this.state.elapsedRealSeconds); }
  get home(): HomeSpec { return HOMES[this.state.home]; }

  addMoney(amount: number): number {
    if (Number.isFinite(amount) && amount > 0) this.state.money += amount;
    return this.state.money;
  }

  spendMoney(amount: number): boolean {
    if (!(amount >= 0) || !Number.isFinite(amount) || this.state.money < amount) return false;
    this.state.money -= amount;
    return true;
  }

  changeMood(delta: number): number {
    if (Number.isFinite(delta)) this.state.mood = clampMood(this.state.mood + delta);
    return this.state.mood;
  }

  /** 有欠租时手动补缴；钱不够返回 false。 */
  payArrears(): boolean {
    const owed = this.state.arrears;
    if (owed <= 0) return false;
    if (this.state.money < owed) return false;
    this.state.money -= owed;
    this.state.arrears = 0;
    this.state.arrearsDeadline = null;
    return true;
  }

  private maxRouteLevel(): number {
    return Math.max(this.state.routes.rider, this.state.routes.worker,
      this.state.routes.founder, this.state.routes.free);
  }

  canMoveTo(home: HomeId): boolean {
    if (home === this.state.home) return false;
    const spec = HOMES[home];
    if (this.state.money < spec.unlockCash) return false;
    if (spec.unlockLevel !== undefined && this.maxRouteLevel() < spec.unlockLevel) return false;
    if (spec.unlockCompletedRoute && this.state.completedRoutes.size === 0) return false;
    return this.state.money >= spec.deposit;
  }

  /** 搬家扣押金；资金/等级/终章门槛不满足返回 false。 */
  moveTo(home: HomeId): boolean {
    if (!this.canMoveTo(home)) return false;
    this.state.money -= HOMES[home].deposit;
    this.state.home = home;
    return true;
  }

  setRouteLevel(route: RouteId, level: number): void {
    this.state.routes[route] = Math.max(0, Math.min(99, Math.round(level)));
  }

  completeRoute(route: RouteId): void {
    this.state.completedRoutes.add(route);
    this.state.routes[route] = Math.max(this.state.routes[route], 99);
  }

  /**
   * 推进现实秒，按时间顺序处理：周日 23:00 扣租 → 3 天宽限到期回村；第 4 周结算。
   * 返回这期间发生的事件（手机生活卡/记录用）。事件外的秒直接跳到目标。
   */
  advance(realSeconds: number): MainlineEvent[] {
    const events: MainlineEvent[] = [];
    const duration = Number.isFinite(realSeconds) ? Math.max(0, realSeconds) : 0;
    const target = this.state.elapsedRealSeconds + duration;

    for (;;) {
      const now = this.state.elapsedRealSeconds;
      const candidates: number[] = [];
      const rentAt = RENT_SCHEDULE.nextDueAfter(now);
      if (rentAt <= target) candidates.push(rentAt);
      if (this.state.arrears > 0 && this.state.arrearsDeadline !== null
        && this.state.arrearsDeadline > now && this.state.arrearsDeadline <= target) {
        candidates.push(this.state.arrearsDeadline);
      }
      if (!this.state.finished && FINAL_REAL_SECONDS > now && FINAL_REAL_SECONDS <= target) {
        candidates.push(FINAL_REAL_SECONDS);
      }
      if (!candidates.length) {
        this.state.elapsedRealSeconds = target;
        break;
      }
      const at = Math.min(...candidates);
      this.state.elapsedRealSeconds = at;

      if (at === rentAt) {
        const rent = HOMES[this.state.home].weeklyRent;
        if (this.state.money >= rent) {
          this.state.money -= rent;
          events.push({ kind: 'rent-paid', at, day: this.day, amount: rent, home: this.state.home });
        } else {
          this.state.arrears += rent;
          if (this.state.arrearsDeadline === null) {
            this.state.arrearsDeadline = at + ARREARS_GRACE_REAL_SECONDS;
          }
          events.push({ kind: 'arrears', at, day: this.day, amount: rent, owed: this.state.arrears });
        }
      }
      if (at === this.state.arrearsDeadline && this.state.arrears > 0) {
        const owed = this.state.arrears;
        const from = this.state.home;
        this.state.home = 'gangxia';
        this.state.arrears = 0;
        this.state.arrearsDeadline = null;
        this.state.mood = clampMood(this.state.mood - EVICTION_MOOD_PENALTY);
        events.push({ kind: 'evicted', at, day: this.day, owed, from });
      }
      if (!this.state.finished && at === FINAL_REAL_SECONDS) {
        this.state.finished = true;
        this.state.ending = 'stay-in-shenzhen';
        events.push({ kind: 'final', at, day: this.day });
      }
    }
    return events;
  }
}