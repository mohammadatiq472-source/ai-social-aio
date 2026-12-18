/**
 * 出生点附近三个能打招呼的角色（T-046，M4 第一步）。
 *
 * 定位：这里只管**逻辑与数据**——三个角色放哪、台词写什么、走近出什么提示、按 E 说第几句、
 * 走开怎么复位、巡逻的经过另外两人时怎么互相招呼。物理与渲染在 main.ts 里接（接口申请见任务）。
 *
 * 三个角色（沿用 M9 演示的三人，外观 tint 不变）：
 * - 阿岩：坐在出生点专用长椅上（座位由 greet-bench.ts 生成）；
 * - 小满：在出生点旁的路边站着看手机；
 * - 林澈：在 20–40m 半径里慢走巡逻。
 *
 * 台词写成表，内容取福田日常（下班、排队、找吃的、地铁），不写空话。
 * 同一个角色在 6m 外离开后，下次走近从第一句重新开始（"回到原来的状态"）。
 *
 * 确定性：不用 Math.random —— 位置全部由出生点 + 座位推导，互打招呼只受时间与距离驱动。
 */

export interface SeatLike {
  id: string;
  pos: [number, number, number];
  rot: number;
}

export type GreetMode = 'sit' | 'stand' | 'patrol';

/** 同坐长椅时的回应选项（T-078）：按键 1/2 + 玩家心里那句话 + 角色的接话。 */
export interface SitChatOption {
  key: '1' | '2';
  text: string;
  reply: string;
}

/** 同坐长椅的一轮：角色先说，玩家选一个，角色再接一句（两轮=两次）。 */
export interface SitChatRound {
  opener: string;
  options: readonly [SitChatOption, SitChatOption];
}

export interface GreeterDef {
  id: string;
  name: string;
  /** 外观变体（assets/registry 的 tint key）。 */
  tint: string;
  mode: GreetMode;
  /** 走近按 E 轮着说的三句。 */
  lines: readonly [string, string, string];
  /** 别人跟他打招呼时回的一句（互打招呼用）。 */
  reply: string;
  /** 玩家坐到同一张长椅另一个座位时的两轮对话；没有就不触发。 */
  benchChat?: readonly SitChatRound[];
}

/** 三个角色。台词按「下班 / 等人 / 找吃的」三类日常生活写。 */
export const GREETERS: readonly GreeterDef[] = [
  {
    id: 'greet-ayan',
    name: '阿岩',
    tint: 'tint-0',
    mode: 'sit',
    lines: [
      '坐一会儿，等下班高峰过了再走。',
      '这椅子晒不着太阳，比地铁口站着舒服。',
      '早上在会展中心那边忙到现在，腿都不是自己的了。',
    ],
    reply: '你先去，我再坐几分钟。',
    benchChat: [
      {
        opener: '坐吧，这个点太阳刚好被楼挡住。',
        options: [
          { key: '1', text: '刚下班吗？', reply: '嗯，在会展那边站了一天，脚都麻了。' },
          { key: '2', text: '等人？', reply: '等个朋友，他说地铁上挤得动不了。' },
        ],
      },
      {
        opener: '对了，你是刚来深圳吗？',
        options: [
          { key: '1', text: '刚来没多久。', reply: '那慢慢就熟了，先记住这条街怎么走。' },
          { key: '2', text: '在附近上班。', reply: '那挺好，下班能在这儿坐一会儿。' },
        ],
      },
    ],
  },
  {
    id: 'greet-xiaoman',
    name: '小满',
    tint: 'tint-1',
    mode: 'stand',
    lines: [
      '约了朋友在购物公园吃饭，他说还在排队。',
      '前面还有三十桌，福田的队也太夸张了。',
      '等下坐地铁两站就到，不用打车。',
    ],
    reply: '你也来吃饭？那家要排很久。',
  },
  {
    id: 'greet-linche',
    name: '林澈',
    tint: 'tint-2',
    mode: 'patrol',
    lines: [
      '前面那条街新开了家肠粉店，去看看。',
      '这附近好像有家糖水铺，下班人特别多。',
      '再走一圈，顺便看看 COCO Park 那边有没有位置。',
    ],
    reply: '行，一会儿一起过去看看。',
  },
];

/** 走近多少米出现 [E] 打招呼。 */
export const GREET_REACH = 3;
/** 离开多少米后回到原来的状态（台词从头开始）。 */
export const LEAVE_RESET = 6;
/** 两个角色互相打招呼的距离。 */
export const MUTUAL_REACH = 3;
/** 同一对角色互打招呼的冷却（10 分钟）。 */
export const MUTUAL_COOLDOWN_MS = 10 * 60 * 1000;

/** 坐下后多久由角色先开口（毫秒）；验收口径是 3 秒内。 */
export const SIT_CHAT_DELAY_MS = 600;
/** 玩家选完到下一轮开口的间隔。 */
export const SIT_CHAT_GAP_MS = 1200;
/** 玩家与坐者多近才算「同坐一张长椅」。 */
export const SIT_CHAT_REACH = 1.6;

export type SitChatPhase = 'idle' | 'waiting' | 'choosing' | 'between' | 'done';

export interface SitChatSay {
  id: string;
  name: string;
  text: string;
}

export interface SitChatChoice {
  key: '1' | '2';
  text: string;
}

export interface SitChatTick {
  phase: SitChatPhase;
  round: number;
  /** 仅在本帧刚进入一句新台词/回复时非空；main 拿到后 world.say，不要每帧重播。 */
  line: SitChatSay | null;
  /** 选择阶段的选项；其它阶段为空。 */
  choices: readonly SitChatChoice[];
}

export interface SitChatChosen {
  id: string;
  name: string;
  text: string;
  round: number;
  done: boolean;
}

/** 角色站位（由出生点 + 座位推导；main 用它建实体）。 */
export interface GreetLayoutItem {
  def: GreeterDef;
  /** 基准站位（本地米坐标）。 */
  base: [number, number, number];
  /** 基准朝向（弧度，Y 轴）。 */
  yaw: number;
  /** 巡逻路线点（sit/stand 只有基准点）。 */
  patrol: [number, number, number][];
  /** 坐姿角色对应的座位 id。 */
  seatId?: string;
}

export interface GreetLayoutResult {
  items: GreetLayoutItem[];
  /** 出生点专用长椅生成的两个座位，交给 main 追加到 room.seats。 */
  extraSeats: SeatLike[];
}

function normalizePoint(x: number, z: number, radius: number): [number, number] {
  const length = Math.hypot(x, z) || 1;
  return [x / length * radius, z / length * radius];
}

/**
 * 由出生点、现有座位与专用长椅座位算出三人站位（纯函数）。
 * - 阿岩：坐出生点专用长椅的左座位；
 * - 小满：与坐者错开 90°，站在出生点 20m 半径上；
 * - 林澈：20–40m 半径内沿经过坐者与小满的路线慢走。
 */
export function greetLayout(
  spawn: readonly [number, number, number],
  seats: readonly SeatLike[],
  extraSeats: readonly SeatLike[] = [],
): GreetLayoutResult {
  const paving = spawn[1];
  const availableSeats = extraSeats.length ? extraSeats : seats;
  const nearestSeat = extraSeats.length ? extraSeats[0]! : availableSeats.reduce<SeatLike | null>((best, seat) => {
    const distance = Math.hypot(seat.pos[0] - spawn[0], seat.pos[2] - spawn[2]);
    if (!best) return seat;
    const bestDistance = Math.hypot(best.pos[0] - spawn[0], best.pos[2] - spawn[2]);
    return distance < bestDistance ? seat : best;
  }, null);

  const ayan = GREETERS[0]!;
  const xiaoman = GREETERS[1]!;
  const linche = GREETERS[2]!;

  const sitBase: [number, number, number] = nearestSeat
    ? [nearestSeat.pos[0], nearestSeat.pos[1], nearestSeat.pos[2]]
    : [spawn[0] + 16, paving, spawn[2] + 4];
  const [sitX, sitZ] = normalizePoint(sitBase[0] - spawn[0], sitBase[2] - spawn[2], 20);
  const standBase: [number, number, number] = [spawn[0] - sitZ, paving, spawn[2] + sitX];
  const anchorOffset: [number, number] = [sitX, sitZ];
  const tangentOffset: [number, number] = [-sitZ, sitX];
  const point = (radial: number, tangent: number): [number, number, number] => [
    spawn[0] + anchorOffset[0] * radial + tangentOffset[0] * tangent,
    paving,
    spawn[2] + anchorOffset[1] * radial + tangentOffset[1] * tangent,
  ];
  const patrol = [
    point(1, 0),
    point(1, 1),
    standBase,
    point(1, 0.5),
  ] as [number, number, number][];

  return {
    items: [
      { def: ayan, base: sitBase, yaw: nearestSeat ? nearestSeat.rot : 0, patrol: [sitBase], ...(nearestSeat ? { seatId: nearestSeat.id } : {}) },
      { def: xiaoman, base: standBase, yaw: Math.PI, patrol: [standBase] },
      { def: linche, base: patrol[1]!, yaw: 0, patrol },
    ],
    extraSeats: [...extraSeats],
  };
}

export interface GreetPrompt {
  source: 'greet';
  key: 'E';
  text: string;
  /** 低于「坐下」(20) / 「上车」，高于「看看角色」(10)。 */
  priority: number;
}

export interface GreetSayEvent {
  kind: 'greet' | 'mutual';
  /** 说话角色 id。 */
  id: string;
  text: string;
  /** 互打招呼时另一方的 id。 */
  with?: string;
}

export interface GreetTickResult {
  prompt: GreetPrompt | null;
  events: GreetSayEvent[];
  /** 当前最近的、在 3m 内的角色 id（没有则 null）；main 用它给 E 键分发。 */
  target: string | null;
}

type Point2 = readonly [number, number];

export function greetLineAt(lines: readonly string[], index: number): string | undefined {
  return lines[index % lines.length];
}

/**
 * 打招呼系统（状态机）。每帧 `tick()` 产提示/互打招呼事件；按 E 时调 `greet()` 取下一句。
 * 不碰 DOM、不碰 three：main 把 `room.seats` 的站位、玩家位置、每帧角色位置喂进来即可。
 */
export class GreetSystem {
  private readonly lineIndex = new Map<string, number>();
  private readonly wasNear = new Map<string, boolean>();
  private readonly mutualAt = new Map<string, number>();
  private lastLine: { id: string; text: string } | null = null;
  private sitPhase: SitChatPhase = 'idle';
  private sitRound = 0;
  private sitNextAt = 0;
  private sitLastLine: SitChatSay | null = null;

  constructor(readonly layout: readonly GreetLayoutItem[], private readonly reach = GREET_REACH) {
    for (const item of layout) {
      this.lineIndex.set(item.def.id, 0);
      this.wasNear.set(item.def.id, false);
    }
  }

  /** 每帧：玩家附近提示 + 互打招呼（巡逻角色经过另外两人 3m 内，每对 10 分钟一次）。 */
  tick(player: Point2, positions: ReadonlyMap<string, Point2>, now: number): GreetTickResult {
    const events: GreetSayEvent[] = [];

    let target: string | null = null;
    let bestDistance = Infinity;
    for (const item of this.layout) {
      const position = positions.get(item.def.id);
      if (!position) continue;
      const distance = Math.hypot(position[0] - player[0], position[1] - player[1]);
      if (distance <= this.reach && distance < bestDistance) {
        bestDistance = distance;
        target = item.def.id;
      }
      const near = distance <= LEAVE_RESET;
      if (!near && this.wasNear.get(item.def.id)) {
        // 走开 6m：回到原来的状态，下次从第一句开始
        this.lineIndex.set(item.def.id, 0);
      }
      this.wasNear.set(item.def.id, near);
    }

    // 互打招呼：任意两人（至少一个是巡逻者）彼此 3m 内且这一对冷却已过。
    for (let i = 0; i < this.layout.length; i++) {
      for (let j = i + 1; j < this.layout.length; j++) {
        const a = this.layout[i]!, b = this.layout[j]!;
        if (a.def.mode !== 'patrol' && b.def.mode !== 'patrol') continue;
        const pa = positions.get(a.def.id), pb = positions.get(b.def.id);
        if (!pa || !pb) continue;
        if (Math.hypot(pa[0] - pb[0], pa[1] - pb[1]) > MUTUAL_REACH) continue;
        const key = [a.def.id, b.def.id].sort().join('|');
        const last = this.mutualAt.get(key) ?? -Infinity;
        if (now - last < MUTUAL_COOLDOWN_MS) continue;
        this.mutualAt.set(key, now);
        const speaker = a.def.mode === 'patrol' ? a : b;
        const other = speaker === a ? b : a;
        events.push({ kind: 'mutual', id: speaker.def.id, with: other.def.id, text: speaker.def.reply });
      }
    }

    const prompt: GreetPrompt | null = target
      ? { source: 'greet', key: 'E', text: '打招呼', priority: 15 }
      : null;
    return { prompt, events, target };
  }

  /**
   * 按 E 打招呼：返回台词与应转向的朝向（面向玩家）。
   * 不在 3m 内返回 null（交给现有的坐/上车/推箱逻辑）。
   */
  greet(id: string, player: Point2, position: Point2): { text: string; yaw: number } | null {
    const item = this.layout.find(entry => entry.def.id === id);
    if (!item || Math.hypot(player[0] - position[0], player[1] - position[1]) > this.reach) return null;
    const index = this.lineIndex.get(id) ?? 0;
    const text = greetLineAt(item.def.lines, index)!;
    this.lineIndex.set(id, index + 1);
    this.wasNear.set(id, true);   // 已经近距离打过招呼；走开 >6m 时才会复位
    this.lastLine = { id, text };
    // 用角色**当前**位置（巡逻中的角色不在 base）算面向；yaw 约定同 interact/standPose：forward = (sin, cos)
    const yaw = Math.atan2(player[0] - position[0], player[1] - position[1]);
    return { text, yaw };
  }

  private sitChatter(): GreetLayoutItem | null {
    return this.layout.find(item => item.def.mode === 'sit' && (item.def.benchChat?.length ?? 0) > 0) ?? null;
  }

  private sitChoices(item: GreetLayoutItem): readonly SitChatChoice[] {
    if (this.sitPhase !== 'choosing') return [];
    const round = item.def.benchChat?.[this.sitRound];
    return round ? round.options.map(option => ({ key: option.key, text: option.text })) : [];
  }

  /** 起身/离开座位：本次对话作废，下次坐下从第一轮重新开始。 */
  resetSitChat(): void {
    this.sitPhase = 'idle';
    this.sitRound = 0;
    this.sitNextAt = 0;
    this.sitLastLine = null;
  }

  /**
   * 同坐长椅对话（T-078）。每帧由 main 调，`seated` 来自 player.sitting。
   * - 坐下 600ms 后角色开口（2 轮，每轮「角色一句 → 1/2 选一个 → 角色接一句」）；
   * - `line` 只在进入新句子的那一帧返回，main 负责 world.say，不能每帧重播；
   * - 坐者已经不在 1.6m 内（不是同一张长椅）就不触发。
   */
  tickSitChat(
    player: Point2,
    positions: ReadonlyMap<string, Point2>,
    now: number,
    seated: boolean,
  ): SitChatTick {
    const item = this.sitChatter();
    if (!item || !seated) {
      this.resetSitChat();
      return { phase: 'idle', round: 0, line: null, choices: [] };
    }
    const position = positions.get(item.def.id) ?? [item.base[0], item.base[2]];
    if (Math.hypot(position[0] - player[0], position[1] - player[1]) > SIT_CHAT_REACH) {
      this.resetSitChat();
      return { phase: 'idle', round: 0, line: null, choices: [] };
    }

    if (this.sitPhase === 'idle') {
      this.sitPhase = 'waiting';
      this.sitRound = 0;
      this.sitNextAt = now + SIT_CHAT_DELAY_MS;
      return { phase: 'waiting', round: 0, line: null, choices: [] };
    }
    if (this.sitPhase === 'waiting' || this.sitPhase === 'between') {
      if (now < this.sitNextAt) {
        return { phase: this.sitPhase, round: this.sitRound, line: null, choices: [] };
      }
      const round = item.def.benchChat?.[this.sitRound];
      if (!round) {
        this.sitPhase = 'done';
        return { phase: 'done', round: this.sitRound, line: null, choices: [] };
      }
      this.sitPhase = 'choosing';
      const line = { id: item.def.id, name: item.def.name, text: round.opener };
      this.sitLastLine = line;
      return { phase: 'choosing', round: this.sitRound, line, choices: this.sitChoices(item) };
    }
    return { phase: this.sitPhase, round: this.sitRound, line: null, choices: this.sitChoices(item) };
  }

  /** 玩家按 1/2：只在 `choosing` 阶段有效；返回角色接的那句，main 负责显示。 */
  chooseSitChat(key: string, now: number): SitChatChosen | null {
    if (this.sitPhase !== 'choosing') return null;
    const item = this.sitChatter();
    const round = item?.def.benchChat?.[this.sitRound];
    if (!item || !round) return null;
    const option = round.options.find(entry => entry.key === key);
    if (!option) return null;
    const chosen: SitChatChosen = {
      id: item.def.id,
      name: item.def.name,
      text: option.reply,
      round: this.sitRound,
      done: false,
    };
    this.sitLastLine = { id: item.def.id, name: item.def.name, text: option.reply };
    const rounds = item.def.benchChat!;
    if (this.sitRound + 1 >= rounds.length) {
      this.sitPhase = 'done';
      chosen.done = true;
    } else {
      this.sitRound++;
      this.sitPhase = 'between';
      this.sitNextAt = now + SIT_CHAT_GAP_MS;
    }
    return chosen;
  }

  /** 同坐对话的验收快照（main 的 `__greetDebug` 转发这个对象）。 */
  sitChatDebug(): {
    phase: SitChatPhase;
    round: number;
    greeter: string | null;
    lastLine: SitChatSay | null;
    choices: readonly SitChatChoice[];
  } {
    const item = this.sitChatter();
    return {
      phase: this.sitPhase,
      round: this.sitRound,
      greeter: item?.def.id ?? null,
      lastLine: this.sitLastLine,
      choices: item ? this.sitChoices(item) : [],
    };
  }

  /** 验收/调试快照。 */
  debug(): {
    characters: { id: string; name: string; mode: GreetMode; lineIndex: number }[];
    lastLine: { id: string; text: string } | null;
    mutualCooldownMs: number;
  } {
    return {
      characters: this.layout.map(item => ({
        id: item.def.id,
        name: item.def.name,
        mode: item.def.mode,
        lineIndex: this.lineIndex.get(item.def.id) ?? 0,
      })),
      lastLine: this.lastLine,
      mutualCooldownMs: MUTUAL_COOLDOWN_MS,
    };
  }
}

/** 四元数（[x,y,z,w]）→ 绕 Y 的 yaw（与 `interact/standPose` 的 forward=(sin,cos) 同约定）。接线读朝向用。 */
export function yawFromQuat(quat: readonly [number, number, number, number]): number {
  const [x, y, z, w] = quat;
  return Math.atan2(2 * (w * y + x * z), 1 - 2 * (y * y + z * z));
}
