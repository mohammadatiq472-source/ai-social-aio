/**
 * 表世界主线 M6（T-138）：自由线 + 搬家小游戏。
 *
 * 只做纯逻辑，不碰 DOM / three：
 * - 拍照 / 夜跑 / 看日落 / 周末梧桐山（手机卡）加心情，单日同一活动一次、心情封顶 100；
 * - 搬家：选 6 件物品、超重按 ¥5/kg 扣钱；押金/周租由 T-134 的 `HOMES` 切换；
 * - 梧桐山当前场景未接入，只给手机卡数据，不伪造山体/攀爬。
 */
import { HOMES, type HomeId, type Mainline } from './mainline';

export type FreedomActivity = 'photo' | 'night-run' | 'sunset' | 'weekend-hike';

export interface FreedomEvent {
  id: string;
  activity: FreedomActivity;
  label: string;
  /** 心情加成；mainline 会夹到 0–100。 */
  mood: number;
  hint: string;
}

export const FREEDOM_EVENTS: Readonly<Record<FreedomActivity, FreedomEvent>> = {
  photo: {
    id: 'freedom/photo', activity: 'photo', label: '拍照', mood: 6,
    hint: '在拍照点按快门，构图越好心情越多。',
  },
  'night-run': {
    id: 'freedom/night-run', activity: 'night-run', label: '夜跑', mood: 8,
    hint: '沿地面蓝线跑 1.5km，配速达标加心情。',
  },
  sunset: {
    id: 'freedom/sunset', activity: 'sunset', label: '看日落', mood: 10,
    hint: '黄昏到深圳湾大桥看日落。',
  },
  'weekend-hike': {
    id: 'freedom/weekend-wutong', activity: 'weekend-hike', label: '周末去梧桐山', mood: 12,
    hint: '手机卡；梧桐山场景未接入，不伪造山体。',
  },
};

export interface FreedomResult {
  ok: boolean;
  activity: FreedomActivity;
  reward: number;
  mood: number;
  reason?: 'already-today';
}

/** 自由线：每游戏日每种活动一次；心情由 mainline 统一夹取。 */
export class Freedom {
  private readonly lastDay = new Map<FreedomActivity, number>();

  constructor(private readonly mainline: Mainline) {}

  run(activity: FreedomActivity): FreedomResult {
    const event = FREEDOM_EVENTS[activity];
    const day = this.mainline.day;
    if (this.lastDay.get(activity) === day) {
      return { ok: false, activity, reward: 0, mood: this.mainline.state.mood, reason: 'already-today' };
    }
    this.lastDay.set(activity, day);
    this.mainline.changeMood(event.mood);
    return { ok: true, activity, reward: event.mood, mood: this.mainline.state.mood };
  }

  /** 手机里的「周末去梧桐山」卡：只是入口数据，没有场景/几何。 */
  weekendCard(): {
    id: string; title: string; body: string; activity: 'weekend-hike'; mood: number; scene: null;
  } {
    const event = FREEDOM_EVENTS['weekend-hike'];
    return {
      id: event.id,
      title: event.label,
      body: event.hint,
      activity: 'weekend-hike',
      mood: event.mood,
      scene: null,
    };
  }
}

export interface MovingItem {
  id: string;
  label: string;
  weightKg: number;
}

/** 8 件里挑 6 件打包；重量决定是否超重。 */
export const MOVING_ITEMS: readonly MovingItem[] = [
  { id: 'bedding', label: '床单被子', weightKg: 3 },
  { id: 'clothes', label: '当季衣服', weightKg: 4 },
  { id: 'pot', label: '电饭锅', weightKg: 2 },
  { id: 'books', label: '一箱书', weightKg: 6 },
  { id: 'laptop', label: '电脑', weightKg: 2 },
  { id: 'albums', label: '相册', weightKg: 1 },
  { id: 'shoes', label: '球鞋', weightKg: 2 },
  { id: 'plant', label: '绿植', weightKg: 4 },
];

export const MOVING_PACK_SIZE = 6;
export const MOVING_WEIGHT_LIMIT_KG = 15;
export const OVERWEIGHT_YUAN_PER_KG = 5;

export interface MovingPlan {
  home: HomeId;
  items: MovingItem[];
  count: number;
  totalWeightKg: number;
  overweightKg: number;
  overweightFee: number;
  deposit: number;
  totalCost: number;
  weeklyRent: number;
}

export function planMoving(home: HomeId, itemIds: readonly string[]): MovingPlan | null {
  if (itemIds.length !== MOVING_PACK_SIZE || new Set(itemIds).size !== MOVING_PACK_SIZE) return null;
  const byId = new Map(MOVING_ITEMS.map(item => [item.id, item]));
  const items: MovingItem[] = [];
  for (const id of itemIds) {
    const item = byId.get(id);
    if (!item) return null;
    items.push(item);
  }
  const totalWeightKg = items.reduce((sum, item) => sum + item.weightKg, 0);
  const overweightKg = Math.max(0, totalWeightKg - MOVING_WEIGHT_LIMIT_KG);
  const overweightFee = Math.ceil(overweightKg * OVERWEIGHT_YUAN_PER_KG);
  const deposit = HOMES[home].deposit;
  return {
    home,
    items,
    count: items.length,
    totalWeightKg,
    overweightKg,
    overweightFee,
    deposit,
    totalCost: deposit + overweightFee,
    weeklyRent: HOMES[home].weeklyRent,
  };
}

export type MoveFailure = 'invalid-packing' | 'locked' | 'money';

export interface MoveResult {
  ok: boolean;
  plan: MovingPlan | null;
  failure?: MoveFailure;
  home: HomeId;
  money: number;
  weeklyRent: number;
}

/**
 * 打包 6 件 → 查搬家门槛 → 扣押金 → 扣超重费。
 * `Mainline.moveTo()` 负责门槛/押金；这里先查总价（押金+超重费），避免扣完押金付不起超重费。
 */
export function packAndMove(mainline: Mainline, home: HomeId, itemIds: readonly string[]): MoveResult {
  const plan = planMoving(home, itemIds);
  const current = {
    ok: false, plan, home: mainline.state.home,
    money: mainline.state.money, weeklyRent: HOMES[mainline.state.home].weeklyRent,
  } as MoveResult;
  if (!plan) return { ...current, failure: 'invalid-packing' };
  if (!mainline.canMoveTo(home)) return { ...current, failure: 'locked' };
  if (mainline.state.money < plan.totalCost) return { ...current, failure: 'money' };

  if (!mainline.moveTo(home)) return { ...current, failure: 'locked' };
  if (plan.overweightFee > 0) mainline.spendMoney(plan.overweightFee);
  return {
    ok: true,
    plan,
    home,
    money: mainline.state.money,
    weeklyRent: HOMES[home].weeklyRent,
  };
}