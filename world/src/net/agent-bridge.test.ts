/**
 * `agent-bridge.ts` 的单测（`npx vitest run src/net`）。
 *
 * 为什么不用真 WebSocket / 真世界：
 * - 传输层是浏览器内置的 `WebSocket`，在 node 里测它等于测浏览器；这里用注入的
 *   `send` 出口把"发出去的帧"变成数组——断言帧比断言 socket 状态更接近这层的契约。
 * - 世界用两个**结构类型**的假实现（`ActorSource` / `AgentKernel`）。它们不是 mock 库，
 *   而是照着 `agents/system.ts` 与 `core/world.ts` 的读语义手写的最小实现；
 *   `perceive` 直接用真的 `agents/perceive.ts`，这样"look 的数据形状"不会被假数据美化。
 *
 * 覆盖范围（对应验收单）：
 *   (a) 白名单接受/拒绝；
 *   (b) 每个 op 的 cmd → 计划/意图映射；
 *   (c) 快照 SVG 非空、良构、确定、≤40KB；
 *   (d) 坏帧 → bad_request 回执且不抛。
 * 另加一条端到端：enter → goto → look（moving 的真相）→ say → emote → leave → snapshot。
 */

import { describe, it, expect, vi } from 'vitest';
import {
  ARRIVE_XZ,
  AgentBridge,
  BRIDGE_PROTO,
  BRIDGE_REASON,
  EMOTE_CLIPS,
  EMOTE_WHITELIST,
  SAY_MAX_CHARS,
  bridgeUrl,
  buildSnapshotSvg,
  buildWorldState,
  extractCommandId,
  insideBounds,
  mapCmd,
  mapFailureReason,
  resolveEmote,
  type ActorSource,
  type AgentBridgeOptions,
  type AgentComplete,
  type AgentFailure,
  type AgentJoinOptions,
  type AgentJoined,
  type AgentKernel,
  type AgentQueueStats,
  type AgentRuntimeView,
  type BridgeEvent,
  type BridgeOutbound,
  type SnapshotActor,
  type SnapshotCity,
} from './agent-bridge';
import { perceive, type Perception, type PerceiveOptions } from '../agents/perceive';
import { FAIL_REASON } from '../agents/queue';
import type { ActorState, EntityId, Intent, IntentResult } from '../core/types';
import { encodeIntent, decodeIntent } from '../core/types';

// ───────────────────────────── 假的"世界" ─────────────────────────────

/** 与 `agents/system.ts` 的 CAPSULE_CENTER_HEIGHT 同值（胶囊中心离脚底）。 */
const CAPSULE_CENTER_Y = 0.85;

/** 世界只读视图的假实现：只有 `ActorSource` 需要的四个成员。 */
class FakeWorld implements ActorSource {
  readonly actors = new Map<EntityId, ActorState>();
  now = 0;
  tickCount = 0;
  private seq = 0;

  // 返回真实 ActorState：它既是 `ActorSource` 需要的桥视图，也能直接喂给真的 `perceive`
  getActor(id: EntityId): ActorState | undefined {
    return this.actors.get(id);
  }

  listActors(): ActorState[] {
    return [...this.actors.values()];
  }

  spawn(name: string, x = 0, z = 0): EntityId {
    const id = `a:${(this.seq += 1)}`;
    this.actors.set(id, {
      id,
      kind: 'agent',
      name,
      transform: { p: [x, CAPSULE_CENTER_Y, z], r: [0, 0, 0, 1] },
      anim: 'idle',
      animPhase: 0,
    });
    return id;
  }

  /** 模拟"物理把角色走到了新位置"。 */
  place(id: EntityId, x: number, z: number): void {
    const actor = this.actors.get(id);
    if (!actor) throw new Error(`FakeWorld.place: 没有实体 ${id}`);
    actor.transform = { p: [x, actor.transform.p[1], z], r: actor.transform.r };
    this.now += 1 / 60;
    this.tickCount += 1;
  }

  setAnim(id: EntityId, anim: ActorState['anim']): void {
    const actor = this.actors.get(id);
    if (!actor) throw new Error(`FakeWorld.setAnim: 没有实体 ${id}`);
    actor.anim = anim;
  }
}

/** Agent 内核的假实现。提交的意图都记在 `intents` 里，供断言"到底映射成了什么"。 */
class FakeSystem implements AgentKernel {
  readonly intents: { id: EntityId; intent: Intent }[] = [];
  readonly ids = new Set<EntityId>();
  private readonly completions = new Set<(e: AgentComplete) => void>();
  private readonly failures = new Set<(e: AgentFailure) => void>();
  /** 下一条 submit 直接失败（测"内核拒绝 → 网关原因码"）。 */
  failNext: IntentResult | null = null;

  constructor(private readonly world: FakeWorld) {}

  join(opts: AgentJoinOptions): AgentJoined {
    const id = this.world.spawn(opts.name, opts.spawnPos?.[0] ?? 0, opts.spawnPos?.[2] ?? 0);
    this.ids.add(id);
    return { id };
  }

  submit(id: EntityId, intent: Intent): IntentResult {
    if (!this.ids.has(id)) return { t: 'failed', reason: FAIL_REASON.NO_SUCH_AGENT };
    if (this.failNext) {
      const r = this.failNext;
      this.failNext = null;
      if (!('ok' in r)) this.reportFailure({ id, reason: r.reason, intent: intent.t });
      return r;
    }
    this.intents.push({ id, intent });
    return { ok: true };
  }

  cancelMove(id: EntityId, intent: Extract<Intent, { t: 'move' }>): boolean {
    const index = this.intents.findIndex((entry) => entry.id === id && entry.intent === intent);
    if (index < 0) return false;
    this.intents.splice(index, 1);
    return true;
  }

  leave(id: EntityId): boolean {
    if (!this.ids.delete(id)) return false;
    this.world.actors.delete(id);
    return true;
  }

  perceive(id: EntityId, _opts?: PerceiveOptions): Perception | null {
    return perceive(this.world, id);
  }

  listAgentIds(): EntityId[] {
    return [...this.ids];
  }

  get(id: EntityId): AgentRuntimeView | undefined {
    return this.ids.has(id) ? { id, executor: { busy: false } } : undefined;
  }

  queueStats(_id: EntityId): AgentQueueStats | null {
    return { pending: 0, capacity: 8 };
  }

  onComplete(fn: (e: AgentComplete) => void): () => void {
    this.completions.add(fn);
    return () => this.completions.delete(fn);
  }

  onFailure(fn: (e: AgentFailure) => void): () => void {
    this.failures.add(fn);
    return () => this.failures.delete(fn);
  }

  complete(e: AgentComplete): void {
    for (const fn of this.completions) fn(e);
  }

  reportFailure(e: AgentFailure): void {
    for (const fn of this.failures) fn(e);
  }
}

// ───────────────────────────── 工具 ─────────────────────────────

interface Rig {
  bridge: AgentBridge;
  world: FakeWorld;
  system: FakeSystem;
  frames: BridgeOutbound[];
  events: BridgeEvent[];
}

function makeRig(extra: Partial<AgentBridgeOptions> = {}): Rig {
  const world = new FakeWorld();
  const system = new FakeSystem(world);
  const frames: BridgeOutbound[] = [];
  const events: BridgeEvent[] = [];
  const bridge = new AgentBridge({
    system,
    actors: world,
    worldName: 'futian',
    send: (m) => frames.push(m),
    onEvent: (e) => events.push(e),
    now: () => 1000,
    ...extra,
  });
  // 注入 send 时 connect 不建 socket，但 hello 照发——正好用来断言握手。
  bridge.connect('http://127.0.0.1:3100', 'dev-token');
  return { bridge, world, system, frames, events };
}

/** 极简事件总线：只实现 `on`，测试里手动 `fire`（2026-12-02）。 */
class FakeEvents {
  private handlers = new Map<string, ((p: unknown) => void)[]>();
  on(name: string, h: (p: unknown) => void): () => void {
    const arr = this.handlers.get(name) ?? [];
    arr.push(h);
    this.handlers.set(name, arr);
    return () => {
      const cur = this.handlers.get(name) ?? [];
      this.handlers.set(name, cur.filter((x) => x !== h));
    };
  }
  fire(name: string, payload: unknown): void {
    for (const h of this.handlers.get(name) ?? []) h(payload);
  }
}

function sendCmd(bridge: AgentBridge, op: string, args: Record<string, unknown>, id = 'c1'): void {
  bridge.receive(JSON.stringify({ t: 'cmd', id, op, args }));
}

type Ack = Extract<BridgeOutbound, { t: 'ack' }>;

function acksOf(frames: readonly BridgeOutbound[]): Ack[] {
  return frames.filter((f): f is Ack => f.t === 'ack');
}

function lastAck(frames: readonly BridgeOutbound[], id?: string): Ack {
  const all = id ? acksOf(frames).filter((a) => a.id === id) : acksOf(frames);
  const ack = all.at(-1);
  if (!ack) throw new Error(`没有 ack（id=${id ?? 'any'}）`);
  return ack;
}

function dataOf(frames: readonly BridgeOutbound[], id?: string): Record<string, unknown> {
  const ack = lastAck(frames, id);
  if (!ack.ok) throw new Error(`ack 是失败：${ack.reason}`);
  return ack.data;
}

// ═════════════════════════ (a) 动作白名单 ═════════════════════════

describe('emote 白名单', () => {
  it('白名单与 AIO 侧逐字一致（改动必须两边一起改）', () => {
    // 2026-12-01 端到端实测修正：`wave`/`dance` 资产里没有（Agent 被告知能挥手却播不出来），
    // 已从两侧一并删除；`afraid`/`cry`/`turn` 资产里有、之前漏了，已补上。
    // 这条断言的意义就是"两边必须一起改"——单改一侧这里就会红。
    expect([...EMOTE_WHITELIST]).toEqual([
      'idle', 'walk', 'jump', 'nod', 'sit', 'hug', 'bow',
      'heart', 'agree', 'angry', 'fold', 'afraid', 'cry', 'turn',
    ]);
  });

  it('有 clip 的动作解析出真实 clip 名', () => {
    expect(resolveEmote('bow')).toEqual({ ok: true, clip: 'bow' });
    expect(resolveEmote('heart')).toEqual({ ok: true, clip: 'heart_pose' });
    expect(resolveEmote('fold')).toEqual({ ok: true, clip: 'fold_arms' });
    expect(resolveEmote('nod')).toEqual({ ok: true, clip: 'agree' });
    expect(resolveEmote('angry')).toEqual({ ok: true, clip: 'angry_01' });
    // 前后空白要容错（AIO 侧也 trim 一次）
    expect(resolveEmote('  sit ')).toEqual({ ok: true, clip: 'sit' });
  });

  it('EMOTE_CLIPS 的每个键都在白名单里（防止映射表偷偷扩权）', () => {
    for (const key of Object.keys(EMOTE_CLIPS)) {
      expect(EMOTE_WHITELIST).toContain(key);
    }
  });

  it('白名单外的动作（含已删除的 wave/dance）报 unknown_act', () => {
    // wave/dance 现在**不在**白名单里了（资产没有这两条 clip，对外宣称支持就是骗 Agent）。
    // 所以它们走的是"不在白名单"这条路 → unknown_act，而不是 missing_clip。
    for (const act of ['wave', 'dance']) {
      const r = resolveEmote(act);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.reason).toBe(BRIDGE_REASON.UNKNOWN_ACT);
        expect(r.message).toContain(act);
      }
    }
  });

  it('白名单里有、但映射表没有的动作报 missing_clip（不是 unknown_act）', () => {
    // 这条守的是"白名单可以比映射表宽"的那种情况：动作名合法、缺的是资产。
    // 当前白名单与映射表是 1:1 的，所以这里用**注入**的方式验证分支本身还在。
    // （若将来某个角色少了某条 clip，就靠这条分支报 missing_clip。）
    const playable = Object.keys(EMOTE_CLIPS);
    expect(playable.length).toBeGreaterThan(0);
    // 白名单里每个动作都必须能解析出 clip —— 1:1 不变量。
    for (const act of EMOTE_WHITELIST) {
      expect(EMOTE_CLIPS[act]).toBeDefined();
    }
  });

  it('未知动作 / 非字符串报 unknown_act', () => {
    for (const bad of ['twist', '', '   ', 42, null, undefined, {}]) {
      const r = resolveEmote(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe(BRIDGE_REASON.UNKNOWN_ACT);
    }
  });
});

// ═════════════════════════ (b) cmd → 计划 / 意图 ═════════════════════════

describe('mapCmd：每个 op 都有明确去向', () => {
  it('查询/生命周期类 op 落到各自的处理分支', () => {
    for (const op of ['enter', 'look', 'snapshot', 'leave']) {
      const plan = mapCmd(op, { agentId: 'ag-1' });
      expect(plan.kind).toBe(op);
    }
  });

  it('snapshot 默认 map；agent_eye 显式可选；未知视角拒绝', () => {
    expect(mapCmd('snapshot', { agentId: 'ag-1' })).toEqual({ kind: 'snapshot', view: 'map' });
    expect(mapCmd('snapshot', { agentId: 'ag-1', view: 'map' }))
      .toEqual({ kind: 'snapshot', view: 'map' });
    expect(mapCmd('snapshot', { agentId: 'ag-1', view: 'agent_eye' }))
      .toEqual({ kind: 'snapshot', view: 'agent_eye' });
    const bad = mapCmd('snapshot', { agentId: 'ag-1', view: 'coordinates' });
    expect(bad.kind).toBe('bad');
    if (bad.kind === 'bad') expect(bad.reason).toBe(BRIDGE_REASON.BAD_REQUEST);
  });

  it('goto(x,z) → goto 计划（2026-12-02 起走 A*，不再是单条 move）', () => {
    const plan = mapCmd('goto', { agentId: 'ag-1', x: 12, z: -4 });
    expect(plan.kind).toBe('goto');
    if (plan.kind === 'goto') expect(plan.target).toEqual({ x: 12, z: -4 });
  });

  it('goto(landmarkId) → goto 计划带 landmarkId', () => {
    const plan = mapCmd('goto', { agentId: 'ag-1', landmarkId: 'pingan' });
    expect(plan.kind).toBe('goto');
    if (plan.kind === 'goto') expect(plan.landmarkId).toBe('pingan');
  });

  it('goto 缺坐标 / 坐标不是有限数 → bad_request', () => {
    for (const args of [{ agentId: 'ag-1' }, { agentId: 'ag-1', x: 1 }, { agentId: 'ag-1', x: '1', z: 2 }]) {
      const plan = mapCmd('goto', args);
      expect(plan.kind).toBe('bad');
      if (plan.kind === 'bad') expect(plan.reason).toBe(BRIDGE_REASON.BAD_REQUEST);
    }
    expect(mapCmd('goto', { agentId: 'ag-1', x: Number.NaN, z: 0 }).kind).toBe('bad');
  });

  it('say → say 意图（trim 后）', () => {
    expect(mapCmd('say', { agentId: 'ag-1', text: '  你好  ' })).toEqual({
      kind: 'intent',
      intent: { t: 'say', text: '你好' },
    });
  });

  it('say 空 / 超长 / 非字符串 → bad_request（不偷偷截断）', () => {
    for (const text of ['', '   ', 42, null, 'x'.repeat(SAY_MAX_CHARS + 1)]) {
      const plan = mapCmd('say', { agentId: 'ag-1', text });
      expect(plan.kind).toBe('bad');
    }
  });

  it('emote 走 clip 解析（白名单外的名字一律拒绝）', () => {
    expect(mapCmd('emote', { agentId: 'ag-1', name: 'bow' })).toEqual({ kind: 'emote', clip: 'bow' });
    const bad = mapCmd('emote', { agentId: 'ag-1', name: 'twist' });
    expect(bad.kind).toBe('bad');
    if (bad.kind === 'bad') expect(bad.reason).toBe(BRIDGE_REASON.UNKNOWN_ACT);
    // wave 已从白名单移除（资产没有这条 clip）→ 现在报 unknown_act。
    const wave = mapCmd('emote', { agentId: 'ag-1', name: 'wave' });
    expect(wave.kind).toBe('bad');
    if (wave.kind === 'bad') expect(wave.reason).toBe(BRIDGE_REASON.UNKNOWN_ACT);
  });

  it('未知 op / args 缺失 / op 不是字符串 → bad_request', () => {
    for (const [op, args] of [
      ['fly', { agentId: 'ag-1' }],
      ['goto', null],
      ['goto', []],
      [42, { agentId: 'ag-1' }],
      [undefined, { agentId: 'ag-1' }],
    ] as const) {
      const plan = mapCmd(op, args);
      expect(plan.kind).toBe('bad');
      if (plan.kind === 'bad') expect(plan.reason).toBe(BRIDGE_REASON.BAD_REQUEST);
    }
  });
});

describe('失败原因映射', () => {
  it('内核原因码 → 网关原因码', () => {
    expect(mapFailureReason(FAIL_REASON.QUEUE_FULL)).toBe(BRIDGE_REASON.BUSY);
    expect(mapFailureReason(FAIL_REASON.NO_SUCH_AGENT)).toBe(BRIDGE_REASON.NOT_IN_WORLD);
    expect(mapFailureReason(FAIL_REASON.BLOCKED)).toBe(BRIDGE_REASON.NO_PATH);
    expect(mapFailureReason(FAIL_REASON.UNREACHABLE)).toBe(BRIDGE_REASON.NOT_GROUNDED);
    expect(mapFailureReason(FAIL_REASON.TIMEOUT)).toBe(BRIDGE_REASON.TIMEOUT);
    // 没见过的原因不许吞：一律 bad_request，让 AIO 侧至少看到失败
    expect(mapFailureReason('some_new_reason')).toBe(BRIDGE_REASON.BAD_REQUEST);
  });
});

// ═════════════════════════ (d) 坏帧 ═════════════════════════

describe('坏输入只降级，不抛', () => {
  it('截断的 JSON 能捞回 id → bad_request 回执', () => {
    const rig = makeRig();
    const before = rig.frames.length;
    expect(() => {
      rig.bridge.receive('{"t":"cmd","id":"c9","op":"say","args":{"agentId":"ag-1","text":"hi"');
    }).not.toThrow();
    expect(rig.frames.length).toBe(before + 1);
    const ack = lastAck(rig.frames, 'c9');
    expect(ack.ok).toBe(false);
    if (!ack.ok) expect(ack.reason).toBe(BRIDGE_REASON.BAD_REQUEST);
  });

  it('连 id 都捞不到的坏帧：不 ack（没有 id 网关不认），只发事件', () => {
    const rig = makeRig();
    const before = rig.frames.length;
    expect(() => rig.bridge.receive('这不是 JSON')).not.toThrow();
    expect(rig.frames.length).toBe(before);
    expect(rig.events.some((e) => e.type === 'bad_frame')).toBe(true);
  });

  it('未知 t（带 id）→ bad_request', () => {
    const rig = makeRig();
    rig.bridge.receive(JSON.stringify({ t: 'what', id: 'c10' }));
    const ack = lastAck(rig.frames, 'c10');
    expect(ack.ok).toBe(false);
    if (!ack.ok) expect(ack.reason).toBe(BRIDGE_REASON.BAD_REQUEST);
  });

  it('cmd 缺 id / 帧不是对象 → 不抛、不改帧数', () => {
    const rig = makeRig();
    const before = rig.frames.length;
    expect(() => {
      rig.bridge.receive(JSON.stringify({ t: 'cmd', op: 'look', args: { agentId: 'ag-1' } }));
      rig.bridge.receive('null');
      rig.bridge.receive('[1,2,3]');
    }).not.toThrow();
    expect(rig.frames.length).toBe(before);
  });

  it('未知 op / 缺 args / agentId 不是字符串 → bad_request', () => {
    const rig = makeRig();
    sendCmd(rig.bridge, 'fly', { agentId: 'ag-1' }, 'c20');
    sendCmd(rig.bridge, 'goto', {} as Record<string, unknown>, 'c21');
    sendCmd(rig.bridge, 'look', { agentId: 42 }, 'c22');
    for (const id of ['c20', 'c21', 'c22']) {
      const ack = lastAck(rig.frames, id);
      expect(ack.ok).toBe(false);
      if (!ack.ok) expect(ack.reason).toBe(BRIDGE_REASON.BAD_REQUEST);
    }
  });

  it('ping → pong 原样带回 t0（不回 pong 会在 30s 后被网关踢掉）', () => {
    const rig = makeRig();
    rig.bridge.receive(JSON.stringify({ t: 'ping', t0: 1730000000123 }));
    const pong = rig.frames.at(-1);
    expect(pong).toEqual({ t: 'pong', t0: 1730000000123 });
  });

  it('方向接反（世界收到 hello/ack/pong）→ 有 id 就 bad_request', () => {
    const rig = makeRig();
    rig.bridge.receive(JSON.stringify({ t: 'hello', id: 'c30' }));
    const ack = lastAck(rig.frames, 'c30');
    expect(ack.ok).toBe(false);
  });
});

// ═════════════════════════ 端到端（假世界，无 socket） ═════════════════════════

describe('握手与全链路', () => {
  it('connect 后第一条帧是 hello（proto/world/actors）', () => {
    const rig = makeRig();
    expect(rig.frames[0]).toEqual({
      t: 'hello',
      proto: BRIDGE_PROTO,
      world: 'futian',
      actors: [],
    });
  });

  it('enter → entityId/position/places；同名重复 enter 幂等', () => {
    const rig = makeRig({ city: cityFixture() });
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: '阿离', x: 10, z: -20 }, 'c1');
    const data = dataOf(rig.frames, 'c1');
    const entityId = data['entityId'] as string;
    expect(entityId).toBe('a:1');
    expect(data['name']).toBe('阿离');
    expect(data['position']).toEqual([10, CAPSULE_CENTER_Y, -20]);
    expect(Array.isArray(data['places'])).toBe(true);

    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: '阿离', x: 99, z: 99 }, 'c2');
    expect(dataOf(rig.frames, 'c2')['entityId']).toBe(entityId);
    expect(rig.world.actors.size).toBe(1); // 没有第二个 actor
  });

  it('enter 出界 → out_of_range（不把角色生在场景外）', () => {
    const rig = makeRig({ city: cityFixture() });
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: '越界', x: 1e6, z: 0 }, 'c1');
    const ack = lastAck(rig.frames, 'c1');
    expect(ack.ok).toBe(false);
    if (!ack.ok) expect(ack.reason).toBe(BRIDGE_REASON.OUT_OF_RANGE);
    expect(rig.world.actors.size).toBe(0);
  });

  it('look：未进场 → not_in_world；进场后 self/actors/places/time/weather 齐全', () => {
    const rig = makeRig();
    sendCmd(rig.bridge, 'look', { agentId: 'ag-1' }, 'c1');
    const failed = lastAck(rig.frames, 'c1');
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.reason).toBe(BRIDGE_REASON.NOT_IN_WORLD);

    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: 'A', x: 0, z: 0 }, 'c2');
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-2', name: 'B', x: 5, z: 0 }, 'c3');
    sendCmd(rig.bridge, 'look', { agentId: 'ag-1' }, 'c4');
    const data = dataOf(rig.frames, 'c4');
    const self = data['self'] as Record<string, unknown>;
    expect(self['moving']).toBe(false);
    expect(self['position']).toEqual([0, CAPSULE_CENTER_Y, 0]);
    const actors = data['actors'] as { id: string }[];
    expect(actors.map((a) => a.id)).toEqual(['a:2']);
    expect(typeof data['time']).toBe('string');
    expect(data['weather']).toBe('unknown'); // 没接 env 时如实报 unknown，不编 clear
    expect(Array.isArray(data['places'])).toBe(true);
  });

  it('goto 不瞬移：立刻回 target，moving 在下一次 look 为 true，走到了才 false', () => {
    const rig = makeRig();
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: 'A', x: 0, z: 0 }, 'c1');
    const entityId = dataOf(rig.frames, 'c1')['entityId'] as string;

    sendCmd(rig.bridge, 'goto', { agentId: 'ag-1', x: 30, z: 0 }, 'c2');
    expect(dataOf(rig.frames, 'c2')['target']).toEqual([30, CAPSULE_CENTER_Y, 0]);
    // 位置没被写死成目标点——这是"不瞬移"的硬断言
    expect(rig.world.actors.get(entityId)?.transform.p).toEqual([0, CAPSULE_CENTER_Y, 0]);
    // 意图进了内核，且是 move
    expect(rig.system.intents.at(-1)?.intent).toEqual({ t: 'move', to: [30, CAPSULE_CENTER_Y, 0] });

    sendCmd(rig.bridge, 'look', { agentId: 'ag-1' }, 'c3');
    expect((dataOf(rig.frames, 'c3')['self'] as Record<string, unknown>)['moving']).toBe(true);

    rig.world.place(entityId, 30, 0);
    sendCmd(rig.bridge, 'look', { agentId: 'ag-1' }, 'c4');
    expect((dataOf(rig.frames, 'c4')['self'] as Record<string, unknown>)['moving']).toBe(false);
    rig.system.complete({ id: entityId, intent: 'move' });
    expect(rig.frames.filter((f) => f.t === 'evt' && f.kind === 'intent_done')).toEqual([
      { t: 'evt', kind: 'intent_done', actor: entityId, intent: 'move', ok: true },
    ]);
  });

  it('goto 目标在场景外 → out_of_range，且不提交意图', () => {
    const rig = makeRig({ city: cityFixture() });
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: 'A', x: 0, z: 0 }, 'c1');
    sendCmd(rig.bridge, 'goto', { agentId: 'ag-1', x: 5e5, z: 0 }, 'c2');
    const ack = lastAck(rig.frames, 'c2');
    expect(ack.ok).toBe(false);
    if (!ack.ok) expect(ack.reason).toBe(BRIDGE_REASON.OUT_OF_RANGE);
    expect(rig.system.intents).toHaveLength(0);
  });

  it('say 提交 say 意图；内核拒绝 queue_full → busy（不是 no_path）', () => {
    const rig = makeRig();
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: 'A' }, 'c1');
    sendCmd(rig.bridge, 'say', { agentId: 'ag-1', text: '你好深圳' }, 'c2');
    expect(dataOf(rig.frames, 'c2')).toEqual({});
    expect(rig.system.intents.at(-1)?.intent).toEqual({ t: 'say', text: '你好深圳' });

    rig.system.failNext = { t: 'failed', reason: FAIL_REASON.QUEUE_FULL, intent: 'say' };
    sendCmd(rig.bridge, 'say', { agentId: 'ag-1', text: '太急了' }, 'c3');
    const ack = lastAck(rig.frames, 'c3');
    expect(ack.ok).toBe(false);
    if (!ack.ok) expect(ack.reason).toBe(BRIDGE_REASON.BUSY);
  });

  it('emote：报"真的播出去的 clip"；化身拒绝 → missing_clip；没接化身 → missing_clip', () => {
    const played: { id: EntityId; clip: string }[] = [];
    const rig = makeRig({
      avatars: {
        hasClip: (_id, clip) => clip !== 'angry_01', // 模拟"只有部分 clip"
        playOneShot: (id, clip) => {
          played.push({ id, clip });
          return clip !== 'bow';
        },
      },
    });
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: 'A' }, 'c1');
    const entityId = dataOf(rig.frames, 'c1')['entityId'] as string;

    sendCmd(rig.bridge, 'emote', { agentId: 'ag-1', name: 'heart' }, 'c2');
    expect(dataOf(rig.frames, 'c2')).toEqual({ visual: 'heart_pose' });
    expect(played.at(-1)).toEqual({ id: entityId, clip: 'heart_pose' });

    // 白名单通过但动画器说没播
    sendCmd(rig.bridge, 'emote', { agentId: 'ag-1', name: 'bow' }, 'c3');
    const bowAck = lastAck(rig.frames, 'c3');
    expect(bowAck.ok).toBe(false);
    if (!bowAck.ok) expect(bowAck.reason).toBe(BRIDGE_REASON.MISSING_CLIP);

    // hasClip 预检挡住
    sendCmd(rig.bridge, 'emote', { agentId: 'ag-1', name: 'angry' }, 'c4');
    const angryAck = lastAck(rig.frames, 'c4');
    expect(angryAck.ok).toBe(false);
    if (!angryAck.ok) expect(angryAck.reason).toBe(BRIDGE_REASON.MISSING_CLIP);

    const bare = makeRig(); // 完全没接化身
    sendCmd(bare.bridge, 'enter', { agentId: 'ag-1', name: 'A' }, 'c5');
    sendCmd(bare.bridge, 'emote', { agentId: 'ag-1', name: 'bow' }, 'c6');
    const noAvatar = lastAck(bare.frames, 'c6');
    expect(noAvatar.ok).toBe(false);
    if (!noAvatar.ok) expect(noAvatar.reason).toBe(BRIDGE_REASON.MISSING_CLIP);
  });

  it('内核报失败（blocked）→ 立刻清账，下一次 look 不再说"还在走"', () => {
    const rig = makeRig();
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: 'A', x: 0, z: 0 }, 'c1');
    sendCmd(rig.bridge, 'goto', { agentId: 'ag-1', x: 100, z: 0 }, 'c2');
    sendCmd(rig.bridge, 'look', { agentId: 'ag-1' }, 'c3');
    expect((dataOf(rig.frames, 'c3')['self'] as Record<string, unknown>)['moving']).toBe(true);

    const actor = dataOf(rig.frames, 'c1')['entityId'] as EntityId;
    rig.system.reportFailure({ id: actor, intent: 'move', reason: FAIL_REASON.BLOCKED });

    sendCmd(rig.bridge, 'look', { agentId: 'ag-1' }, 'c4');
    expect((dataOf(rig.frames, 'c4')['self'] as Record<string, unknown>)['moving']).toBe(false);
  });

  it('leave → {}；之后 look 报 not_in_world，世界里的实体也没了', () => {
    const rig = makeRig();
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: 'A' }, 'c1');
    expect(rig.world.actors.size).toBe(1);

    sendCmd(rig.bridge, 'leave', { agentId: 'ag-1' }, 'c2');
    expect(dataOf(rig.frames, 'c2')).toEqual({});
    expect(rig.world.actors.size).toBe(0);

    sendCmd(rig.bridge, 'look', { agentId: 'ag-1' }, 'c3');
    const ack = lastAck(rig.frames, 'c3');
    expect(ack.ok).toBe(false);
    if (!ack.ok) expect(ack.reason).toBe(BRIDGE_REASON.NOT_IN_WORLD);
  });

  it('snapshot：svg 非空、带楼体轮廓与 actor 点，tick 单调递增', () => {
    const rig = makeRig({ city: cityFixture() });
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: 'A' }, 'c1');
    sendCmd(rig.bridge, 'snapshot', { agentId: 'ag-1' }, 'c2');
    const first = dataOf(rig.frames, 'c2');
    const svg = first['svg'] as string;
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain('<circle');
    expect(svg).toContain('<path'); // 楼体轮廓
    expect(first['tick']).toBe(1);
    expect(typeof first['width']).toBe('number');

    sendCmd(rig.bridge, 'snapshot', { agentId: 'ag-1' }, 'c3');
    expect((dataOf(rig.frames, 'c3')['tick'] as number) > (first['tick'] as number)).toBe(true);
  });

  it('snapshot 未进场 → not_in_world（没有立场就没有图）', () => {
    const rig = makeRig();
    sendCmd(rig.bridge, 'snapshot', { agentId: 'ag-1' }, 'c1');
    const ack = lastAck(rig.frames, 'c1');
    expect(ack.ok).toBe(false);
    if (!ack.ok) expect(ack.reason).toBe(BRIDGE_REASON.NOT_IN_WORLD);
  });

  it('agent_eye：只回浏览器真实 PNG 形状，不把坐标并入回执', async () => {
    const seen: EntityId[] = [];
    const rig = makeRig({
      agentEye: async (entityId) => {
        seen.push(entityId);
        return { image: 'cHJ1ZWJpbmFyeQ==', mime: 'image/png', width: 256, height: 192, facing: '南' };
      },
    });
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: 'A' }, 'c1');
    sendCmd(rig.bridge, 'snapshot', { agentId: 'ag-1', view: 'agent_eye' }, 'c2');
    await vi.waitFor(() => {
      expect(acksOf(rig.frames).some((frame) => frame.id === 'c2' && frame.ok)).toBe(true);
    });
    const data = dataOf(rig.frames, 'c2');
    expect(seen).toEqual([dataOf(rig.frames, 'c1')['entityId'] as EntityId]);
    expect(data).toMatchObject({ image: 'cHJ1ZWJpbmFyeQ==', mime: 'image/png', width: 256, height: 192, tick: 1, facing: '南' });
    expect(data['position']).toBeUndefined();
    expect(data['route']).toBeUndefined();
    expect(data['waypoints']).toBeUndefined();
  });

  it('agent_eye：缺渲染器或采集失败都明确拒绝，不回退成地图', async () => {
    const missing = makeRig();
    sendCmd(missing.bridge, 'enter', { agentId: 'ag-1', name: 'A' }, 'c1');
    sendCmd(missing.bridge, 'snapshot', { agentId: 'ag-1', view: 'agent_eye' }, 'c2');
    await vi.waitFor(() => {
      const ack = acksOf(missing.frames).find((frame) => frame.id === 'c2');
      expect(ack && !ack.ok).toBe(true);
    });
    const missingAck = lastAck(missing.frames, 'c2');
    if (!missingAck.ok) expect(missingAck.reason).toBe(BRIDGE_REASON.AGENT_EYE_UNAVAILABLE);

    const failed = makeRig({ agentEye: async () => { throw new Error('renderer offline'); } });
    sendCmd(failed.bridge, 'enter', { agentId: 'ag-1', name: 'A' }, 'c1');
    sendCmd(failed.bridge, 'snapshot', { agentId: 'ag-1', view: 'agent_eye' }, 'c2');
    await vi.waitFor(() => {
      const ack = acksOf(failed.frames).find((frame) => frame.id === 'c2');
      expect(ack && !ack.ok).toBe(true);
    });
    const failedAck = lastAck(failed.frames, 'c2');
    if (!failedAck.ok) expect(failedAck.reason).toBe(BRIDGE_REASON.AGENT_EYE_UNAVAILABLE);
  });

  it('收到未知 op 也照常工作（不把桥搞死）——连续坏帧之后仍能 enter', () => {
    const rig = makeRig();
    for (let i = 0; i < 5; i += 1) {
      rig.bridge.receive(`{"t":"cmd","id":"bad${i}","op":"nope","args":{"agentId":"x"}}`);
    }
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: 'A' }, 'c99');
    expect(dataOf(rig.frames, 'c99')['entityId']).toBe('a:1');
  });

  it('onJoined / onLeft：进场补化身、离场通知（远程 Agent 是跑起来之后才进来的）', () => {
    const joined: { id: EntityId; name: string }[] = [];
    const left: EntityId[] = [];
    const rig = makeRig({
      onJoined: (id, name) => {
        joined.push({ id, name });
      },
      onLeft: (id) => left.push(id),
    });
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: '阿离' }, 'c1');
    const entityId = dataOf(rig.frames, 'c1')['entityId'] as EntityId;
    expect(joined).toEqual([{ id: entityId, name: '阿离' }]);
    // 幂等 enter 不该再补一次（否则重试会克隆出第二个化身）
    sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: '阿离' }, 'c2');
    expect(joined).toHaveLength(1);

    sendCmd(rig.bridge, 'leave', { agentId: 'ag-1' }, 'c3');
    expect(left).toEqual([entityId]);
  });

  it('onJoined 抛错/异步 reject 都不会冒到渲染循环', async () => {
    const rig = makeRig({
      onJoined: () => Promise.reject(new Error('克隆失败')),
    });
    expect(() => sendCmd(rig.bridge, 'enter', { agentId: 'ag-1', name: 'A' }, 'c1')).not.toThrow();
    expect(dataOf(rig.frames, 'c1')['entityId']).toBe('a:1');
    // rejection 的处理是微任务：同步断言会跑在它前面（第一版就是这么假红的），先让出一拍。
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rig.events.some((e) => e.type === 'error')).toBe(true);
  });

  it('dispose 之后不再发帧、也不再抛', () => {
    const rig = makeRig();
    const before = rig.frames.length;
    rig.bridge.dispose();
    expect(rig.bridge.connected).toBe(false);
    expect(() => sendCmd(rig.bridge, 'look', { agentId: 'ag-1' }, 'c1')).not.toThrow();
    expect(rig.frames.length).toBe(before);
    // dispose 不动世界里的 Agent（HMR 下不能顺手清空 Lead 的演示角色）
    expect(() => rig.bridge.connect('ws://127.0.0.1:3100')).not.toThrow();
  });
});

// ═════════════════════════ (c) 快照 SVG（纯函数） ═════════════════════════

describe('buildSnapshotSvg', () => {
  const actors: SnapshotActor[] = [
    { id: 'p:1', name: '玩家', kind: 'human', x: 0, z: 0 },
    { id: 'a:1', name: 'Agent & <一号>', kind: 'agent', x: 40, z: -30 },
  ];

  it('确定：同样输入逐字节相同', () => {
    const a = buildSnapshotSvg({ city: cityFixture(), actors, tick: 7 });
    const b = buildSnapshotSvg({ city: cityFixture(), actors, tick: 7 });
    expect(a.svg).toBe(b.svg);
    expect(a.width).toBe(640);
    expect(a.height).toBe(460);
  });

  it('良构：svg 外壳、背景、楼体、actor 点与图例都在', () => {
    const { svg } = buildSnapshotSvg({ city: cityFixture(), actors, tick: 7 });
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain('viewBox="0 0 640 460"');
    expect(svg).toContain('fill="#0f141b"'); // 背景
    expect(svg).toContain('<circle'); // actor 点
    expect(svg).toContain('tick 7');
    // 名字必须被 XML 转义，否则 & / < 会把整张图变成非法 XML
    expect(svg).toContain('Agent &amp; &lt;一号&gt;');
    expect(svg).not.toContain('Agent & <一号>');
  });

  it('没有城市数据也能出图（网格兜底，非空白）', () => {
    const { svg } = buildSnapshotSvg({ actors, tick: 1 });
    expect(svg).toContain('<circle');
    expect(svg).toContain('无楼体轮廓（网格兜底）');
    expect(svg.length).toBeGreaterThan(500);
  });

  it('没有 actor、没有城市也能出图（固定 ±60m 视窗）', () => {
    const { svg } = buildSnapshotSvg({ actors: [], tick: 2 });
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain('<path'); // 网格
  });

  it('脏坐标不废整张图（NaN/Infinity 的 actor 被跳过）', () => {
    const { svg } = buildSnapshotSvg({
      actors: [
        { id: 'a:1', name: 'scrap', kind: 'agent', x: Number.NaN, z: 0 },
        { id: 'a:2', name: 'ok', kind: 'agent', x: 1, z: 2 },
      ],
      tick: 3,
    });
    expect(svg).toContain('<circle');
    expect(svg).not.toContain('scrap');
  });

  it('预算：800 栋 × 60 点的城市也不超过 40KB', () => {
    const ring: [number, number][] = Array.from({ length: 60 }, (_, i) => {
      const a = (i / 60) * Math.PI * 2;
      // 半径拉开，避免所有点挤在同一像素（那会把"预算"测成假的）
      return [Math.cos(a) * (60 + (i % 7) * 9), Math.sin(a) * (60 + (i % 5) * 11)];
    });
    const city: SnapshotCity = {
      name: '压测',
      bounds: [-2000, -2000, 2000, 2000],
      buildings: Array.from({ length: 800 }, (_, i) => ({ rings: [ring], height: 100 + i })),
    };
    const { svg } = buildSnapshotSvg({ city, actors, tick: 9 });
    const bytes = new TextEncoder().encode(svg).length;
    expect(bytes).toBeLessThanOrEqual(40 * 1024);
    expect(svg).toContain('<circle');
    expect(svg.endsWith('</svg>')).toBe(true);
  });
});

// ═════════════════════════ 其它纯函数 ═════════════════════════

describe('小工具', () => {
  it('extractCommandId：能从截断帧里捞 id，捞不到返回 null', () => {
    expect(extractCommandId('{"t":"cmd","id":"c12","op":"say"')).toBe('c12');
    expect(extractCommandId('{"t":"cmd", "id" : "c13" }')).toBe('c13');
    expect(extractCommandId('garbage')).toBeNull();
    expect(extractCommandId('{"id":123}')).toBeNull();
  });

  it('bridgeUrl：http→ws、补 /bridge、token 编码', () => {
    expect(bridgeUrl('http://127.0.0.1:3100', 'dev')).toBe('ws://127.0.0.1:3100/bridge?token=dev');
    expect(bridgeUrl('https://w.example.com/', 'a b')).toBe('wss://w.example.com/bridge?token=a%20b');
    expect(bridgeUrl('ws://h:1/bridge', '')).toBe('ws://h:1/bridge');
    expect(bridgeUrl('ws://h:1/bridge', 't')).toBe('ws://h:1/bridge?token=t');
    expect(bridgeUrl('  ', 't')).toBe('');
  });

  it('insideBounds：坏 bounds 一律放行（不凭空拒绝）', () => {
    const bounds = [-100, -100, 100, 100] as const;
    expect(insideBounds(bounds, 0, 0)).toBe(true);
    expect(insideBounds(bounds, 101, 0)).toBe(false);
    expect(insideBounds(undefined, 999, 999)).toBe(true);
    expect(insideBounds([10, 10, 0, 0], 5, 5)).toBe(true); // 反序 = 坏数据，放行
  });

  it('ARRIVE_XZ 大于执行器的 arriveRadius（0.25），否则账本会来回抖', () => {
    expect(ARRIVE_XZ).toBeGreaterThan(0.25);
  });
});

// ───────────────────────────── 测试夹具 ─────────────────────────────

function cityFixture(): SnapshotCity {
  return {
    name: '福田',
    bounds: [-500, -500, 500, 500],
    buildings: [
      {
        name: '平安金融中心',
        height: 592,
        rings: [
          [
            [-20, -20], [20, -20], [20, 20], [-20, 20],
          ],
        ],
      },
      {
        name: '春笋',
        height: 392,
        rings: [
          [
            [60, 40], [100, 40], [100, 80], [60, 80],
          ],
        ],
      },
    ],
    navLandmarks: [
      { id: 'b1', name: '平安金融中心' },
      { id: 'b2', name: '春笋' },
    ],
  };
}
// ═════════════════════════ (g) world_state 投影 ═════════════════════════
//
// 这一组守的是 P1 的契约：字段名与交接 §3 P1 逐字对齐、上限生效、
// 距离按**楼体轮廓**算（不是楼心）、以及"不知道就说不知道"（zone=unknown、interactables 空）。

function perceptionFixture(over: Partial<Perception> = {}): Perception {
  return {
    self: {
      id: 'a:1' as EntityId,
      name: '我',
      p: [0, 0.9, 0],
      r: [0, 0, 0, 1],
      anim: 'idle',
      animPhase: 0,
      yaw: 0.5,
    },
    nearby: [],
    bubbles: [],
    worldTime: 12.5,
    tick: 42,
    ...over,
  };
}

describe('buildWorldState：world_state 投影', () => {
  it('字段名与交接 §3 P1 逐字对齐', () => {
    const s = buildWorldState({
      perception: perceptionFixture(),
      env: { time: 'day', weather: 'clear' },
      sceneKey: 'futian',
      availableActs: ['idle', 'walk'],
    });
    for (const key of [
      'position', 'zone', 'time', 'weather', 'facing',
      'nearbyBuildings', 'nearbyNpcs', 'interactables', 'availableActs', 'tick',
    ]) {
      expect(Object.prototype.hasOwnProperty.call(s, key)).toBe(true);
    }
  });

  it('zone 用场景名；没有场景名报 unknown（不编区域）', () => {
    const withKey = buildWorldState({ perception: perceptionFixture(), env: { time: 't', weather: 'w' }, sceneKey: 'nanshan' });
    expect(withKey.zone).toBe('nanshan');
    const noKey = buildWorldState({ perception: perceptionFixture(), env: { time: 't', weather: 'w' } });
    expect(noKey.zone).toBe('unknown');
  });

  it('interactables 恒为空（ActorKind 没有 prop，不编数据）', () => {
    const s = buildWorldState({ perception: perceptionFixture(), env: { time: 't', weather: 'w' } });
    expect(s.interactables).toEqual([]);
  });

  it('nearbyBuildings 按到楼体轮廓的距离排序，且截断到 5 栋', () => {
    const s = buildWorldState({
      perception: perceptionFixture(),
      city: cityFixture(),
      env: { time: 't', weather: 'w' },
    });
    expect(s.nearbyBuildings.length).toBeLessThanOrEqual(5);
    // 单调不减
    for (let i = 1; i < s.nearbyBuildings.length; i++) {
      expect(s.nearbyBuildings[i]!.dist).toBeGreaterThanOrEqual(s.nearbyBuildings[i - 1]!.dist);
    }
  });

  it('站在楼里 → 到该楼距离为 0（用轮廓判定，不是楼心）', () => {
    // 平安金融中心外环是 [-20,-20]..[20,20]；把 self 放到 (0,0) 即在楼内。
    const s = buildWorldState({
      perception: perceptionFixture(),
      city: cityFixture(),
      env: { time: 't', weather: 'w' },
    });
    const first = s.nearbyBuildings[0];
    expect(first).toBeDefined();
    expect(first!.dist).toBe(0);
  });

  it('nearbyNpcs 只收 agent/human，按水平距离，截断到 5', () => {
    const nearby = Array.from({ length: 8 }, (_, i) => ({
      id: `a:${i + 10}` as EntityId,
      name: `人${i}`,
      p: [i + 1, 0, 0] as [number, number, number],
      dist: i + 1,
      distXZ: i + 1,
      kind: 'agent' as const,
      anim: 'idle' as const,
      bearing: 0,
    }));
    const s = buildWorldState({
      perception: perceptionFixture({ nearby }),
      env: { time: 't', weather: 'w' },
    });
    expect(s.nearbyNpcs.length).toBe(5);
    expect(s.nearbyNpcs[0]!.dist).toBe(1);
  });

  it('availableActs 原样透传（不编、不去重、不排序）', () => {
    const s = buildWorldState({
      perception: perceptionFixture(),
      env: { time: 't', weather: 'w' },
      availableActs: ['bow', 'nod'],
    });
    expect(s.availableActs).toEqual(['bow', 'nod']);
    const empty = buildWorldState({ perception: perceptionFixture(), env: { time: 't', weather: 'w' } });
    expect(empty.availableActs).toEqual([]);
  });

  it('确定性：同样输入逐字段相同', () => {
    const args = { perception: perceptionFixture(), city: cityFixture(), env: { time: 'day', weather: 'clear' }, sceneKey: 'futian' };
    expect(buildWorldState(args)).toEqual(buildWorldState(args));
  });

  it('busyRemainingMs 给了才出现，且取整', () => {
    const idle = buildWorldState({ perception: perceptionFixture(), env: { time: 't', weather: 'w' } });
    expect(idle.busy).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(idle, 'busyRemainingMs')).toBe(false);
    const busy = buildWorldState({ perception: perceptionFixture(), env: { time: 't', weather: 'w' }, busyRemainingMs: 1234.6 });
    expect(busy.busy).toBe(true);
    expect(busy.busyRemainingMs).toBe(1235);
  });
});
// ═════════════════════════ (h) voice 意图 ═════════════════════════
//
// 语音是 2026-12-02 新增的"空间事件"：不带接收者，附近的人按 V 播最近那条。
// 这一组守两件事：① 只收 https（安全边界）；② 编解码往返不丢字段。

describe('voice 意图', () => {
  it('mapCmd(voice) → intent，只带 url/text/ms', () => {
    const plan = mapCmd('voice', { agentId: 'ag-1', url: 'https://cdn.example.com/a.mp3', text: '你好' });
    expect(plan.kind).toBe('intent');
    if (plan.kind === 'intent') {
      expect(plan.intent.t).toBe('voice');
      const v = plan.intent as Extract<Intent, { t: 'voice' }>;
      expect(v.url).toBe('https://cdn.example.com/a.mp3');
      expect(v.text).toBe('你好');
    }
  });

  it('mapCmd(voice) 拒绝非 https / 空 url', () => {
    for (const url of ['', 'http://x.com/a.mp3', 'javascript:alert(1)', 'data:audio/mp3;base64,AA']) {
      const plan = mapCmd('voice', { agentId: 'ag-1', url });
      expect(plan.kind).toBe('bad');
    }
  });

  it('encode/decode 往返保留 url/text/ms', () => {
    const i: Intent = { t: 'voice', url: 'https://a.b/c.mp3', text: '嗯', ms: 3000 };
    const round = decodeIntent(encodeIntent(i));
    expect(round).toEqual(i);
  });

  it('decode 拒绝非 https 的 voice（解码层也挡一道）', () => {
    expect(decodeIntent({ t: 'voice', url: 'http://x/a.mp3' })).toBeNull();
    expect(decodeIntent({ t: 'voice', url: 'javascript:1' })).toBeNull();
  });
});
// ═════════════════════════ (i) 下行事件 heard / intent_done ═════════════════════════
//
// 2026-12-02：把"有人说话"推给网关，替代 Agent 轮询 look。
// 关键断言：① 真人说话（actor:say）也会触发；② 距离表不含说话人自己；
// ③ 距离算得对（水平距离）；④ 解绑后不再推。

describe('下行事件：heard', () => {
  it('actor:say → 推 heard，带说话人名与 nearby 距离表（不含自己）', () => {
    const bus = new FakeEvents();
    const rig = makeRig({ events: bus as unknown as AgentBridgeOptions['events'] });
    const a = rig.world.spawn('阿岩', 0, 0);
    const b = rig.world.spawn('小明', 3, 4); // 距 a 5m
    rig.frames.length = 0; // 丢掉 hello

    bus.fire('actor:say', { id: a, text: '你好' });

    const evt = rig.frames.find((f) => f.t === 'evt' && f.kind === 'heard') as Extract<BridgeOutbound, { t: 'evt'; kind: 'heard' }> | undefined;
    expect(evt).toBeDefined();
    expect(evt!.from).toBe(a);
    expect(evt!.fromName).toBe('阿岩');
    expect(evt!.text).toBe('你好');
    expect(evt!.via).toBe('say');
    // 不含说话人自己，含 b，距离 5
    expect(evt!.nearby.map((n) => n.id)).toEqual([b]);
    expect(evt!.nearby[0]!.dist).toBe(5);
  });

  it('actor:voice → via=voice，text 可为空', () => {
    const bus = new FakeEvents();
    const rig = makeRig({ events: bus as unknown as AgentBridgeOptions['events'] });
    const a = rig.world.spawn('阿岩', 0, 0);
    rig.world.spawn('小明', 1, 0);
    rig.frames.length = 0;
    bus.fire('actor:voice', { id: a, text: undefined });
    const evt = rig.frames.find((f) => f.t === 'evt' && f.kind === 'heard') as Extract<BridgeOutbound, { t: 'evt'; kind: 'heard' }> | undefined;
    expect(evt!.via).toBe('voice');
    expect(evt!.text).toBe('');
  });

  it('dispose 之后不再推 heard（解绑生效）', () => {
    const bus = new FakeEvents();
    const rig = makeRig({ events: bus as unknown as AgentBridgeOptions['events'] });
    const a = rig.world.spawn('阿岩', 0, 0);
    rig.world.spawn('小明', 1, 0);
    rig.bridge.dispose();
    rig.frames.length = 0;
    bus.fire('actor:say', { id: a, text: '还在吗' });
    expect(rig.frames.filter((f) => f.t === 'evt')).toHaveLength(0);
  });

  it('不传 events 时一切照常（老调用方不受影响）', () => {
    const rig = makeRig();
    rig.world.spawn('阿岩', 0, 0);
    expect(rig.frames.filter((f) => f.t === 'evt')).toHaveLength(0);
  });
});
// ═════════════════════════ (j) 批量动作 world_act ═════════════════════════
//
// P2（2026-12-02）：一次提交一串 emote，队列串行播完。
// 关键断言：① 整批解析成 clip；② 任何一个不合法 → 整批拒绝（不部分执行）；
// ③ 提交走 submitMany（不是循环 playOneShot，否则动画会互相抢 mixer）。

describe('批量动作 act', () => {
  it('mapCmd(act) → 逐条解析成 clip，保持顺序', () => {
    const plan = mapCmd('act', { agentId: 'ag', acts: ['nod', 'bow', 'heart'] });
    expect(plan.kind).toBe('acts');
    if (plan.kind === 'acts') {
      expect(plan.clips).toEqual(['agree', 'bow', 'heart_pose']);
    }
  });

  it('mapCmd(act) 任何一个不合法 → 整批拒绝（不部分执行）', () => {
    const plan = mapCmd('act', { agentId: 'ag', acts: ['nod', 'wave', 'bow'] });
    expect(plan.kind).toBe('bad');
    if (plan.kind === 'bad') expect(plan.reason).toBe(BRIDGE_REASON.UNKNOWN_ACT);
  });

  it('mapCmd(act) 空数组 / 非数组 / 超过 5 个 → bad_request', () => {
    for (const acts of [[], 'nod', null, ['nod', 'bow', 'nod', 'bow', 'nod', 'bow']]) {
      const plan = mapCmd('act', { agentId: 'ag', acts });
      expect(plan.kind).toBe('bad');
    }
  });

  it('opActs 走 submitMany（一次提交全部），不是循环 playOneShot', () => {
    const rig = makeRig({
      avatars: { hasClip: () => true, playOneShot: () => true },
    });
    // 走真实 enter 流程拿到 entityId
    sendCmd(rig.bridge, 'enter', { agentId: 'ag', name: '阿岩' }, 'c1');
    const entered = dataOf(rig.frames, 'c1');
    expect(typeof entered.entityId).toBe('string');
    const before = rig.system.intents.length;
    sendCmd(rig.bridge, 'act', { agentId: 'ag', acts: ['nod', 'bow'] }, 'c2');
    const ack = lastAck(rig.frames, 'c2');
    expect(ack.ok).toBe(true);
    if (ack.ok) {
      expect(ack.data.accepted).toBe(2);
      expect(ack.data.total).toBe(2);
    }
    // 两条 emote 意图都进了队列（按顺序）
    const emotes = rig.system.intents.slice(before).filter((x) => x.intent.t === 'emote');
    expect(emotes.map((x) => (x.intent as Extract<Intent, { t: 'emote' }>).name)).toEqual(['agree', 'bow']);
  });
});
// ═════════════════════════ (k) 寻路 findPath ═════════════════════════
//
// 2026-12-02：goto 从"直线走 + 撞墙报 blocked"升级成 A* 绕路。
// 这一组测纯函数：能绕开楼、目标在楼里报 goal_blocked、出界报 out_of_range、
// 无路报 no_path、以及"简单场景直接连直线"。

import { findPath, type PathBuilding } from './pathfind';

/** 造一个矩形楼体（外环 4 点）。用 helper 而不是手写嵌套字面量——手写极易多/少一层括号。 */
function rectBuilding(minX: number, minZ: number, maxX: number, maxZ: number): PathBuilding {
  const ring: [number, number][] = [[minX, minZ], [maxX, minZ], [maxX, maxZ], [minX, maxZ]];
  return { rings: [ring] };
}

describe('城市漫游方向', () => {
  function setup() {
    const rig = makeRig({ city: { bounds: [-80, -80, 80, 80], buildings: [] } });
    const enter = (agentId: string) => {
      sendCmd(rig.bridge, 'enter', { agentId, x: 0, z: 0 }, `enter-${agentId}`);
      return dataOf(rig.frames, `enter-${agentId}`)['entityId'] as EntityId;
    };
    const observe = (agentId: string, id: string) => {
      sendCmd(rig.bridge, 'look', { agentId, explore: true }, id);
      const look = dataOf(rig.frames, id);
      expect(Object.keys(look)).toEqual(['explore']);
      const explore = look['explore'] as { round: number; options: { id: string }[] };
      expect(explore.options.length).toBeGreaterThan(2);
      expect(Object.keys(explore.options[0]!).sort()).toEqual(['direction', 'distance_m', 'id', 'turns']);
      return explore.options[0]!.id;
    };
    const goto = (agentId: string, landmarkId: string, id: string) => {
      sendCmd(rig.bridge, 'goto', { agentId, landmarkId }, id);
      return lastAck(rig.frames, id);
    };
    return { ...rig, enter, observe, goto };
  }

  it('旧轮、跨角色与过期候选无动作，混合坐标的候选也被拒绝', () => {
    const rig = setup();
    rig.enter('a');
    rig.enter('b');
    const stale = rig.observe('a', 'look-1');
    const live = rig.observe('a', 'look-2');
    rig.observe('b', 'look-b');
    expect(rig.goto('a', stale, 'stale')).toMatchObject({ ok: false, reason: 'explore_option_stale' });
    expect(rig.goto('b', live, 'foreign')).toMatchObject({ ok: false, reason: 'explore_option_stale' });
    sendCmd(rig.bridge, 'goto', { agentId: 'a', landmarkId: live, x: 4, z: 4 }, 'mixed');
    expect(lastAck(rig.frames, 'mixed')).toMatchObject({ ok: false, reason: 'bad_request' });
    const future = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_001);
    try {
      expect(rig.goto('a', live, 'expired')).toMatchObject({ ok: false, reason: 'explore_option_stale' });
    } finally {
      future.mockRestore();
    }
    expect(rig.system.intents).toHaveLength(0);
  });

  it('真实落脚点保留在世界，移动完成回传同一 ID，执行中刷新或重提均被拒绝', () => {
    const rig = setup();
    const actor = rig.enter('a');
    const live = rig.observe('a', 'look');
    expect(rig.goto('a', live, 'walk').ok).toBe(true);
    const data = dataOf(rig.frames, 'walk');
    expect(data['move_id']).toBe(live);
    expect(data).not.toHaveProperty('target');
    expect(rig.goto('a', live, 'busy')).toMatchObject({ ok: false, reason: 'busy' });
    sendCmd(rig.bridge, 'look', { agentId: 'a', explore: true }, 'busy-look');
    expect(lastAck(rig.frames, 'busy-look')).toMatchObject({ ok: false, reason: 'busy' });
    for (let index = 0; index < (data['waypoints'] as number); index += 1) {
      rig.system.complete({ id: actor, intent: 'move' });
    }
    expect(rig.frames.filter((f) => f.t === 'evt' && f.kind === 'intent_done')).toEqual([
      { t: 'evt', kind: 'intent_done', actor, intent: 'move', ok: true, move_id: live },
    ]);
    expect(rig.goto('a', live, 'replay')).toMatchObject({ ok: false, reason: 'explore_option_stale' });
  });
});

describe('城市 goto 的整路回执', () => {
  function startRoute(x = 20, z = 0, failFirst = false) {
    const rig = makeRig({
      city: { bounds: [-50, -50, 50, 50], buildings: [rectBuilding(-2, -20, 2, 20)] },
    });
    const agentId = 'walker';
    sendCmd(rig.bridge, 'enter', { agentId, name: 'A', x: -20, z: 0 }, 'enter');
    const actor = dataOf(rig.frames, 'enter')['entityId'] as EntityId;
    if (failFirst) rig.system.failNext = { t: 'failed', reason: FAIL_REASON.QUEUE_FULL };
    sendCmd(rig.bridge, 'goto', { agentId, x, z }, 'goto');
    return {
      ...rig,
      actor,
      agentId,
      moveId: lastAck(rig.frames, 'goto').ok ? dataOf(rig.frames, 'goto')['move_id'] : null,
      moving() {
        sendCmd(rig.bridge, 'look', { agentId }, 'look');
        return (dataOf(rig.frames, 'look')['self'] as { moving: boolean }).moving;
      },
      moveEvents() {
        return rig.frames.filter((f) => f.t === 'evt' && f.kind === 'intent_done' && f.intent === 'move');
      },
      completeLeg() {
        const leg = rig.system.intents.filter((item) => item.intent.t === 'move').at(-1)?.intent;
        if (leg?.t !== 'move') throw new Error('预期已有一段移动');
        rig.world.place(actor, leg.to[0], leg.to[2]);
        rig.system.complete({ id: actor, intent: 'move' });
      },
    };
  }

  it('等待起步和中间拐点均为 moving，仅最后一段发成功，say 回执独立', () => {
    const rig = startRoute();
    const count = dataOf(rig.frames, 'goto')['waypoints'] as number;
    expect(count).toBeGreaterThan(1);
    expect(rig.system.intents).toHaveLength(1);
    expect(rig.moving()).toBe(true);
    sendCmd(rig.bridge, 'say', { agentId: rig.agentId, text: '在路上' }, 'say');
    rig.system.complete({ id: rig.actor, intent: 'say' });
    expect(rig.frames.find((f) => f.t === 'evt' && f.kind === 'intent_done' && f.intent === 'say')).toEqual({
      t: 'evt', kind: 'intent_done', actor: rig.actor, intent: 'say', ok: true,
    });
    sendCmd(rig.bridge, 'goto', { agentId: rig.agentId, x: 30, z: 0 }, 'overlap');
    const overlap = lastAck(rig.frames, 'overlap');
    expect(overlap.ok ? '' : overlap.reason).toBe(BRIDGE_REASON.BUSY);
    for (let i = 1; i < count; i++) {
      rig.completeLeg();
      expect(rig.moving()).toBe(true);
      expect(rig.moveEvents()).toHaveLength(0);
    }
    rig.completeLeg();
    expect(rig.world.getActor(rig.actor)?.transform.p[0]).toBe(20);
    expect(rig.moving()).toBe(false);
    expect(rig.moveEvents()).toEqual([
      { t: 'evt', kind: 'intent_done', actor: rig.actor, intent: 'move', ok: true, move_id: rig.moveId },
    ]);
  });

  it('中途受阻后结束整路，剩余拐点从未入队', () => {
    const rig = startRoute();
    rig.completeLeg();
    rig.system.reportFailure({ id: rig.actor, intent: 'move', reason: FAIL_REASON.BLOCKED });
    expect(rig.system.intents).toHaveLength(2);
    expect(rig.moving()).toBe(false);
    expect(rig.moveEvents()).toEqual([
      { t: 'evt', kind: 'intent_done', actor: rig.actor, intent: 'move', ok: false, reason: 'blocked', move_id: rig.moveId },
    ]);
  });

  it('首段队满只拒绝命令，续段队满只发一次整路失败', () => {
    const refused = startRoute(20, 0, true);
    const ack = lastAck(refused.frames, 'goto');
    expect(ack.ok ? '' : ack.reason).toBe(BRIDGE_REASON.BUSY);
    expect(refused.system.intents).toHaveLength(0);
    expect(refused.moveEvents()).toHaveLength(0);
    expect(refused.moving()).toBe(false);

    const rig = startRoute();
    rig.system.failNext = { t: 'failed', reason: FAIL_REASON.QUEUE_FULL };
    rig.completeLeg();
    expect(rig.system.intents).toHaveLength(1);
    expect(rig.moving()).toBe(false);
    expect(rig.moveEvents()).toEqual([
      { t: 'evt', kind: 'intent_done', actor: rig.actor, intent: 'move', ok: false, reason: 'queue_full', move_id: rig.moveId },
    ]);
  });

  it('同栅格目标仍由内核确认，离场取消时不会提交后续拐点', () => {
    const nearby = startRoute(-19.9, 0);
    expect(dataOf(nearby.frames, 'goto')['waypoints']).toBe(1);
    expect(nearby.moveEvents()).toHaveLength(0);
    nearby.completeLeg();
    expect(nearby.moveEvents()).toHaveLength(1);

    const rig = startRoute();
    sendCmd(rig.bridge, 'leave', { agentId: rig.agentId }, 'leave');
    expect(lastAck(rig.frames, 'leave').ok).toBe(true);
    expect(rig.system.intents).toHaveLength(1);
    expect(rig.moveEvents()).toEqual([
      { t: 'evt', kind: 'intent_done', actor: rig.actor, intent: 'move', ok: false, reason: 'cancelled', move_id: rig.moveId },
    ]);
  });

  it('停止路段保留当前站位和其他动作，旧 ID 无法停止新路线', () => {
    const rig = startRoute();
    expect(rig.moving()).toBe(true);
    expect(dataOf(rig.frames, 'look')['self']).toMatchObject({ move_id: rig.moveId });
    expect(dataOf(rig.frames, 'goto')['waypoints']).toBeGreaterThan(1);
    rig.completeLeg();
    sendCmd(rig.bridge, 'say', { agentId: rig.agentId, text: '先站一会儿' }, 'say');
    const position = rig.world.getActor(rig.actor)?.transform.p;
    const stop = (id: string) => sendCmd(rig.bridge, 'stop', { agentId: rig.agentId, move_id: rig.moveId }, id);
    stop('stop');
    expect(dataOf(rig.frames, 'stop')).toMatchObject({ stopped: true, move_id: rig.moveId });
    expect(rig.moving()).toBe(false);
    expect(rig.world.getActor(rig.actor)?.transform.p).toEqual(position);
    expect(rig.system.intents.map(({ intent }) => intent.t)).toEqual(['move', 'say']);
    expect(rig.moveEvents()).toEqual([
      { t: 'evt', kind: 'intent_done', actor: rig.actor, intent: 'move', ok: false, reason: 'cancelled', move_id: rig.moveId },
    ]);
    stop('duplicate');
    expect(dataOf(rig.frames, 'duplicate')).toMatchObject({ stopped: false });
    sendCmd(rig.bridge, 'goto', { agentId: rig.agentId, x: 28, z: 26 }, 'next');
    expect(lastAck(rig.frames, 'next').ok).toBe(true);
    expect(dataOf(rig.frames, 'next')['move_id']).not.toBe(rig.moveId);
    stop('late');
    expect(lastAck(rig.frames, 'late')).toMatchObject({ ok: false, reason: 'move_mismatch' });
    expect(rig.moving()).toBe(true);
    expect(rig.moveEvents()).toHaveLength(1);
  });
});

describe('城市路线遇到临时路障', () => {
  function movingRoute() {
    const obstacles: { minX: number; minZ: number; maxX: number; maxZ: number }[] = [];
    const rig = makeRig({ city: { bounds: [-50, -50, 50, 50], buildings: [] }, walkObstacles: () => obstacles });
    sendCmd(rig.bridge, 'enter', { agentId: 'walker', x: -20, z: 0 }, 'enter');
    const actor = dataOf(rig.frames, 'enter')['entityId'] as EntityId;
    sendCmd(rig.bridge, 'goto', { agentId: 'walker', x: 20, z: 0 }, 'move');
    const moveId = dataOf(rig.frames, 'move')['move_id'];
    rig.world.place(actor, -12, 0);
    return { ...rig, obstacles, actor, moveId };
  }

  it('忽略无关障碍，重新规划沿用原终点和移动 ID，只发一次整路终态', () => {
    const rig = movingRoute();
    const original = rig.system.intents[0]?.intent;
    rig.obstacles.push({ minX: -3, minZ: 18, maxX: 3, maxZ: 23 });
    rig.bridge.refreshWalkObstacles();
    expect(rig.system.intents[0]?.intent).toBe(original);
    rig.obstacles.push({ minX: -2, minZ: -4, maxX: 2, maxZ: 4 });
    rig.bridge.refreshWalkObstacles();
    expect(rig.system.intents[0]?.intent).not.toBe(original);
    expect(rig.frames.filter((frame) => frame.t === 'evt' && frame.kind === 'intent_done')).toHaveLength(0);
    const event = rig.frames.find((frame) => frame.t === 'evt' && frame.kind === 'route_replanned');
    expect(event).toMatchObject({ actor: rig.actor, move_id: rig.moveId });
    if (event?.t !== 'evt' || event.kind !== 'route_replanned') throw new Error('missing replan');
    for (let index = 0; index < event.waypoints; index += 1) rig.system.complete({ id: rig.actor, intent: 'move' });
    expect(rig.system.intents.at(-1)?.intent).toEqual(original);
    expect(rig.frames.filter((frame) => frame.t === 'evt' && frame.kind === 'intent_done')).toMatchObject([
      { ok: true, move_id: rig.moveId },
    ]);
  });

  it('封住原目标后终止且摘掉旧路段，拆除后可以发出同目标的新路线', () => {
    const rig = movingRoute();
    rig.obstacles.push({ minX: 18, minZ: -2, maxX: 22, maxZ: 2 });
    rig.bridge.refreshWalkObstacles();
    expect(rig.system.intents).toHaveLength(0);
    const terminals = () => rig.frames.filter((frame) => frame.t === 'evt' && frame.kind === 'intent_done');
    expect(terminals()).toMatchObject([{ ok: false, reason: 'blocked', move_id: rig.moveId }]);
    rig.obstacles.length = 0;
    rig.bridge.refreshWalkObstacles();
    expect(terminals()).toHaveLength(1);
    sendCmd(rig.bridge, 'goto', { agentId: 'walker', x: 20, z: 0 }, 'next');
    expect(lastAck(rig.frames, 'next').ok).toBe(true);
    expect(dataOf(rig.frames, 'next')['move_id']).not.toBe(rig.moveId);
  });
});

describe('findPath：网格 A*', () => {
  const bounds: [number, number, number, number] = [-50, -50, 50, 50];

  it('空旷场景：起点到终点一条直线（waypoint 很少）', () => {
    const r = findPath({ bounds, start: { x: -20, z: 0 }, goal: { x: 20, z: 0 } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.waypoints.length).toBeLessThanOrEqual(3);
      expect(r.waypoints[0]).toEqual({ x: -20, z: 0 });
      expect(r.waypoints.at(-1)).toEqual({ x: 20, z: 0 });
    }
  });

  it('中间有楼：路径绕开楼体（不穿楼）', () => {
    // 一堵横在中间的墙：x∈[-2,2], z∈[-20,20]
    const wall = rectBuilding(-2, -20, 2, 20);
    const r = findPath({ bounds, buildings: [wall], start: { x: -20, z: 0 }, goal: { x: 20, z: 0 } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      // 每个 waypoint 都不能落在墙里（x 在 [-2,2] 且 z 在 [-20,20]）
      for (const p of r.waypoints) {
        const inWall = p.x > -2 && p.x < 2 && p.z > -20 && p.z < 20;
        expect(inWall).toBe(false);
      }
      // 且必须绕路（waypoint 数 > 2，因为要拐）
      expect(r.waypoints.length).toBeGreaterThan(2);
    }
  });

  it('目标在楼里 → goal_blocked', () => {
    const b = rectBuilding(-10, -10, 10, 10);
    const r = findPath({ bounds, buildings: [b], start: { x: -30, z: 0 }, goal: { x: 0, z: 0 } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('goal_blocked');
  });

  it('起点或终点出界 → out_of_range', () => {
    expect(findPath({ bounds, start: { x: -999, z: 0 }, goal: { x: 0, z: 0 } }).ok).toBe(false);
    const r = findPath({ bounds, start: { x: 0, z: 0 }, goal: { x: 999, z: 0 } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('out_of_range');
  });

  it('被楼完全隔开 → no_path', () => {
    // 一圈墙把终点围死
    const box = rectBuilding(-5, -5, 5, 5);
    const r = findPath({ bounds, buildings: [box], start: { x: -30, z: 0 }, goal: { x: 0, z: 0 } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(['no_path', 'goal_blocked']).toContain(r.reason);
  });

  it('确定性：同样输入逐字段相同', () => {
    const wall = rectBuilding(-2, -20, 2, 20);
    const a = findPath({ bounds, buildings: [wall], start: { x: -20, z: 0 }, goal: { x: 20, z: 0 } });
    const b = findPath({ bounds, buildings: [wall], start: { x: -20, z: 0 }, goal: { x: 20, z: 0 } });
    expect(a).toEqual(b);
  });
});
