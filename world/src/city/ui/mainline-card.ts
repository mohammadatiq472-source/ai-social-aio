import { GAME_DAY_REAL_SECONDS, Mainline, RENT_SCHEDULE, dayOf, hourOf } from '../../game/mainline';

export interface WeeklyNotice {
  title: string;
  body: string;
  urgent: boolean;
}

/** 锁屏通知里的周租提示：到期前 1 天起提醒；欠租时写清欠额与宽限。 */
export function weeklyRentNotice(mainline: Mainline, realSeconds: number): WeeklyNotice | null {
  const state = mainline.state;
  const dueAt = RENT_SCHEDULE.nextDueAfter(realSeconds);
  const daysLeft = (dueAt - realSeconds) / GAME_DAY_REAL_SECONDS;
  if (state.arrears > 0) {
    return {
      title: '房租欠款',
      body: `欠 ¥${state.arrears}，宽限到第 ${dayOf(state.arrearsDeadline ?? realSeconds)} 天`,
      urgent: true,
    };
  }
  if (daysLeft > 1) return null;
  return {
    title: '周租到期',
    body: `周日 23:00 扣 ¥${mainline.home.weeklyRent}（${mainline.home.label}）`,
    urgent: daysLeft <= 0.25,
  };
}

export const HUAQIANGBEI_CHOICES = {
  stock: { label: '进货', cost: 200, moodDelta: -4, incomeRange: [150, 320] as const },
  haggle: { label: '砍价', cost: 0, moodDelta: -2, incomeRange: [0, 180] as const },
} as const;

export type HuaqiangbeiChoice = keyof typeof HUAQIANGBEI_CHOICES;

export interface HuaqiangbeiOutcome {
  choice: HuaqiangbeiChoice;
  money: number;
  mood: number;
  income: number;
}

/** 华强北卡的结果只改钱和心情（用户定：首版不做场景、不伪造档口）。收入由调用方给的随机数决定，便于确定性测试。 */
export function resolveHuaqiangbei(mainline: Mainline, choice: HuaqiangbeiChoice, roll: number): HuaqiangbeiOutcome | null {
  const spec = HUAQIANGBEI_CHOICES[choice];
  if (spec.cost > 0 && !mainline.spendMoney(spec.cost)) return null;
  const [low, high] = spec.incomeRange;
  const income = Math.round(low + (high - low) * Math.min(1, Math.max(0, roll)));
  mainline.addMoney(income);
  mainline.changeMood(spec.moodDelta);
  return { choice, money: mainline.state.money, mood: mainline.state.mood, income };
}

export function lifeCardHeader(mainline: Mainline, realSeconds: number): string {
  // hourOf 返回 0–24 的小数（游戏时钟连续走）；显示取整，否则会写出 "8.043:00"。
  const hour = Math.floor(hourOf(realSeconds));
  return `第 ${mainline.week} 周 · 第 ${dayOf(realSeconds)} 天 ${String(hour).padStart(2, '0')}:00`;
}
