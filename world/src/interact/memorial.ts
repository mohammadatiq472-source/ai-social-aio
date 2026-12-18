/**
 * 嘉好食坊后厨的「停留层」：到场说明 + 走近物件的一句话。**纯逻辑，不碰 DOM / three / 物理。**
 *
 * ═══════════════ 为什么要有这一层 ═══════════════
 *
 * 几何只能证明"这里有一间厨房"。它证明不了"这里曾经有一个人"。
 * 但补这个空缺的方式很容易做错——收集品、成就、进度条、"已解锁 3/7"，
 * 那些都会把一个人的工作场所变成一个关卡，而且暗示"读完就完事"。
 *
 * 所以这一层只做两件事，都不给奖励：
 *
 * 1. **到场说明**：进门时一张卡片，说清这是什么地方、谁在这里工作、发生了什么。
 *    只出现一次，之后不再回来。不给它一个"关闭"以外的任何交互。
 * 2. **走近物件**：走到某件东西旁边，出现一句话。**没有计数、没有已读、没有收集**。
 *    走开再回来，它还会说一遍——因为事实不会因为你看过就消失。
 *
 * ═══════════════ 分寸（这是硬约束，不是风格建议）═══════════════
 *
 * 这是真人，2026-12-04 离世，家属捐了他的器官。写文案的规则：
 *
 * - **只陈述事实，不抒情。** 不写"他用生命诠释了""永远活在我们心中"。
 *   抒情会把读者推到旁观者的位置；事实会把人留在现场。
 * - **不描写死亡过程。** 到场说明只说"下班回家路上遇袭，12 月 4 日离世"，
 *   一句事实。不写时间线细节、不写施暴者、不做任何可以"观看"的东西。
 * - **不做可交互的死亡。** 后门就是一扇门。走近它只说他每天从这儿出去赶地铁。
 * - **句子要短。** 屏幕下方一行放得下（≤ 26 个汉字），读的时候不用停下来研究。
 *
 * 这三条由 `memorial.test.ts` 用正则**机械地**守住（见 BANNED_PHRASES）。
 * 写在这里是为了让下一个人知道"为什么不能加那句更动人的话"。
 */

/**
 * 一条"走近就会出现"的事实。
 *
 * `pos` 是**触发中心**，不是物件坐标本身：物件贴墙（灶台在 x=-3.0），
 * 触发点要往走道里挪，否则玩家永远走不到半径内。
 */
export interface MemorialFact {
  id: string;
  /** 触发中心（世界坐标，米）。y 不参与判定。 */
  pos: [number, number, number];
  /** 进入半径（米）。离开时用 `EXIT_SCALE` 倍的滞留带，避免边界抖动。 */
  radius: number;
  /** 一句话，陈述事实。≤ 26 个汉字。 */
  text: string;
}

/**
 * 离开判定是进入判定的多少倍。
 *
 * 为什么要滞回：站在半径边界上时，人的微小移动会让提示反复出现/消失，
 * 观感像坏了。1.35 是"退一步还留着、退两步才走"的距离，实测够用。
 */
export const EXIT_SCALE = 1.35;

/** 一句话的长度上限（汉字数）。超过就放不下一行，也就不再是"一句话"。 */
export const FACT_MAX_CHARS = 26;

/**
 * 七条事实，分别挂在七件东西上。
 *
 * 为什么是这七条、不是十条：
 * - 后厨里真正有话说的是**他留下痕迹的地方**（锅、围裙、粽子、机票、笔记本、门）。
 *   砧板、调料罐、砂锅是任何一间后厨都有的东西，硬给它们配一句话，
 *   就变成了导游词——而导游词会稀释真正重要的那几句。
 * - 七条走一遍约 1 分钟。再多就开始像展览。
 *
 * 坐标全部落在 `rooms/jiahao-kitchen.ts` 的物件附近、且**在房间内部**
 * （x ∈ ±3.4，z ∈ ±5.9，墙内表面）；由单测核对。
 */
export const MEMORIAL_FACTS: readonly MemorialFact[] = [
  {
    id: 'fact/wok',
    // 灶台贴 -x 墙（台面 x=-3.0），触发点挪到走道里
    pos: [-2.1, 0, -2.0],
    radius: 1.4,
    text: '五到七斤的锅，他单手颠。手臂上的疤是油烫的。',
  },
  {
    id: 'fact/apron',
    // 围裙挂在灶台靠 +z 端的墙钩上（[-3.3, 1.4, 1.6]）
    pos: [-2.2, 0, 1.6],
    radius: 1.3,
    text: '下班他把它挂在这里。',
  },
  {
    id: 'fact/steamer',
    // 蒸笼架在 [-3.0, 0.85, 0.2] 附近；与围裙/炒锅的触发圈不重叠
    pos: [-2.2, 0, -0.3],
    radius: 1.1,
    text: '茶餐厅的蒸点，一笼一笼从这里出。',
  },
  {
    id: 'fact/notebook',
    // 置物架在 -z 尽头墙，笔记本在 [-1.8, 1.43, -5.75]
    pos: [-2.2, 0, -5.0],
    radius: 1.0,
    text: '他在学英语，准备入籍。',
  },
  {
    id: 'fact/ticket',
    // 机票在 [-0.9, 1.43, -5.75]；与笔记本隔 1.3m，两个圈不重叠，
    // 所以沿着置物架从左走到右，会依次说出两句不同的"以后"。
    pos: [-0.7, 0, -5.0],
    radius: 1.0,
    text: '十二月的回国机票，已经买好了。',
  },
  {
    id: 'fact/zongzi',
    // 粽子在歇脚的小板凳上（seat 'stool' 在 [2.2, 0, -4.6]）
    pos: [2.2, 0, -3.8],
    radius: 1.3,
    text: '休息日他自己买米买肉，包粽子给同事吃。',
  },
  {
    id: 'fact/door',
    // 后门在 +z 尽头墙 x=-1.6 处（见 kitchen-fixtures.ts 的 backDoor）
    pos: [-1.6, 0, 4.6],
    radius: 1.5,
    text: '每天下班，他从这扇门出去，赶地铁。',
  },
];

/**
 * 到场说明。
 *
 * 这是整个场景里唯一提到"发生了什么"的地方，也是唯一一次。
 * 之后的房间只用事实说话。
 *
 * 为什么要有：一间没有说明的厨房，看起来就是一间普通的厨房。
 * 访客不知道这是真的，那这一切就只是建模练习。**先说清，再闭嘴。**
 *
 * 为什么写这么短：说明越长，越像悼词；越短，越像门口的一张告示。
 */
export interface MemorialArrival {
  title: string;
  /** 副标题：地址。让人知道这是真实存在的地点。 */
  subtitle: string;
  /** 正文段落。每段一行，段间不空行（卡片本来就矮）。 */
  lines: readonly string[];
}

export const MEMORIAL_ARRIVAL: MemorialArrival = {
  title: '嘉好食坊 · 后厨',
  subtitle: '布鲁克林 18 大道 7218 号',
  lines: [
    '梁杰财在这间厨房当厨师。四十二岁，广东恩平人。',
    '每天十一个小时，一周六天。',
    '2026 年 11 月 25 日，他下班回家，在路上遇袭。',
    '十二月四日离世。家属捐出了他的器官。',
  ],
};

/**
 * 到场卡自动淡出的时间（毫秒）。
 *
 * 14 秒：四行字按正常阅读速度约 8 秒，留出停顿与回看。
 * 再长就会挡住房间——访客是来看厨房的，不是来看说明的。
 * 也可以按 Esc 或点 × 提前关掉；关掉之后**不再出现**。
 */
export const ARRIVAL_HOLD_MS = 14_000;

// ───────────────────────────── 纯逻辑 ─────────────────────────────

/** 水平距离（米）。y 不参与：胶囊中心与物件高度本来就不同。 */
function horizontalDistance(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  return Math.hypot(a[0] - b[0], a[2] - b[2]);
}

/**
 * 当前位置该显示哪一条事实。
 *
 * @param pos 玩家脚底（或胶囊中心，y 被忽略）的世界坐标
 * @param facts 事实表
 * @param activeId 当前正在显示的那条的 id（没有则 null）
 *
 * **滞回**：如果 `activeId` 指向的那条仍在 `radius × EXIT_SCALE` 内，
 * 就继续返回它，哪怕另一条更近。理由有两条：
 * - 防止站在两个圈的交界处来回跳；
 * - 走到一半时不该被旁边的东西打断——正在读的那句要能读完。
 *
 * 否则返回**最近的、在各自半径内**的那条；都不在范围内返回 null。
 */
export function nearestFact(
  pos: readonly [number, number, number],
  facts: readonly MemorialFact[] = MEMORIAL_FACTS,
  activeId: string | null = null,
): MemorialFact | null {
  if (activeId !== null) {
    const active = facts.find((f) => f.id === activeId);
    if (active && horizontalDistance(pos, active.pos) <= active.radius * EXIT_SCALE) {
      return active;
    }
  }

  let best: MemorialFact | null = null;
  let bestDistance = Infinity;
  for (const fact of facts) {
    if (!(fact.radius > 0) || !Number.isFinite(fact.radius)) continue;
    const distance = horizontalDistance(pos, fact.pos);
    if (distance > fact.radius) continue;
    if (distance < bestDistance) {
      best = fact;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * 走到哪里算"进了这间厨房"——用来决定要不要弹到场说明。
 *
 * 不用"进门触发"，因为房间没有门洞（`Room.static` 只有实心 box，
 * 后门是一块贴墙的门板）。用**离出生点的距离**判定：
 * 出生点在走道中央，说明卡在第一帧就该出现。
 *
 * 返回 true 表示应当显示。`dismissed` 一旦为 true 就永远 false ——
 * 说明只出现一次，不给"再看一遍"的入口。
 */
export function shouldShowArrival(dismissed: boolean): boolean {
  return !dismissed;
}
