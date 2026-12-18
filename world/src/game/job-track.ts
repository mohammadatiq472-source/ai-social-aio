/**
 * 表世界主线 M4（T-137）：打工线——面试 / 工位 / 升职。
 *
 * 只做纯逻辑，不碰 DOM / three / 物理。口径来自主设计 §4B：
 * - 面试：3 道选择题 + 1 道排序题，限时 90s；心情 <30 时通过率下降（§2 心情表）；
 * - 工位：每天 2 次「加班 / 摸鱼」二选一；
 * - 升职：连续 5 天绩效 ≥80 **且** 心情 ≥50（判定的心情取当天结束时的值，由 Mainline 提供）。
 *
 * 面试地点用真实楼：腾讯滨海大厦南/北塔（`way/694152192` / `way/694152193`）、春笋（`way/529272473`），
 * 坐标不写死，单测直接从 `assets/city/nanshan.json` 里核 id 与中心点。
 *
 * 心情不在这里存：加班/摸鱼只返回心情增减，应用到 M1 `Mainline.changeMood()`；
 * 这样钱/时间/心情仍只有一份状态（同 D1、T-136 的做法）。
 */

/** 设计 §4B 的数值（设计没给死的地方标了「推定」，Lead 可改这一处）。 */
export const WORK_TRACK = {
  /** 面试 3 选择 + 1 排序（设计 §4B）。 */
  interviewChoiceCount: 3,
  interviewOrderingCount: 1,
  interviewTimeLimitSeconds: 90,
  /** 通过线：答对比例 ≥75%（推定）。 */
  interviewPassRatio: 0.75,
  /** 心情 <30 时通过线抬高 0.1（对应「面试通过率下降」的确定性实现）。 */
  lowMoodThreshold: 30,
  lowMoodPassRatioPenalty: 0.1,
  /** 工位：每天 2 次二选一（设计 §4B）。 */
  dailyChoices: 2,
  kpiMin: 0,
  kpiMax: 100,
  /** 加班/摸鱼的绩效与心情增减（设计只说「二选一」，数值推定）。 */
  overtime: { kpi: 8, mood: -6 },
  slack: { kpi: -8, mood: 6 },
  /** 升职门槛（设计 §4B）。 */
  promotionDays: 5,
  promotionKpi: 80,
  promotionMood: 50,
} as const;

// ---------------------------------------------------------------------------
// 面试
// ---------------------------------------------------------------------------

export type InterviewQuestion =
  | { kind: 'choice'; id: string; prompt: string; options: readonly string[]; answer: number }
  | { kind: 'ordering'; id: string; prompt: string; items: readonly string[]; answer: readonly number[] };

/** 首版题库：3 选择 + 1 排序（内容只作占位，Lead/文案可替换，不改结构）。 */
export const INTERVIEW_BANK: readonly InterviewQuestion[] = [
  {
    kind: 'choice', id: 'why-sz', prompt: '为什么来深圳？',
    options: ['离家近', '机会多、想在这里扎根', '天气好'], answer: 1,
  },
  {
    kind: 'choice', id: 'team', prompt: '需求临时变更，你怎么办？',
    options: ['照旧按原计划', '先确认优先级再调整排期', '直接加班做完'], answer: 1,
  },
  {
    kind: 'choice', id: 'bug', prompt: '线上出现一个偶发 bug：',
    options: ['先复现并加日志，再修', '等用户反馈更多再说', '重启服务'], answer: 0,
  },
  {
    kind: 'ordering', id: 'flow', prompt: '把一次上线的步骤排好序',
    items: ['写代码', '本地自测', '提交评审', '灰度发布'],
    answer: [0, 1, 2, 3],
  },
];

export type InterviewAnswer = number | readonly number[] | null;

export interface InterviewResult {
  correct: number;
  total: number;
  ratio: number;
  requiredRatio: number;
  passed: boolean;
}

function isCorrect(question: InterviewQuestion, answer: InterviewAnswer): boolean {
  if (answer === null || answer === undefined) return false;
  if (question.kind === 'choice') return answer === question.answer;
  if (!Array.isArray(answer) || answer.length !== question.answer.length) return false;
  return question.answer.every((value, index) => answer[index] === value);
}

/**
 * 面试判分（纯函数）。`answers` 与题库同序，未答用 null。
 * 心情 <30 时通过线抬高 → 同一份答卷在低谷期可能不通过（对应设计「通过率下降」）。
 */
export function scoreInterview(
  answers: readonly InterviewAnswer[],
  mood: number,
  bank: readonly InterviewQuestion[] = INTERVIEW_BANK,
): InterviewResult {
  const correct = bank.reduce((sum, question, index) => sum + (isCorrect(question, answers[index] ?? null) ? 1 : 0), 0);
  const total = bank.length;
  const ratio = total === 0 ? 0 : correct / total;
  const requiredRatio = WORK_TRACK.interviewPassRatio
    + (mood < WORK_TRACK.lowMoodThreshold ? WORK_TRACK.lowMoodPassRatioPenalty : 0);
  return { correct, total, ratio, requiredRatio, passed: ratio + 1e-9 >= requiredRatio };
}

/** 面试地点：真实楼 id（坐标从数据里查，不在代码里写死）。 */
export interface InterviewSite {
  id: 'tencent-south' | 'tencent-north' | 'chunsun';
  name: string;
  scene: 'nanshan';
  buildingId: string;
}

export const INTERVIEW_SITES: readonly InterviewSite[] = [
  { id: 'tencent-south', name: '腾讯滨海大厦 · 南塔', scene: 'nanshan', buildingId: 'way/694152192' },
  { id: 'tencent-north', name: '腾讯滨海大厦 · 北塔', scene: 'nanshan', buildingId: 'way/694152193' },
  { id: 'chunsun', name: '春笋（中国华润大厦）', scene: 'nanshan', buildingId: 'way/529272473' },
];

/** 面试报名门槛（设计 §4B）：骑手线 ≥20 单或完成 D1 章节。 */
export function canAttendInterview(riderOrders: number, riderChapterDone: boolean): boolean {
  return riderChapterDone || riderOrders >= 20;
}

// ---------------------------------------------------------------------------
// 工位：每天 2 次「加班 / 摸鱼」
// ---------------------------------------------------------------------------

export type WorkChoice = 'overtime' | 'slack';

export interface WorkDay {
  /** 当天开始时的绩效（0–100）。 */
  startKpi: number;
  /** 当前绩效（0–100）。 */
  kpi: number;
  /** 今天还剩几次选择。 */
  choicesLeft: number;
  overtime: number;
  slack: number;
}

export function beginWorkDay(startKpi: number): WorkDay {
  const kpi = clampKpi(startKpi);
  return { startKpi: kpi, kpi, choicesLeft: WORK_TRACK.dailyChoices, overtime: 0, slack: 0 };
}

function clampKpi(kpi: number): number {
  return Math.min(WORK_TRACK.kpiMax, Math.max(WORK_TRACK.kpiMin, kpi));
}

export interface WorkChoiceResult {
  day: WorkDay;
  moodDelta: number;
}

/** 做一次加班/摸鱼；次数用完返回 null（每天最多 2 次）。心情增减由调用方应用到 Mainline。 */
export function chooseWork(day: WorkDay, choice: WorkChoice): WorkChoiceResult | null {
  if (day.choicesLeft <= 0) return null;
  const effect = WORK_TRACK[choice];
  const next: WorkDay = {
    startKpi: day.startKpi,
    kpi: clampKpi(day.kpi + effect.kpi),
    choicesLeft: day.choicesLeft - 1,
    overtime: day.overtime + (choice === 'overtime' ? 1 : 0),
    slack: day.slack + (choice === 'slack' ? 1 : 0),
  };
  return { day: next, moodDelta: effect.mood };
}

export interface WorkDayOutcome {
  kpi: number;
  /** 新的「连续达标天数」：当天绩效 ≥80 且心情 ≥50 → +1，否则归零。 */
  streak: number;
  qualifies: boolean;
  /** 连续达标满 5 天 → 可升职。 */
  promotionReady: boolean;
}

/**
 * 收工结算：连续达标天数。绩效与心情的判定都用**当天结束时的值**（心情由调用方传入）。
 * 门槛是「≥」：绩效 80、心情 50 都算达标。
 */
export function finishWorkDay(day: WorkDay, endMood: number, previousStreak: number): WorkDayOutcome {
  const qualifies = day.kpi + 1e-9 >= WORK_TRACK.promotionKpi && endMood + 1e-9 >= WORK_TRACK.promotionMood;
  const streak = qualifies ? previousStreak + 1 : 0;
  return { kpi: day.kpi, streak, qualifies, promotionReady: streak >= WORK_TRACK.promotionDays };
}
