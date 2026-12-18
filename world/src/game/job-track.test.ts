import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  INTERVIEW_BANK, INTERVIEW_SITES, WORK_TRACK, beginWorkDay, canAttendInterview,
  chooseWork, finishWorkDay, scoreInterview,
  type InterviewAnswer,
} from './job-track';

const nanshan = JSON.parse(
  readFileSync(new URL('../../assets/city/nanshan.json', import.meta.url), 'utf8'),
) as { bounds: number[]; buildings: { id: string; name?: string; height: number; rings: [number, number][][] }[] };
const byId = new Map(nanshan.buildings.map(building => [building.id, building]));

describe('面试题库与门槛（T-137）', () => {
  it('题库就是 §4B 的 3 选择 + 1 排序，限时 90s', () => {
    expect(INTERVIEW_BANK.filter(question => question.kind === 'choice')).toHaveLength(WORK_TRACK.interviewChoiceCount);
    expect(INTERVIEW_BANK.filter(question => question.kind === 'ordering')).toHaveLength(WORK_TRACK.interviewOrderingCount);
    expect(INTERVIEW_BANK).toHaveLength(4);
    expect(WORK_TRACK.interviewTimeLimitSeconds).toBe(90);
  });

  it('判分：3/4 = 75% 在正常心情下通过，2/4 不通过', () => {
    const bank = INTERVIEW_BANK;
    const allCorrect = bank.map(question =>
      question.kind === 'choice' ? question.answer : [...question.answer]);
    expect(scoreInterview(allCorrect, 70).passed).toBe(true);
    const three = [allCorrect[0]!, allCorrect[1]!, allCorrect[2]!, null];
    const threeResult = scoreInterview(three, 70);
    expect(threeResult.correct).toBe(3);
    expect(threeResult.ratio).toBeCloseTo(0.75, 10);
    expect(threeResult.requiredRatio).toBe(0.75);
    expect(threeResult.passed).toBe(true);
    const two = [allCorrect[0]!, allCorrect[1]!, null, null];
    expect(scoreInterview(two, 70).passed).toBe(false);
  });

  it('心情 <30 时通过线抬高：同一份 3/4 答卷不再通过，满分才过', () => {
    const bank = INTERVIEW_BANK;
    const allCorrect = bank.map(question =>
      question.kind === 'choice' ? question.answer : [...question.answer]);
    const three = [allCorrect[0]!, allCorrect[1]!, allCorrect[2]!, null];
    const low = scoreInterview(three, 20);
    expect(low.requiredRatio).toBeCloseTo(0.85, 10);
    expect(low.passed).toBe(false);
    expect(scoreInterview(allCorrect, 20).passed).toBe(true);
    // 心情恰好 30 不算低谷
    expect(scoreInterview(three, 30).requiredRatio).toBe(0.75);
  });

  it('排序题必须完全一致才算对；顺序错一位算错', () => {
    const ordering = INTERVIEW_BANK.find(question => question.kind === 'ordering')!;
    const answers: InterviewAnswer[] = INTERVIEW_BANK.map(question =>
      question.kind === 'choice' ? question.answer : null);
    const swapped = [...ordering.answer];
    [swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!];
    answers[INTERVIEW_BANK.indexOf(ordering)] = swapped;
    expect(scoreInterview(answers, 70).correct).toBe(3); // 3 选择对 + 排序错
  });

  it('报名门槛：骑手 ≥20 单或完成 D1 章节', () => {
    expect(canAttendInterview(19, false)).toBe(false);
    expect(canAttendInterview(20, false)).toBe(true);
    expect(canAttendInterview(0, true)).toBe(true);
  });
});

describe('面试地点来自真实数据（T-137）', () => {
  it('腾讯滨海南/北塔与春笋的 id 都能在 nanshan.json 里找到，名字对得上', () => {
    for (const site of INTERVIEW_SITES) {
      const building = byId.get(site.buildingId);
      expect(building, site.buildingId).toBeTruthy();
      expect(building!.name ?? '').toContain(site.id === 'chunsun' ? '春笋' : '腾讯滨海');
      expect(building!.height).toBeGreaterThan(150);
    }
    expect(INTERVIEW_SITES.map(site => site.buildingId)).toEqual([
      'way/694152192', 'way/694152193', 'way/529272473',
    ]);
  });
});

describe('工位：每天 2 次加班 / 摸鱼（T-137）', () => {
  it('每天最多 2 次；加班 +8 绩效 −6 心情，摸鱼 −8 绩效 +6 心情', () => {
    let day = beginWorkDay(60);
    expect(day.choicesLeft).toBe(2);
    const first = chooseWork(day, 'overtime')!;
    expect(first.day.kpi).toBe(68);
    expect(first.moodDelta).toBe(-6);
    const second = chooseWork(first.day, 'slack')!;
    expect(second.day.kpi).toBe(60);
    expect(second.moodDelta).toBe(6);
    expect(second.day.choicesLeft).toBe(0);
    expect(chooseWork(second.day, 'overtime')).toBeNull();
  });

  it('绩效夹在 0–100：连续加班不会超过 100', () => {
    const day = beginWorkDay(96);
    const result = chooseWork(day, 'overtime')!;
    expect(result.day.kpi).toBe(100);
    const low = beginWorkDay(4);
    expect(chooseWork(low, 'slack')!.day.kpi).toBe(0);
  });
});

describe('升职：连续 5 天绩效 ≥80 且心情 ≥50（T-137）', () => {
  it('门槛是「≥」：绩效 80、心情 50 都算达标', () => {
    const day = beginWorkDay(72);
    const after = chooseWork(day, 'overtime')!.day; // 80
    expect(finishWorkDay(after, 50, 0)).toMatchObject({ qualifies: true, streak: 1 });
    expect(finishWorkDay(after, 49.9, 0)).toMatchObject({ qualifies: false, streak: 0 });
    const below = beginWorkDay(79.9);
    expect(finishWorkDay(below, 60, 3).streak).toBe(0);
  });

  it('连续 5 天达标 → 可升职；中途断一天重新计数', () => {
    let streak = 0;
    for (let index = 0; index < 5; index += 1) {
      const outcome = finishWorkDay(beginWorkDay(80), 55, streak);
      streak = outcome.streak;
      expect(outcome.promotionReady).toBe(index === 4);
    }
    const broken = finishWorkDay(beginWorkDay(80), 40, 4); // 第 5 天心情不够
    expect(broken).toMatchObject({ streak: 0, promotionReady: false });
  });
});
