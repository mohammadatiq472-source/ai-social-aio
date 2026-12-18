/**
 * 纪念层文案与判定的守卫。
 *
 * 这个测试文件的存在理由不是"覆盖率"，而是**把分寸变成可执行约束**。
 * 文案是最容易被下一个人"顺手改得更感人"的东西，而改坏了不会让任何代码报错。
 * 所以这里用正则机械地守住三条：不抒情、不描写死亡过程、不做收集品。
 */
import { describe, expect, it } from 'vitest';
import {
  ARRIVAL_HOLD_MS,
  EXIT_SCALE,
  FACT_MAX_CHARS,
  MEMORIAL_ARRIVAL,
  MEMORIAL_FACTS,
  nearestFact,
  shouldShowArrival,
  type MemorialFact,
} from './memorial';

/**
 * 禁止出现的表述。
 *
 * 每一条都有具体的理由，不是"感觉不好"：
 *
 * 1. 「诠释」/「永远活」/「精神」—— 抒情套话。它把读者推到旁观者的位置，
 *    而事实会把人留在现场。这是任务书第 3 条明说的方向。
 * 2. 「鲜血」/「殴打」/「打死」/「遗体」—— 死亡过程的细节。任务书要求
 *    "不把死亡过程做成可交互或可观看的"，文案里也一样：写"遇袭"就够，
 *    再往下写就是在满足好奇心，不是纪念。
 * 3. 「解锁」/「收集」/「成就」/「已获得」/「进度」—— 收集品/成就系统的语言。
 *    任务书明令禁止把遗物做成收集品。
 */
const BANNED_PHRASES: readonly { pattern: RegExp; why: string }[] = [
  { pattern: /诠释|永远活|永垂不朽|精神永存|在天之灵/, why: '抒情套话：把读者推成旁观者' },
  { pattern: /鲜血|血流|殴打|打死|遗体|尸体|施暴/, why: '死亡过程细节：不该被观看' },
  { pattern: /解锁|收集|成就|已获得|已收集|进度|奖励/, why: '收集品/成就系统的语言' },
  { pattern: /点击|按 E|按E|查看详情|了解更多/, why: '把纪念变成 UI 引导' },
];

describe('纪念层文案：分寸约束', () => {
  /** 把整个文案面（到场说明 + 七条事实）摊平成待检查的字符串。 */
  const allTexts: readonly string[] = [
    MEMORIAL_ARRIVAL.title,
    MEMORIAL_ARRIVAL.subtitle,
    ...MEMORIAL_ARRIVAL.lines,
    ...MEMORIAL_FACTS.map((f) => f.text),
  ];

  it('不含任何被禁的表述', () => {
    const hits: string[] = [];
    for (const text of allTexts) {
      for (const { pattern, why } of BANNED_PHRASES) {
        if (pattern.test(text)) hits.push(`「${text}」命中 ${pattern}（${why}）`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('每条事实都是短句（≤ 26 个汉字），一行放得下', () => {
    for (const fact of MEMORIAL_FACTS) {
      expect([...fact.text].length, `${fact.id} 太长：${fact.text}`).toBeLessThanOrEqual(FACT_MAX_CHARS);
    }
  });

  it('每条事实都以句号结尾，是一句完整的话而不是标签', () => {
    for (const fact of MEMORIAL_FACTS) {
      expect(fact.text.endsWith('。'), `${fact.id} 应以句号结尾：${fact.text}`).toBe(true);
    }
  });

  it('到场说明提到日期与离世，但不写过程', () => {
    const body = MEMORIAL_ARRIVAL.lines.join('');
    // 事实必须可核：日期、遇袭、离世、器官捐赠
    expect(body).toMatch(/2026/);
    expect(body).toMatch(/遇袭/);
    expect(body).toMatch(/离世/);
    expect(body).toMatch(/器官/);
    // 但不写"如何"（被谁、打了几分钟、伤在哪）
    expect(body).not.toMatch(/三个|三名|青少年|地铁站台|月台/);
  });

  it('到场说明只说一次：dismissed 之后永远不再显示', () => {
    expect(shouldShowArrival(false)).toBe(true);
    expect(shouldShowArrival(true)).toBe(false);
  });

  it('到场说明会自动消失，不需要人去找关闭按钮', () => {
    expect(ARRIVAL_HOLD_MS).toBeGreaterThan(5000);
    expect(ARRIVAL_HOLD_MS).toBeLessThanOrEqual(20_000);
  });
});

describe('纪念层：触发几何', () => {
  it('七条事实的 id 唯一', () => {
    const ids = new Set(MEMORIAL_FACTS.map((f) => f.id));
    expect(ids.size).toBe(MEMORIAL_FACTS.length);
  });

  it('全部触发点都在后厨内部（墙内表面 x±3.4 / z±5.9）', () => {
    // 与 rooms/jiahao-kitchen.ts 一致：宽 7、长 12、墙厚 0.2 → 内表面 3.4 / 5.9。
    // 硬编码这两个数而不是 import 房间：这个模块不该依赖房间，房间变了这里要**显式**跟着改。
    for (const fact of MEMORIAL_FACTS) {
      expect(Math.abs(fact.pos[0]), `${fact.id} x 越界`).toBeLessThan(3.4);
      expect(Math.abs(fact.pos[2]), `${fact.id} z 越界`).toBeLessThan(5.9);
      expect(fact.radius).toBeGreaterThan(0);
    }
  });

  it('站在任何一条的触发点上都只命中那一条（触发圈不重叠）', () => {
    // 这条防的是"两个圈叠在一起，站中间来回跳"。用滞回能压住抖动，
    // 但如果圈本身重叠得太厉害，人站在那儿读到的会是随机的一条。
    for (const fact of MEMORIAL_FACTS) {
      const hit = nearestFact(fact.pos, MEMORIAL_FACTS, null);
      expect(hit?.id, `${fact.id} 的位置命中了 ${hit?.id}`).toBe(fact.id);
    }
  });

  it('走道中央（出生点）不命中任何一条，第一眼是房间而不是文字', () => {
    expect(nearestFact([0, 0, 0], MEMORIAL_FACTS, null)).toBeNull();
  });

  it('走开再回来，同一句还会说 —— 没有"已读"状态', () => {
    const fact = MEMORIAL_FACTS[0]!;
    const inside = nearestFact(fact.pos, MEMORIAL_FACTS, null);
    expect(inside?.id).toBe(fact.id);
    // 走远（任何一条的半径外）
    const far: [number, number, number] = [0, 0, 0];
    expect(nearestFact(far, MEMORIAL_FACTS, fact.id)).toBeNull();
    // 回来，仍然是同一句（函数没有记忆，这是刻意的）
    const again = nearestFact(fact.pos, MEMORIAL_FACTS, null);
    expect(again?.id).toBe(fact.id);
  });
});

describe('纪念层：滞回', () => {
  const a: MemorialFact = { id: 'a', pos: [0, 0, 0], radius: 1, text: '甲。' };
  const b: MemorialFact = { id: 'b', pos: [1.5, 0, 0], radius: 1, text: '乙。' };
  const facts = [a, b];

  it('离开半径但仍在滞留带内：继续显示原来那条', () => {
    // a 的半径 1，滞留带 1.35 → 1.2m 处仍算"还在 a"
    expect(nearestFact([1.2, 0, 0], facts, 'a')?.id).toBe('a');
  });

  it('超出滞留带：换成更近的那条', () => {
    // x=1.38：离 a 已 1.38m（超出滞留带 1.35），离 b 只有 0.12m → 命中 b
    expect(nearestFact([1.38, 0, 0], facts, 'a')?.id).toBe('b');
    // x=1.4：离 a 1.4m 超出滞留带、离 b 0.1m 在 b 内 → 命中 b（b 抢过来了）
    expect(nearestFact([1.4, 0, 0], facts, 'a')?.id).toBe('b');
    // x=3.0：离 a 3.0m 超出滞留带、离 b 1.5m 超出 b 半径 → 都不在范围内
    expect(nearestFact([3.0, 0, 0], facts, 'a')).toBeNull();
  });

  it('滞回不跨出物理可达范围：滞留带是半径的 1.35 倍', () => {
    expect(EXIT_SCALE).toBeGreaterThan(1);
    expect(EXIT_SCALE).toBeLessThan(2);
  });

  it('activeId 指向不存在的条目时安全回落', () => {
    expect(nearestFact([0, 0, 0], facts, 'gone')?.id).toBe('a');
  });

  it('半径非正数/NaN 的条目被跳过（坏数据不该让整个判定失效）', () => {
    const broken: MemorialFact[] = [
      { id: 'bad', pos: [0, 0, 0], radius: 0, text: '坏。' },
      { id: 'nan', pos: [0, 0, 0], radius: Number.NaN, text: '坏。' },
      a,
    ];
    expect(nearestFact([0, 0, 0], broken, null)?.id).toBe('a');
  });

  it('空事实表返回 null（房间可以被拆掉，判定不该炸）', () => {
    expect(nearestFact([0, 0, 0], [], null)).toBeNull();
  });
});
