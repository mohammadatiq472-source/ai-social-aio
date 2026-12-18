/**
 * 浏览器侧 Agent 桥：世界页面 ←→ 外部 Agent 网关（`world/scripts/agent-gateway.mjs`）。
 *
 * 它存在的理由只有一句：**世界在浏览器里跑，Agent 在世界外面**。
 * 网关（Node）已经写好了 HTTP 面（`/agents/*`，Bearer）与桥接面（`/bridge?token=…`），
 * 但桥接面的浏览器那一端一直是空的——所以 AIO 的 `world_*` 工具打过来只会拿到
 * `world_unavailable`。这个文件就是补上那一端：连上去、说你好、收命令、回执。
 *
 * ═════════════════════ 五个刻意的决定 ═════════════════════
 *
 * 1. **命令通道用 JSON 文本帧，不复用 `net/protocol.ts` 的二进制。**
 *    网关文件头已经把理由写透了：`protocol.ts` 定的是第一人称多人的**连续摇杆量**
 *    与 20Hz 位姿广播，而 Agent 发的是**离散语义意图**且一条要等一条回执。
 *    把意图塞进 `InputMsg` 没有字段可放，把回执塞进 `SnapshotMsg` 会被下一帧覆盖。
 *    所以这里只做「命令/回执子集」，`protocol.ts` 一个字节都没动。
 *
 * 2. **纯逻辑先导出，类只管生命周期。**
 *    白名单解析（`resolveEmote`）、命令映射（`mapCmd`）、俯视 SVG（`buildSnapshotSvg`）
 *    都是纯函数——单测不需要真世界、不需要 WebSocket、不需要 GL。
 *    这不是洁癖：这个模块的失败模式几乎都在"脏输入"和"状态记账"上，
 *    真正难测的是那两块，而它们恰好可以做成纯的。
 *
 * 3. **`goto` 绝不瞬移，也绝不假装走到了。**
 *    `goto` 先回目标，再用 `intent_done` 回报整路终态。城市路线每次只提交一段，
 *    由执行器与 CharacterController 实际走到拐点后再提交下一段。
 *    城市路线在等待起步及段间也算 moving，直到最后一段完成或任一段失败。
 *
 * 4. **坏输入只降级，不抛。**
 *    这一层的调用方是渲染循环（`ws.onmessage`），这里抛一个异常就是整个世界卡死。
 *    所以：坏 JSON → 尽力从原文里捞回命令 id 再回 `bad_request`；连 id 都捞不到 →
 *    只发一条事件（**没有 id 就没法 ack**，网关只能等自己的 8s 超时——这是协议边界，
 *    不是这里的疏忽）；未知 `t` / 未知 `op` / 缺 args / `agentId` 不是字符串 → 全部
 *    `bad_request`。一条命令失败必须**说清楚**，这是整层的意义。
 *
 * 5. **`emote` 在桥里落到渲染层，而不是提交意图。**
 *    `agents/system.ts` 里 `hooks.emote` 目前是**空实现**（M5 的化身动画由渲染层消费），
 *    提交一条 emote 意图只会白占一个队列格、并让执行器忙 1s，什么也不会发生。
 *    所以桥直接调注入的 `AvatarPlayback.playOneShot`，并把**真的播出去的那个 clip 名**
 *    作为 `visual` 回执——播不出来就是 `missing_clip`，不是"假装播了"。
 *
 * ═════════════════════ 接线契约（Lead 在 main.ts 里照抄） ═════════════════════
 *
 * ```ts
 * const bridge = new AgentBridge({
 *   system: demo.system,        // AgentSystem（agents/index.ts 的对外 API）
 *   actors: world,              // core/world.ts 的 World（结构类型，只用 4 个读操作）
 *   worldName: city?.sceneKey ?? 'demo',
 *   city: city?.data,           // 只读：快照要楼体轮廓与 bounds；不给就退化成网格
 *   avatars: {                  // 可选：不给则 emote 一律 missing_clip（没有化身可播）
 *     playOneShot: (id, clip) => agentAvatars?.playOneShot(id, clip) ?? false,
 *     hasClip: (id, clip) => agentAvatars?.debug().find(v => v.id === id)?.clips.includes(clip) ?? false,
 *   },
 *   // 远程 Agent 是"世界跑起来之后"才进场的，渲染层必须补一个化身，否则它会动但看不见。
 *   onJoined: (id, name) => void agentAvatars?.add({ id, name }),
 *   onLeft: (id) => console.debug('[bridge] 离场', id),
 *   env: () => ({ time: `${mainline?.hour ?? 0}:00`, weather: key === 'storm' ? 'rain' : 'clear' }),
 *   onEvent: (e) => console.debug('[bridge]', e.type),
 * });
 * bridge.connect(import.meta.env.VITE_GATEWAY_URL, gatewayToken);
 * // 卸载时：bridge.dispose()
 * ```
 *
 * 三条别踩的坑：
 * - `connect` 的 token 走**参数**，不要拼进 URL 再交给别人打印（URL 会被日志留存）。
 * - `dispose()` 只关 socket，**不动**世界里的 Agent：HMR/严格模式下 dispose→connect
 *   会连两次，若 dispose 顺手 leave 掉，Lead 的 6 个演示角色会被清空。
 * - 网关是「单桥接」：刷新页面时新连接会顶掉旧连接，所以重连一定会发生一次
 *   `close` 再 `open`，这不是错误。
 */

import type { AnimName, EntityId, Intent, IntentResult } from '../core/types';
import { findPath, buildPathGrid, nearestWalkablePoint, type PathGrid } from './pathfind';
import { findExplorationOptions, type ExplorationOption } from './exploration';
import { blocksWalkSegment, findPathAroundObstacles, withWalkObstacles, type WalkObstacle } from './dynamic-path';
import type { Perception, PerceiveOptions } from '../agents/perceive';
import type { NpcSystem } from '../agents/npc';
import { PHASES, type SchedulePhase } from '../agents/schedule';
import { FAIL_REASON } from '../agents/queue';

// ───────────────────────────── 常量 ─────────────────────────────

/** 桥接协议版本。与网关的 `PROTO_VERSION` 必须相等（不一致网关会当作未知世界）。 */
export const BRIDGE_PROTO = 1;

/** 桥接路径。网关只认 `/bridge`，其余路径直接 404。 */
export const BRIDGE_PATH = '/bridge';

/** 回执 `message` 的上限：网关那边也会 `slice(0,160)`，这里先截断，别浪费帧。 */
export const MAX_ACK_MESSAGE = 160;

/** 快照 SVG 的字节上限（UTF-8）。见 `buildSnapshotSvg` 的预算说明。 */
export const SNAPSHOT_MAX_BYTES = 40 * 1024;

/**
 * 到达判定（米，仅水平）。必须**大于**执行器的 `arriveRadius`（默认 0.25）：
 * 执行器认为"到了"的位置可能离目标点还有 0.24m，若这里也用 0.25，
 * 就会在"物理已停、账还没清"的那一两帧里来回抖。
 */
export const ARRIVE_XZ = 0.5;

/** 一条 move 的记账最长保留时间。执行器自己有超时（距离/速度×3 + 2s），这里只是兜底。 */
export const DEFAULT_MOVE_TIMEOUT_MS = 180_000;

/** `say` 的字数上限。网关 `slice(0,200)`、AIO 侧 200——这里同口径，超了直接报错而不是偷偷截断。 */
export const SAY_MAX_CHARS = 200;

/** Agent 名上限（网关已 `slice(0,24)`）。 */
export const NAME_MAX_CHARS = 24;

/**
 * 一次 `world_act` 最多几个动作（2026-12-02）。
 *
 * 为什么是 5 而不是"随便多少"：意图队列上限是 8（`MAX_PENDING_INTENTS`），
 * 而批量动作会一次性塞进去。给 5 留出 3 个空位给"移动/说话"等其它意图，
 * 否则一个 `act` 就能把队列占满，接下来的 `goto` 直接 `busy`。
 */
export const MAX_ACTS_PER_CALL = 5;

/** agentId 上限。它同时是 Map 的 key，太长的 key 只会拖慢与污染日志。 */
export const AGENT_ID_MAX_CHARS = 64;

/** 断线重连：1s 起、翻倍、封顶 10s。 */
export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 10_000;

/**
 * 失败原因码（与网关文件头的 `reason` 词表逐字对齐）。
 *
 * ⚠ 这份表**只许**出现网关认识的码：网关按它映射 HTTP 状态（404/429/400/504），
 * 自造一个码会被网关落到 400，AIO 侧读到的 `error` 就变成了它不认识的字符串。
 */
export const BRIDGE_REASON = {
  /** 这个 agentId 从没 enter 过，或已经 leave / 世界把我们忘了。 */
  NOT_IN_WORLD: 'not_in_world',
  /** 动作名不在白名单里。 */
  UNKNOWN_ACT: 'unknown_act',
  /** 动作在白名单里，但这副化身没有对应的 clip（资产缺口，不是调用方的错）。 */
  MISSING_CLIP: 'missing_clip',
  /** 目标点不在可行走的地面上（执行器报 unreachable）。 */
  NOT_GROUNDED: 'not_grounded',
  /** 队列满 / 执行器正忙。 */
  BUSY: 'busy',
  /** 目标点超出场景 bounds。 */
  OUT_OF_RANGE: 'out_of_range',
  EXPLORE_OPTION_STALE: 'explore_option_stale',
  MOVE_MISMATCH: 'move_mismatch',
  /** 走路被挡 / 找不到路。 */
  NO_PATH: 'no_path',
  /** 执行超时。 */
  TIMEOUT: 'timeout',
  /** 帧本身就不合法（坏 JSON、未知 op、缺字段、类型不对）。 */
  BAD_REQUEST: 'bad_request',
  /** 这个世界没有接入第一视角渲染器，或本次真实采集失败。 */
  AGENT_EYE_UNAVAILABLE: 'agent_eye_unavailable',
  NPC_NOT_FOUND: 'npc_not_found',
  NPC_EXISTS: 'npc_exists',
  NPC_LIMIT: 'npc_limit',
} as const;

export type BridgeReason = (typeof BRIDGE_REASON)[keyof typeof BRIDGE_REASON];

// ───────────────────────────── 动作白名单 ─────────────────────────────

/**
 * AIO 侧（`src/mcp/world-tools.mjs`）已经对外承诺的白名单，**逐字照抄**。
 *
 * 这里有一个必须说清楚的割裂：**白名单是"语义动作名"，不是资产 clip 名**。
 * 资产（`assets/registry.ts` 的 `WHALEGIRL.animations`）只有 20 条 clip，
 * 里面**没有 wave，也没有 dance**。把它们从白名单里删掉会让 AIO 的工具描述说谎；
 * 假装能播则会让 Agent 收到 `ok:true` 但屏幕上一动不动——后者更难查。
 * 所以取舍是：白名单保持完整，缺 clip 的如实回 `missing_clip`。
 */
export const EMOTE_WHITELIST = [
  'idle', 'walk', 'jump', 'nod', 'sit', 'hug', 'bow', 'heart', 'agree', 'angry', 'fold',
  // 2026-12-01 端到端实测补进来的三条：资产里**确实有** clip，只是之前的白名单漏了。
  // 漏掉的后果很具体：Agent 想"害怕/哭/转身"时只能拿到 unknown_act，
  // 而世界明明能播——这是白名单比资产窄，不是资产不够。
  'afraid', 'cry', 'turn',
] as const;

/**
 * 语义动作名 → 资产 clip 名。
 *
 * 只有**语义等价**才做映射（不是"找个差不多的凑一下"）：
 * - `nod` → `agree`：agree 就是点头那一条；
 * - `heart` → `heart_pose`：同一条动作的完整命名；
 * - `fold` → `fold_arms`：同上；
 * - `angry` → `angry_01`：资产里有 01/02/03 三条愤怒动作，固定取第一条
 *   （确定性优先：同一句 `emote angry` 必须每次播同一条，否则截图与验收不可复现）。
 *
 * **`wave` 与 `dance` 故意不在这里**：资产里确实没有。（见上一条注释的取舍。）
 */
export const EMOTE_CLIPS: Readonly<Record<string, string>> = {
  idle: 'idle',
  walk: 'walk',
  jump: 'jump',
  sit: 'sit',
  nod: 'agree',
  hug: 'hug',
  bow: 'bow',
  heart: 'heart_pose',
  agree: 'agree',
  angry: 'angry_01',
  fold: 'fold_arms',
  // 直映射：资产里就叫这个名（见 registry.ts 的 animations[]）。
  afraid: 'afraid',
  cry: 'cry',
  turn: 'turn',
};

const WHITELIST_SET: ReadonlySet<string> = new Set<string>(EMOTE_WHITELIST);

/** 白名单里**真的有 clip** 的那些（给错误信息用，别让 Agent 去猜哪些能播）。 */
const PLAYABLE_ACTS = EMOTE_WHITELIST.filter((n) => EMOTE_CLIPS[n] !== undefined);

export type EmoteResolution =
  | { ok: true; clip: string }
  | { ok: false; reason: BridgeReason; message: string };

/**
 * 语义动作名 → 可播 clip。
 *
 * 纯函数，两道关卡分开报：
 * - 不在白名单 → `unknown_act`（调用方拼错了名字）；
 * - 在白名单但资产没这个 clip → `missing_clip`（世界的能力缺口）。
 * 混成一个码会让 AIO 侧无法判断"该换个名字"还是"这个世界不支持这个动作"。
 */
export function resolveEmote(name: unknown): EmoteResolution {
  if (typeof name !== 'string') {
    return { ok: false, reason: BRIDGE_REASON.UNKNOWN_ACT, message: 'emote.name 必须是字符串' };
  }
  const key = name.trim();
  if (!WHITELIST_SET.has(key)) {
    return {
      ok: false,
      reason: BRIDGE_REASON.UNKNOWN_ACT,
      message: `不在动作白名单：${clipText(key, 24)}；可播：${PLAYABLE_ACTS.join(',')}`,
    };
  }
  const clip = EMOTE_CLIPS[key];
  if (!clip) {
    // 白名单里有、但资产里没有（例如 `wave`/`dance`：这两个动作这个角色确实没有）。
    // 报 `missing_clip` 而不是 `unknown_act`：动作名是合法的，缺的是资产。
    // 这是**能力按角色不同**的正常结果，不是错误配置。
    return {
      ok: false,
      reason: BRIDGE_REASON.MISSING_CLIP,
      message: `这个角色的资产没有 "${key}" 对应的 clip（可播：${PLAYABLE_ACTS.join(',')}）`,
    };
  }
  return { ok: true, clip };
}

// ───────────────────────────── 命令 → 计划 ─────────────────────────────

/**
 * 一条命令的"计划"：要么落到内核意图、要么落到桥自己处理的查询/生命周期。
 *
 * 为什么先出计划再执行，而不是在 handler 里直接 switch：
 * 单测要能对**每一个** op 断言"它该变成什么"，而执行那一步需要真世界。
 * 计划是纯的，执行是不纯的，两者用这个类型隔开。
 */
export type CmdPlan =
  | { kind: 'enter' }
  | { kind: 'look'; explore?: true }
  | { kind: 'state' }
  | { kind: 'snapshot'; view: 'map' | 'agent_eye' }
  | { kind: 'leave' }
  | { kind: 'intent'; intent: Intent }
  | { kind: 'emote'; clip: string }
  /**
   * 批量动作（P2，2026-12-02）：一次提交一串 emote，队列串行播完。
   * 与单条 `emote` 的区别只是"条数"——不引入新的意图类型或状态机。
   */
  | { kind: 'acts'; clips: string[] }
  /**
   * 寻路移动（2026-12-02）：`goto` 的目标解析成坐标后，由 `opGoto` 跑 A* 拆成 waypoint。
   * 与 `intent` 的区别：`intent` 是"一条 move"，`goto` 是"一串 move（绕开楼）"。
   */
  | { kind: 'goto'; target: { x: number; z: number }; landmarkId?: string }
  | { kind: 'stop'; moveId: string }
  | { kind: 'bad'; reason: BridgeReason; message: string };

/**
 * `op` + `args` → 计划。
 *
 * 2026-12-02 起 `goto` 走 `{kind:'goto'}`（A* 寻路，y 由 `opGoto` 从 actor 当前高度取），
 * 所以这里不再需要 `groundY` 参数。
 */
export function mapCmd(op: unknown, args: unknown): CmdPlan {
  if (typeof op !== 'string') return bad('bad_request', 'op 必须是字符串');
  if (!isRecord(args)) return bad('bad_request', `op ${clipText(op, 24)} 缺少 args 对象`);

  switch (op) {
    case 'enter':
      // 名字/坐标的合法性在 enter 里校验（缺 name 按 'Agent' 兜底，与网关一致）。
      return { kind: 'enter' };
    case 'look':
      return args['explore'] === true ? { kind: 'look', explore: true } : { kind: 'look' };
    case 'state':
      return { kind: 'state' };
    case 'snapshot': {
      const view = args['view'];
      if (view === undefined || view === 'map') return { kind: 'snapshot', view: 'map' };
      if (view === 'agent_eye') return { kind: 'snapshot', view: 'agent_eye' };
      return bad('bad_request', 'snapshot.view 只支持 map 或 agent_eye');
    }
    case 'leave':
      return { kind: 'leave' };
    case 'stop': {
      const moveId = args['move_id'];
      return typeof moveId === 'string' && /^[A-Za-z0-9:_-]{1,64}$/.test(moveId)
        ? { kind: 'stop', moveId } : bad('bad_request', 'stop 需要有效的 move_id');
    }
    case 'goto': {
      // 2026-12-02：`goto` 现在两种目标——
      //   · `landmarkId`（推荐）：Agent 只说"去平安金融中心"，世界解析坐标 + A* 绕路。
      //   · `x`/`z`（兼容旧调用）：直接坐标，也走 A*（不再直线撞墙）。
      // 两者都给时 `landmarkId` 优先（语义目标比裸坐标更可信）。
      const landmarkId = typeof args['landmarkId'] === 'string' ? args['landmarkId'].trim() : '';
      if (landmarkId) {
        if (landmarkId.startsWith('explore:') && ('x' in args || 'z' in args)) {
          return bad('bad_request', '漫游候选不能和坐标一起提交');
        }
        return { kind: 'goto', target: { x: NaN, z: NaN }, landmarkId };
      }
      const x = finiteOrNull(args['x']);
      const z = finiteOrNull(args['z']);
      if (x === null || z === null) {
        return bad('bad_request', 'goto 需要 landmarkId，或有限的数值 x / z');
      }
      return { kind: 'goto', target: { x, z } };
    }
    case 'say': {
      const text = typeof args['text'] === 'string' ? args['text'].trim() : '';
      if (!text) return bad('bad_request', 'say 需要非空 text');
      // 不偷偷截断：截断会让 Agent 以为它说的是一整句，而世界只说了半句。
      if (text.length > SAY_MAX_CHARS) {
        return bad('bad_request', `text 超过 ${SAY_MAX_CHARS} 字（网关也会截断，请自己压短）`);
      }
      return { kind: 'intent', intent: { t: 'say', text } };
    }
    case 'voice': {
      // 语音（2026-12-02）：`url` 必填且只收 https；`text` 可选（出"一行小字"）。
      const url = typeof args['url'] === 'string' ? args['url'].trim() : '';
      if (!url) return bad('bad_request', 'voice 需要 url（https 直链）');
      if (!/^https:\/\//i.test(url)) return bad('bad_request', 'voice.url 必须是 https 直链（禁 http/data/javascript）');
      const text = typeof args['text'] === 'string' ? args['text'].trim() : '';
      if (text.length > SAY_MAX_CHARS) {
        return bad('bad_request', `voice.text 超过 ${SAY_MAX_CHARS} 字`);
      }
      const ms = finiteOrNull(args['ms']);
      const intent: Intent = { t: 'voice', url };
      if (text) intent.text = text;
      if (ms !== null && ms > 0) intent.ms = ms;
      return { kind: 'intent', intent };
    }
    case 'emote': {
      const r = resolveEmote(args['name']);
      if (!r.ok) return { kind: 'bad', reason: r.reason, message: r.message };
      return { kind: 'emote', clip: r.clip };
    }
    case 'act': {
      // P2 批量动作（2026-12-02）：`acts` 是一串语义动作名，逐个解析成 clip。
      // 任何一个不合法 → 整批拒绝（不部分执行）：部分执行会让 Agent 以为
      // "我说了 3 个动作"，实际只播了前 2 个，且它无从知道断在哪。
      const raw = args['acts'];
      if (!Array.isArray(raw) || raw.length === 0) {
        return bad('bad_request', 'act 需要非空 acts 数组（如 ["wave","bow"]）');
      }
      if (raw.length > MAX_ACTS_PER_CALL) {
        return bad('bad_request', `acts 最多 ${MAX_ACTS_PER_CALL} 个（一次提交太多会塞满队列）`);
      }
      const clips: string[] = [];
      for (const name of raw) {
        const r = resolveEmote(name);
        if (!r.ok) return { kind: 'bad', reason: r.reason, message: r.message };
        clips.push(r.clip);
      }
      return { kind: 'acts', clips };
    }
    default:
      return bad('bad_request', `未知 op "${clipText(op, 24)}"`);
  }
}

/** 内核失败原因 → 网关原因码。未知的一律 `bad_request`（宁可说"请求不对"，也不吞掉）。 */
const FAILURE_TO_REASON: Readonly<Record<string, BridgeReason>> = {
  [FAIL_REASON.QUEUE_FULL]: BRIDGE_REASON.BUSY,
  [FAIL_REASON.QUEUE_CLOSED]: BRIDGE_REASON.NOT_IN_WORLD,
  [FAIL_REASON.NO_SUCH_AGENT]: BRIDGE_REASON.NOT_IN_WORLD,
  [FAIL_REASON.INVALID_INTENT]: BRIDGE_REASON.BAD_REQUEST,
  // unreachable 的定义是"目标点落在地面以下/场景外"——那是地面问题，不是路径问题
  [FAIL_REASON.UNREACHABLE]: BRIDGE_REASON.NOT_GROUNDED,
  [FAIL_REASON.BLOCKED]: BRIDGE_REASON.NO_PATH,
  [FAIL_REASON.TIMEOUT]: BRIDGE_REASON.TIMEOUT,
  [FAIL_REASON.NO_SUCH_SEAT]: BRIDGE_REASON.BAD_REQUEST,
  [FAIL_REASON.NO_SEATS]: BRIDGE_REASON.BAD_REQUEST,
};

export function mapFailureReason(reason: string): BridgeReason {
  return FAILURE_TO_REASON[reason] ?? BRIDGE_REASON.BAD_REQUEST;
}

// ───────────────────────────── 世界侧依赖（结构类型） ─────────────────────────────

type MoveIntent = Extract<Intent, { t: 'move' }>;

/** Agent 内核。`AgentSystem` 天然满足；单测塞一个假实现即可。 */
export interface AgentKernel {
  join(opts: AgentJoinOptions): AgentJoined;
  submit(id: EntityId, intent: Intent): IntentResult;
  cancelMove?(id: EntityId, intent: MoveIntent): boolean;
  /**
   * 批量提交（2026-12-02，P2 用）。`AgentSystem` 天然有；不传就退化成逐条 `submit`。
   * 为什么可选：单测的假内核可以只实现 `submit`，批量路径会自己降级。
   */
  submitMany?(id: EntityId, intents: readonly Intent[]): IntentResult[];
  leave(id: EntityId): boolean;
  perceive(id: EntityId, opts?: PerceiveOptions): Perception | null;
  listAgentIds(): EntityId[];
  get(id: EntityId): AgentRuntimeView | undefined;
  queueStats(id: EntityId): AgentQueueStats | null;
  onFailure?(fn: (e: AgentFailure) => void): () => void;
  /** 订阅"意图成功完成"（2026-12-02）。不传 → 不推 `intent_done{ok:true}`。 */
  onComplete?(fn: (e: AgentComplete) => void): () => void;
}

export interface AgentJoinOptions {
  id?: EntityId;
  name: string;
  tint?: string;
  spawnIndex?: number;
  spawnPos?: readonly [number, number, number];
}

export interface AgentJoined {
  readonly id: EntityId;
}

export interface AgentRuntimeView {
  readonly id: EntityId;
  readonly executor: { readonly busy: boolean };
}

export interface AgentQueueStats {
  readonly pending: number;
  readonly capacity: number;
}

export interface AgentFailure {
  readonly id: EntityId;
  readonly reason: string;
  readonly intent?: string;
}

/** 意图成功完成（2026-12-02）。`AgentSystem.onComplete` 的回调载荷。 */
export interface AgentComplete {
  readonly id: EntityId;
  readonly intent: string;
}

/** 桥只需要 World 的四个读操作（`World` 结构上满足；单测传一个假对象即可）。 */
export interface ActorSource {
  getActor(id: EntityId): BridgeActor | undefined;
  listActors(): readonly BridgeActor[];
  readonly now: number;
  readonly tickCount: number;
}

export interface BridgeActor {
  readonly id: EntityId;
  readonly name: string;
  readonly kind: 'human' | 'agent';
  readonly anim: AnimName;
  readonly transform: {
    readonly p: readonly [number, number, number];
    readonly r?: readonly [number, number, number, number];
  };
}

/**
 * 快照需要的城市数据。只取三个字段，**不 import `city/data.ts`**：
 * 这个模块要能在 node 里裸跑单测，而 `CityData` 的完整校验/生成链没必要拖进来。
 * `city.data`（`CityData`）结构上满足这里。
 */
export interface SnapshotCity {
  readonly name?: string;
  /** [minX, minZ, maxX, maxZ]，场景局部米制。 */
  readonly bounds: readonly [number, number, number, number];
  readonly buildings?: readonly SnapshotBuilding[];
  /**
   * 具名地标（2026-12-02 起带 `x/z`，供 `goto(landmarkId)` 解析目标点）。
   * 旧数据没有 `x/z` 也能编译（可选），但没有坐标的地标无法作为 goto 目标。
   */
  readonly navLandmarks?: readonly {
    readonly id: string;
    readonly name?: string;
    readonly x?: number;
    readonly z?: number;
  }[];
  /**
   * 可走车道（2026-12-02）。两种形状都接受：
   *   · `CityRoad[]`（`{points: Point2[]}`，城市数据的原样）；
   *   · 裸折线数组（单测/简化调用）。
   * 寻路用它给"在路上"的格子降代价，让路径倾向走街道而不是贴楼乱穿。
   */
  readonly roads?: readonly (
    | { readonly points: readonly (readonly [number, number])[] }
    | readonly (readonly [number, number])[]
  )[];
}

export interface SnapshotBuilding {
  /**
   * 轮廓环：`rings[0]` 是外环，其余是洞（与 `CityBuilding.rings` 同义）。
   * 注意这里是**二维**的（环的数组），写成一层 `[number,number][]` 会被 TS 当成
   * 点元组，于是 `ring[i]` 变成 `number` 而不是点——那是个很难看出来的类型错。
   */
  readonly rings: readonly (readonly (readonly [number, number])[])[];
  readonly name?: string;
  readonly height?: number;
}

/** 化身播放器。`AgentAvatars` 的 `playOneShot` 就是第一个方法。 */
export interface AvatarPlayback {
  /**
   * 这条 clip 在这个 id 的化身上存不存在。
   * 可选：只给 `playOneShot` 也能工作（播失败即 `missing_clip`），
   * 但给了就能把"没有这个化身"和"没有这条 clip"分开报。
   */
  hasClip?(id: EntityId, clip: string): boolean;
  /** 播一次性动作；返回 false = 没播（化身不在 / 没这条 clip）。 */
  playOneShot(id: EntityId, clip: string): boolean;
}

export type BridgeOutbound =
  | {
      t: 'hello';
      proto: number;
      world: string;
      actors: { id: string; name: string }[];
    }
  | { t: 'ack'; id: string; ok: true; data: Record<string, unknown> }
  | { t: 'ack'; id: string; ok: false; reason: BridgeReason; message: string; extra?: { remaining_ms: number } }
  | { t: 'pong'; t0: number }
  /**
   * 下行事件（2026-12-02）：世界主动告诉网关"发生了什么事"，网关再转给相关 Agent。
   *
   * 为什么需要它：在此之前 Agent 只能**主动轮询** `look` 才知道"有人跟我说话"。
   * 轮询在 10 个 Agent 时勉强能用，100 个就开始抖，1000 个直接崩——
   * push 是让这套东西能扩展的前提，不是优化。
   *
   * 世界事件：
   *   · `heard`  —— 有人说话/发语音（含真人），带说话人、文本、距离。
   *   · `intent_done` —— 某条意图结束（成功/失败），Agent 不用再轮询 `look` 判到达。
   *   · `route_replanned` —— 城市路线已改道，移动 ID 继续有效，最终仍用 intent_done 确认。
   *
   * **纪律**：只放结构化字段；`heard.text` 是说话内容，但它是"世界内公开信息"
   * （附近的人都听得到），不是私聊——与 AIO 日志纪律不冲突（日志仍只记 agentId/op）。
   */
  | {
      t: 'evt';
      kind: 'heard';
      /** 说话人 actor id 与名字。 */
      from: string;
      fromName: string;
      /** 说话内容（`say` 的文本；`voice` 的转写文本，可能为空）。 */
      text: string;
      /** 说话方式。 */
      via: 'say' | 'voice';
      /**
       * 在场每个 agent 到说话人的水平距离（米），**不含说话人自己**。
       * 网关按这张表筛"附近"——距离由桥接算（唯一有位置的地方），网关零状态。
       */
      nearby: { id: string; dist: number }[];
    }
  | {
      t: 'evt';
      kind: 'intent_done';
      /** 哪个 actor 的意图结束了。 */
      actor: string;
      /** 意图类型（move/say/voice/emote/sit/look/leave/wait）。 */
      intent: string;
      /**
       * 成功还是失败。
       *
       * 2026-12-02 起 `ok:true` 也能发了：`AgentSystem.onComplete` 是新增的成功回调
       * （`IntentExecutor.complete()` 的唯一出口），桥接订阅它推 `ok:true`。
       * 失败仍走 `onFailure` → `ok:false` + `reason`。
       *
       * 有了它，Agent **不用再轮询 `look` 判到达**——`goto` 之后等一条
       * `{kind:'intent_done', intent:'move', ok:true}` 即可。
       */
      ok: boolean;
      /** 失败原因（ok=false 时）。 */
      reason?: string;
      move_id?: string;
    }
  | { t: 'evt'; kind: 'route_replanned'; actor: string; move_id: string; waypoints: number };

/** 桥对外发的事件。**只放结构化字段**：不记 `say` 正文，也不记 token。 */
export type BridgeEvent =
  | { type: 'open'; url: string }
  | { type: 'close'; code: number; willRetry: boolean }
  | { type: 'error'; message: string }
  | { type: 'reconnect'; attempt: number; delayMs: number }
  | { type: 'bad_frame'; bytes: number; hint: string }
  | { type: 'send_failed'; message: string }
  | { type: 'op'; op: string; ok: boolean; reason?: BridgeReason };

export interface AgentBridgeOptions {
  /** Agent 内核（`AgentSystem`）。 */
  system: AgentKernel;
  npcs?: NpcSystem;
  /** 世界只读视图（`World`）。 */
  actors: ActorSource;
  /**
   * 世界事件源（`World.events`，2026-12-02）。
   *
   * 只用到 `on(name, handler)`：订阅 `actor:say` / `actor:voice` 把"有人说话"推给网关。
   * 不传 → 不推 `heard` 事件（老调用方/单测不受影响），其余能力照常。
   * 用最小接口而不是直接吃 `World`：单测可以传一个假的，从类型上就没法调 `say()`。
   */
  events?: {
    on(name: 'actor:say', handler: (p: { id: EntityId; text: string }) => void): () => void;
    on(name: 'actor:voice', handler: (p: { id: EntityId; text?: string }) => void): () => void;
  };
  /** `hello.world`：场景名（`city.sceneKey`，没有城市时给 `'demo'`）。 */
  worldName: string;
  /** 快照用的城市数据。不给 → 快照退化成「bounds + 网格 + actor」（见 buildSnapshotSvg）。 */
  city?: SnapshotCity;
  walkObstacles?: () => readonly WalkObstacle[];
  /** 化身播放器。不给 → emote 一律 `missing_clip`（世界里确实没有可播的东西）。 */
  avatars?: AvatarPlayback;
  /**
   * 第一视角的真实渲染入口。宿主负责用被观察 actor 的当前位置和朝向渲染，
   * 并编码成 PNG；桥只校验形状，不会在渲染器缺失时伪造地图。
   */
  agentEye?: (entityId: EntityId) => Promise<AgentEyeCapture>;
  /**
   * 新 Agent 真的进了世界（内核 `join` 成功之后）。
   *
   * 为什么桥要专门给这个回调：`AgentAvatars` 的 `agents[]` 是**启动时定格**的，
   * 而远程 Agent 是世界跑起来**之后**才进场的——不补一个化身，就会出现
   * "Agent 说它在走，画面上什么都没有"。桥不 import 渲染层，所以把这件事
   * 交回给宿主（`onJoined: (id, name) => void agentAvatars?.add({ id, name })`）。
   * 允许返回 Promise：`AgentAvatars.add` 是异步的，桥会兜住 rejection，不让它变成
   * unhandled rejection 冒到控制台（那种红字会被误读成世界崩了）。
   */
  onJoined?: (entityId: EntityId, name: string) => void | Promise<void>;
  /** Agent 离场（内核 `leave` 之后）。渲染层目前没有 remove，宿主至少能在这里记账。 */
  onLeft?: (entityId: EntityId) => void;
  /** 可去地点清单（`enter`/`look` 的 `places`）。不给就从 city 的具名地点推。 */
  places?: () => readonly string[];
  /** 时间/天气。世界上没有天气系统，默认如实报 `unknown`，别让 Agent 看到编的天气。 */
  env?: () => { time?: string; weather?: string };
  /**
   * 出口。注入后 `connect()` **不建 WebSocket**（帧全走这里）——给单测与自定义传输用。
   * 生产环境不要传，交给浏览器内置 WebSocket。
   */
  send?: (msg: BridgeOutbound) => void;
  /** 事件回调。**回调抛错也不会进渲染循环**（这里全部包了 try/catch）。 */
  onEvent?: (e: BridgeEvent) => void;
  /** 重连参数（默认 1s→10s）。 */
  reconnect?: { baseMs?: number; maxMs?: number };
  /** move 记账的兜底超时。默认 `DEFAULT_MOVE_TIMEOUT_MS`。 */
  moveTimeoutMs?: number;
  /** 时钟（毫秒）。默认 `Date.now`，单测可注入。 */
  now?: () => number;
}

// ───────────────────────────── 框架无关的小工具 ─────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function finiteOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function bad(reason: BridgeReason, message: string): CmdPlan {
  return { kind: 'bad', reason, message };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 截断到 max 个字符（按码点，避免把 CJK 或 emoji 劈成半个）。 */
function clipText(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
}

/** `agentId` 只接受字符串：数字会被隐式转成 `"1"`，和真正的 `"1"` 变成两个 key。 */
export function readAgentId(args: Record<string, unknown>): string | null {
  const raw = args['agentId'];
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  if (!id || id.length > AGENT_ID_MAX_CHARS) return null;
  return id;
}

/**
 * 从**坏帧原文**里捞命令 id。
 *
 * 为什么值得做：网关发来的命令帧带 `"id"`，而 JSON 被截断（代理改写、编码错误）时
 * 整帧解析会失败。此时只要 id 还在原文里，我们就能回一条 `bad_request`，
 * 让网关立刻给出明确失败——否则它只能干等 8s 超时，日志上看起来像"世界无响应"。
 * 捞不到（帧压根不是 JSON）就只能发事件：没有 id 的 ack 网关不认。
 */
export function extractCommandId(text: string): string | null {
  const m = /"id"\s*:\s*"([^"\\]{1,64})"/.exec(text);
  return m?.[1] ?? null;
}

/** 目标点是否在场景范围内。bounds 缺失/坏掉时一律放行（宁可让执行器去撞墙，也不要凭空拒绝）。 */
export function insideBounds(
  bounds: readonly [number, number, number, number] | undefined,
  x: number,
  z: number,
): boolean {
  if (!bounds) return true;
  const [minX, minZ, maxX, maxZ] = bounds;
  if (![minX, minZ, maxX, maxZ].every(Number.isFinite)) return true;
  if (!(minX < maxX && minZ < maxZ)) return true;
  return x >= minX && x <= maxX && z >= minZ && z <= maxZ;
}

/**
 * 网关地址规整。
 *
 * AIO 侧的配置是 `http://host:3100`（它自己发 REST 用的），浏览器侧没必要让用户
 * 再写一遍 `ws://`——这里按协议换 scheme，并补上 `/bridge`。
 * token **只从参数来**：拼在 URL 上容易被历史记录/日志留在身后。
 */
export function bridgeUrl(base: string, token = ''): string {
  let url = (base ?? '').trim();
  if (!url) return '';
  if (url.startsWith('https://')) url = `wss://${url.slice('https://'.length)}`;
  else if (url.startsWith('http://')) url = `ws://${url.slice('http://'.length)}`;

  // 先剥 query，避免 `/bridge?x=1` 被当成路径的一部分而重复拼 `/bridge`
  let query = '';
  const q = url.indexOf('?');
  if (q >= 0) {
    query = url.slice(q + 1);
    url = url.slice(0, q);
  }
  url = url.replace(/\/+$/, '');
  if (!url.endsWith(BRIDGE_PATH)) url += BRIDGE_PATH;

  const params: string[] = [];
  if (query) params.push(query);
  if (token) params.push(`token=${encodeURIComponent(token)}`);
  return params.length > 0 ? `${url}?${params.join('&')}` : url;
}

// ───────────────────────────── 俯视快照 SVG ─────────────────────────────

export interface SnapshotActor {
  readonly id: string;
  readonly name: string;
  readonly kind: 'human' | 'agent';
  readonly x: number;
  readonly z: number;
}

/**
 * `world_state` 的输入：**全部来自已有模块**，这里只做投影与截断。
 *
 * 为什么单独一个纯函数而不是在 `opState` 里直接拼：
 * 1. 单测能对"附近楼怎么挑、zone 怎么算、字段上限"逐条断言，不需要真世界；
 * 2. 交接 §3 P1 的原话是"实现直接复用 `perceive.ts` 的输出，别在网关里重算"——
 *    把"重算"这件事限制在**一个可测的纯函数**里，比散在 handler 里好审。
 */
export interface WorldStateInput {
  readonly perception: Perception;
  readonly city?: SnapshotCity;
  readonly sceneKey?: string;
  readonly env: { time: string; weather: string };
  /** 这个角色能播的动作（`availableActs`）。不传 → 空数组（别编）。 */
  readonly availableActs?: readonly string[];
  /** 当前正在执行的一次性动作剩余毫秒（`busy` 时给 Agent 一个"还要等多久"）。 */
  readonly busyRemainingMs?: number;
}

/** `world_state` 的返回。字段名与交接 §3 P1 的清单逐字对齐。 */
export interface WorldState {
  readonly position: [number, number, number];
  readonly zone: string;
  readonly time: string;
  readonly weather: string;
  readonly facing: number;
  readonly nearbyBuildings: { id: string; name: string; dist: number }[];
  readonly nearbyNpcs: { id: string; name: string; dist: number; kind: string }[];
  readonly interactables: { id: string; name: string; dist: number }[];
  readonly availableActs: string[];
  readonly anim: string;
  readonly busy: boolean;
  readonly busyRemainingMs?: number;
  readonly tick: number;
}

/** 附近清单的上限（交接 §3 P1：楼 ≤5、人 ≤5）。`interactables` 见 `buildWorldState` 的说明。 */
const STATE_MAX_BUILDINGS = 5;
const STATE_MAX_NPCS = 5;

/**
 * 点到多边形（外环）的水平距离；点在环内返回 0。
 *
 * 为什么需要它：`city.data.buildings[].rings[0]` 是楼的外轮廓，
 * 只用楼心算距离会把"贴着楼站"报成"离楼 30m"（超高层楼的轮廓很大）。
 * 算法是标准的"点到线段最短距离"，环内判定用射线法。
 */
function pointInRing(ring: readonly (readonly [number, number])[], x: number, z: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i]![0], zi = ring[i]![1];
    const xj = ring[j]![0], zj = ring[j]![1];
    if (((zi > z) !== (zj > z)) && (x < ((xj - xi) * (z - zi)) / (zj - zi) + xi)) inside = !inside;
  }
  return inside;
}

function distToSegment(
  x: number, z: number,
  ax: number, az: number,
  bx: number, bz: number,
): number {
  const dx = bx - ax, dz = bz - az;
  const len2 = dx * dx + dz * dz;
  if (len2 === 0) return Math.hypot(x - ax, z - az);
  let t = ((x - ax) * dx + (z - az) * dz) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(x - (ax + t * dx), z - (az + t * dz));
}

/** 到楼外轮廓的水平距离（环内 = 0）。没有环时退化成到楼心的距离。 */
function distToBuilding(
  b: SnapshotBuilding,
  x: number, z: number,
): number {
  const ring = b.rings[0];
  if (!ring || ring.length < 3) {
    // 没有轮廓：用所有点里最近的（比"楼心"更稳，因为楼心可能不在几何里）。
    let best = Infinity;
    for (const pt of ring ?? []) {
      const d = Math.hypot(x - pt[0], z - pt[1]);
      if (d < best) best = d;
    }
    return best === Infinity ? Infinity : best;
  }
  if (pointInRing(ring, x, z)) return 0;
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const d = distToSegment(x, z, ring[j]![0], ring[j]![1], ring[i]![0], ring[i]![1]);
    if (d < best) best = d;
  }
  return best;
}

/**
 * 从感知 + 城市数据投影出 `world_state`。
 *
 * **纯函数**：同样的输入 → 逐字段相同（单测靠这条做确定性断言）。
 *
 * 三个刻意的取舍：
 * 1. **`zone` 用场景名**（`sceneKey`），不是编一个"福田区/南山区"。
 *    世界的数据里没有"区域"这个概念（只有 sceneKey 和楼），编一个会让 Agent
 *    以为有它其实没有的信息。没有 sceneKey → `'unknown'`。
 * 2. **`interactables` 从 `nearby` 里筛 `kind === 'prop'`**：世界里"可交互"就是道具
 *    （座位/箱子/贩卖机）。Agent 和人类不算"可交互"（那是 `nearbyNpcs`）。
 * 3. **`nearbyBuildings` 按到轮廓的距离排序**，不是按楼心——理由见 `distToBuilding`。
 */
export function buildWorldState(input: WorldStateInput): WorldState {
  const { perception, city, env } = input;
  const [px, , pz] = perception.self.p;

  const buildings = (city?.buildings ?? [])
    .map((b) => ({ id: (b as { id?: string }).id ?? '', name: b.name ?? '', dist: distToBuilding(b, px, pz) }))
    .filter((b) => Number.isFinite(b.dist))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, STATE_MAX_BUILDINGS)
    .map((b) => ({ id: b.id, name: b.name, dist: Math.round(b.dist * 10) / 10 }));

  const npcs = perception.nearby
    .filter((n) => n.kind === 'agent' || n.kind === 'human')
    .slice(0, STATE_MAX_NPCS)
    .map((n) => ({ id: n.id, name: n.name, dist: Math.round(n.distXZ * 10) / 10, kind: n.kind }));

  // `interactables` 目前**恒为空**，这是刻意的，不是漏写：
  // `ActorKind` 只有 `'human' | 'agent'`（见 core/types.ts），道具不是 actor，
  // `perceive()` 根本不会返回它们。要真给 Agent 可交互点，得从 `interact/points.ts`
  // 那套座位/箱子/贩卖机数据里取——那是 P2 的活，这一轮不编。
  // 给一个空数组而不是删掉字段：契约里保留这个位置，Agent 侧不用改。
  const interactables: { id: string; name: string; dist: number }[] = [];

  return {
    position: [px, perception.self.p[1], pz],
    zone: input.sceneKey && input.sceneKey.length > 0 ? input.sceneKey : 'unknown',
    time: env.time,
    weather: env.weather,
    facing: Math.round(perception.self.yaw * 1000) / 1000,
    nearbyBuildings: buildings,
    nearbyNpcs: npcs,
    interactables,
    availableActs: [...(input.availableActs ?? [])],
    anim: perception.self.anim,
    busy: input.busyRemainingMs !== undefined,
    ...(input.busyRemainingMs === undefined ? {} : { busyRemainingMs: Math.round(input.busyRemainingMs) }),
    tick: perception.tick,
  };
}

export interface SnapshotInput {
  /** 没有城市数据也能出图（退化成 bounds + 网格 + actor）。 */
  readonly city?: SnapshotCity;
  readonly actors: readonly SnapshotActor[];
  /** 单调递增的快照序号（桥自己维护，见 `AgentBridge` 的 snapTick）。 */
  readonly tick: number;
  readonly title?: string;
  readonly width?: number;
  readonly height?: number;
}

export interface SnapshotSvg {
  readonly svg: string;
  readonly width: number;
  readonly height: number;
}

export type AgentEyeFacing = '南' | '东南' | '东' | '东北' | '北' | '西北' | '西' | '西南';

export interface AgentEyeCapture {
  readonly facing: AgentEyeFacing;
  readonly image: string;
  readonly mime: 'image/png';
  readonly width: number;
  readonly height: number;
}

/** 楼体层上限。数字是"字节预算"反推的，不是拍脑袋（见 `SNAPSHOT_MAX_BYTES` 注释）。 */
const MAX_BUILDINGS = 140;
const MAX_POINTS_PER_BUILDING = 24;
const POINT_BUDGET = 1800;
const MAX_ACTORS = 200;
const MAX_ACTOR_LABELS = 64;

/**
 * 从**活的**世界状态生成俯视 SVG。
 *
 * 为什么是 SVG 而不是 PNG：网关与 AIO 侧都只需要"一张能看的图"，而
 * SVG 是文本——可以逐字节断言（确定性）、不需要 canvas/toDataURL、
 * 也不需要把 3D 场景重渲染一遍（那会污染主渲染循环、还可能因为没有离屏 GL 而失败）。
 * AIO 侧已有 `snapshot-svg.mjs` 负责 SVG→PNG，所以这里只出矢量。
 *
 * 为什么是**真实楼体轮廓**而不是矩形块：`city.data.buildings[].rings` 就在手上
 * （`main.ts` 建城市用的同一份），俯视图里楼的形状是 Agent 判方位的唯一线索；
 * 用包围盒会把它变成一堆不可辨认的方块。
 *
 * **预算纪律**：≤40KB（`SNAPSHOT_MAX_BYTES`）。SO 上"半个城市的楼体"能轻松
 * 超过 200KB，所以这里三层节流——楼体数 ≤140、每栋 ≤24 点、总点数 ≤1800，
 * 且坐标一律 `Math.round` 成整数像素（一个点 9 字符，不是 15 字符）。
 * 万一还是超了，就**丢掉楼体层重建一次**（网格 + actor 一定有界）：
 * 宁可给一张没楼的图，也不要给网关一个 1MB 的帧（网关单帧上限就是 1MB）。
 *
 * 退化说明：`city` 缺失或 `rings` 全为空时，图上只剩 **bounds 外框 + 网格 + actor**——
 * 肉眼一眼能看出"这是没有楼体数据的兜底图"（图例里也会写"无楼体轮廓"），
 * 而不是一张空白图被误当成"世界是空的"。
 */
export function buildSnapshotSvg(input: SnapshotInput): SnapshotSvg {
  const withBuildings = composeSnapshot(input, true);
  if (utf8Bytes(withBuildings.svg) <= SNAPSHOT_MAX_BYTES) return withBuildings;
  return composeSnapshot(input, false);
}

function composeSnapshot(input: SnapshotInput, drawBuildings: boolean): SnapshotSvg {
  const W = Math.max(240, Math.round(input.width ?? 640));
  const H = Math.max(180, Math.round(input.height ?? 460));
  const pad = 18;
  const headerH = 34;
  const legendH = 46;

  const planeX0 = pad;
  const planeX1 = W - pad;
  const planeY0 = headerH;
  const planeY1 = H - legendH;

  const [minX, minZ, maxX, maxZ] = resolveBounds(input);
  const spanX = Math.max(maxX - minX, 1e-6);
  const spanZ = Math.max(maxZ - minZ, 1e-6);
  // 保留长宽比：用同一个 scale，短的那一轴居中留白。两个方向各拉一次会把城市压扁。
  const scale = Math.min((planeX1 - planeX0) / spanX, (planeY1 - planeY0) / spanZ);
  const ox = planeX0 + ((planeX1 - planeX0) - spanX * scale) / 2;
  const oy = planeY0 + ((planeY1 - planeY0) - spanZ * scale) / 2;

  const px = (x: number): number => Math.round(ox + (x - minX) * scale);
  const py = (z: number): number => Math.round(oy + (z - minZ) * scale);

  const step = niceStep(Math.max(spanX, spanZ) / 12);
  const grid = gridPath(minX, minZ, maxX, maxZ, px, py, step, {
    x0: planeX0, y0: planeY0, x1: planeX1, y1: planeY1,
  });

  const buildings = drawBuildings && input.city?.buildings
    ? buildingLayer(input.city.buildings, px, py)
    : { path: '', drawn: 0 };

  const actors = actorLayer(input.actors, px, py);

  const title = input.title ?? input.city?.name ?? 'Shenzhen world';
  const bar = scaleBar(scale);
  const legendY = H - legendH + 20;

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img">`,
    `<rect width="${W}" height="${H}" fill="#0f141b"/>`,
    `<rect x="${planeX0}" y="${planeY0}" width="${planeX1 - planeX0}" height="${planeY1 - planeY0}" fill="#121a24" stroke="#243244" stroke-width="1"/>`,
    `<g stroke="#1b2531" stroke-width="1" fill="none"><path d="${grid}"/></g>`,
    `<path d="M${planeX0} ${py(minZ)}H${planeX1}" stroke="#26313d" stroke-width="1" fill="none"/>`,
    buildings.path,
    actors.svg,
    `<text x="${pad}" y="21" font-family="sans-serif" font-size="13" fill="#dfe6f0">${escapeXml(clipText(title, 48))}</text>`,
    `<text x="${W - pad}" y="21" text-anchor="end" font-family="sans-serif" font-size="11" fill="#7f93a8">tick ${Math.max(0, Math.round(input.tick))}</text>`,
    // ── 图例 ──
    `<g font-family="sans-serif" font-size="11" fill="#9fb0c3">`,
    `<rect x="${pad}" y="${legendY - 9}" width="12" height="9" fill="#243244" stroke="#3b5069" stroke-width="0.7"/>`,
    `<text x="${pad + 18}" y="${legendY}">${buildings.drawn > 0 ? `楼体轮廓 ${buildings.drawn}` : '无楼体轮廓（网格兜底）'}</text>`,
    `<circle cx="${pad + 150}" cy="${legendY - 4}" r="3.2" fill="#7fa8ff"/>`,
    `<text x="${pad + 160}" y="${legendY}">人类</text>`,
    `<circle cx="${pad + 208}" cy="${legendY - 4}" r="3.2" fill="#ffb37a"/>`,
    `<text x="${pad + 218}" y="${legendY}">Agent</text>`,
    `<rect x="${W - pad - bar.widthPx}" y="${legendY - 8}" width="${bar.widthPx}" height="3" fill="#9fb0c3"/>`,
    `<text x="${W - pad - bar.widthPx}" y="${legendY + 7}">${bar.meters} m</text>`,
    `</g>`,
    `</svg>`,
  ].join('');

  return { svg, width: W, height: H };
}

/**
 * bounds 的兜底顺序：城市数据 → actor 外包盒 → 固定 ±60m。
 * 坏数据（NaN / 反序）不抛：快照是"给 Agent 看一眼"的只读接口，
 * 因为它抛错而让整条命令失败，比给一张粗略的图糟糕得多。
 */
function resolveBounds(input: SnapshotInput): [number, number, number, number] {
  const b = input.city?.bounds;
  if (b && b.length === 4 && [b[0], b[1], b[2], b[3]].every(Number.isFinite) && b[0] < b[2] && b[1] < b[3]) {
    return [b[0], b[1], b[2], b[3]];
  }
  const xs: number[] = [];
  const zs: number[] = [];
  for (const a of input.actors) {
    if (!Number.isFinite(a.x) || !Number.isFinite(a.z)) continue;
    xs.push(a.x);
    zs.push(a.z);
  }
  if (xs.length === 0) return [-60, -60, 60, 60];
  const lo = (v: number[]): number => Math.min(...v);
  const hi = (v: number[]): number => Math.max(...v);
  const cx = (lo(xs) + hi(xs)) / 2;
  const cz = (lo(zs) + hi(zs)) / 2;
  // 至少 ±40m：一个孤零零的 actor 会让 span 变成 0，图就没法投影了。
  const halfX = Math.max((hi(xs) - lo(xs)) / 2 + 20, 40);
  const halfZ = Math.max((hi(zs) - lo(zs)) / 2 + 20, 40);
  return [cx - halfX, cz - halfZ, cx + halfX, cz + halfZ];
}

/** 1/2/5×10^n 的整齐步长，保证网格线约 12 条、不会密成一团。 */
function niceStep(raw: number): number {
  const v = Math.max(raw, 1e-6);
  const pow = 10 ** Math.floor(Math.log10(v));
  const n = v / pow;
  const mult = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return mult * pow;
}

function gridPath(
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  px: (x: number) => number,
  py: (z: number) => number,
  step: number,
  plane: { x0: number; y0: number; x1: number; y1: number },
): string {
  let d = '';
  let guard = 0;
  for (let x = Math.ceil(minX / step) * step; x <= maxX + 1e-9 && guard < 80; x += step, guard += 1) {
    const sx = px(x);
    d += `M${sx} ${plane.y0}V${plane.y1}`;
  }
  guard = 0;
  for (let z = Math.ceil(minZ / step) * step; z <= maxZ + 1e-9 && guard < 80; z += step, guard += 1) {
    const sy = py(z);
    d += `M${plane.x0} ${sy}H${plane.x1}`;
  }
  return d;
}

/**
 * 楼体层。三层节流都在这里（数量 / 每栋点数 / 总点数），坐标取整。
 * 高度**不**参与填色：按高度分档要多一种 fill，而且会让"同一栋楼在这张图和那张图
 * 颜色不同"（高度数据来源不同），确定性比好看更重要。
 */
function buildingLayer(
  buildings: readonly SnapshotBuilding[],
  px: (x: number) => number,
  py: (z: number) => number,
): { path: string; drawn: number } {
  const paths: string[] = [];
  let drawn = 0;
  let usedPoints = 0;

  for (const b of buildings) {
    if (drawn >= MAX_BUILDINGS || usedPoints >= POINT_BUDGET) break;
    const ring = b.rings?.[0];
    if (!ring || ring.length < 3) continue;

    const stride = Math.max(1, Math.ceil(ring.length / MAX_POINTS_PER_BUILDING));
    const pts: string[] = [];
    let lastX = Number.NaN;
    let lastY = Number.NaN;
    for (let i = 0; i < ring.length; i += stride) {
      const p = ring[i];
      if (!p) continue;
      const sx = px(p[0]);
      const sy = py(p[1]);
      // 落在同一像素上的连续点没有信息量：不写进 path。40KB 的预算就是这么省出来的。
      if (sx === lastX && sy === lastY) continue;
      pts.push(`${sx} ${sy}`);
      lastX = sx;
      lastY = sy;
    }
    if (pts.length < 3) continue; // 退化成一条线/一个点：画出来只会是噪音

    paths.push(`<path d="M${pts.join('L')}Z"/>`);
    drawn += 1;
    usedPoints += pts.length;
  }

  if (paths.length === 0) return { path: '', drawn: 0 };
  return {
    path: `<g fill="#243244" fill-opacity="0.95" stroke="#3b5069" stroke-width="0.7">${paths.join('')}</g>`,
    drawn,
  };
}

function actorLayer(
  actors: readonly SnapshotActor[],
  px: (x: number) => number,
  py: (z: number) => number,
): { svg: string; drawn: number } {
  const out: string[] = [];
  let labelsLeft = MAX_ACTOR_LABELS;
  let drawn = 0;

  for (const a of actors) {
    if (drawn >= MAX_ACTORS) break;
    if (!Number.isFinite(a.x) || !Number.isFinite(a.z)) continue; // 脏坐标不该让整张图废掉
    const cx = px(a.x);
    const cy = py(a.z);
    const color = a.kind === 'human' ? '#7fa8ff' : '#ffb37a';
    out.push(`<circle cx="${cx}" cy="${cy}" r="3.2" fill="${color}" stroke="#0b0f14" stroke-width="0.8"/>`);
    if (labelsLeft > 0) {
      out.push(
        `<text x="${cx + 5}" y="${cy + 3}" font-size="10" fill="#cfd8e3">${escapeXml(clipText(a.name, 14))}</text>`,
      );
      labelsLeft -= 1;
    }
    drawn += 1;
  }

  return { svg: `<g>${out.join('')}</g>`, drawn };
}

function scaleBar(scale: number): { meters: number; widthPx: number } {
  const candidates = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
  let meters = candidates[0]!;
  for (const m of candidates) {
    if (m * scale <= 140) meters = m;
  }
  return { meters, widthPx: Math.max(8, Math.round(meters * scale)) };
}

function escapeXml(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

// ───────────────────────────── 桥本体 ─────────────────────────────

/**
 * 一个世界页面只应该有一个 Bridge（网关是单桥接：新连接顶掉旧连接，
 * 开两个只会互相踢下线、并且双写命令）。
 */
export class AgentBridge {
  private readonly opts: AgentBridgeOptions;

  /** agentId（网关侧身份）→ EntityId（世界侧实体）。两者**不是**同一种 id，别混用。 */
  private readonly sessions = new Map<string, EntityId>();

  /** 走了但还没到的目标点。见文件头第 3 条：`moving` 的真相来源之一。 */
  private readonly moves = new Map<EntityId, { target: [number, number, number]; startedAt: number }>();

  /** 每个远程 actor 同时只有一条路线，每条路线只有一段进入内核。 */
  private readonly cityRoutes = new Map<EntityId, {
    legs: readonly MoveIntent[]; next: number; moveId: string; goal: { x: number; z: number }; replans: number;
  }>();
  /** 城市路线已收到内核终态。动画可能还留一帧 walk，但逻辑上允许下一轮观察。 */
  private readonly settledCityMoves = new Set<EntityId>();
  private readonly submittingCityLeg = new Set<EntityId>();
  private readonly explorationViews = new Map<EntityId, {
    origin: { x: number; z: number };
    expiresAt: number;
    targets: Map<string, ExplorationOption['target']>;
  }>();
  private explorationRound = 0;

  private ws: WebSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private opened = false;
  private disposed = false;
  private url: string | null = null;
  private token = '';
  private unsubscribe: (() => void) | null = null;
  /** 成功完成订阅的解绑（2026-12-02）。 */
  private unsubscribeComplete: (() => void) | null = null;
  /** 世界事件订阅（`actor:say` / `actor:voice`）的解绑函数（2026-12-02）。 */
  private unsubscribeSay: (() => void) | null = null;
  private unsubscribeVoice: (() => void) | null = null;
  private snapTick = 0;
  /**
   * 寻路栅格缓存（2026-12-02）。建一次 ~1.3s（futian 场景），之后每次 goto 只跑 A*。
   * 按 `worldName` 键：换场景（理论上不会，桥接是单世界）就重建。
   */
  private pathGrid: { key: string; grid: PathGrid } | null = null;

  constructor(opts: AgentBridgeOptions) {
    this.opts = opts;

    // 内核的失败事件是**唯一**能告诉我们"那条 move 其实失败了"的通道：
    // 没有它，账本要等到 180s 兜底才清，Agent 会在这 3 分钟里一直以为自己在走。
    const subscribe = opts.system.onFailure;
    if (subscribe) {
      try {
        this.unsubscribe = subscribe.call(opts.system, (e) => this.onKernelFailure(e));
      } catch (err) {
        this.emit({ type: 'error', message: `订阅意图失败事件失败：${errText(err)}` });
      }
    }

    // 成功完成（2026-12-02）：推 `intent_done{ok:true}`，Agent 不用轮询 look 判到达。
    const subscribeDone = opts.system.onComplete;
    if (subscribeDone) {
      try {
        this.unsubscribeComplete = subscribeDone.call(opts.system, (e) => this.onKernelComplete(e));
      } catch (err) {
        this.emit({ type: 'error', message: `订阅意图完成事件失败：${errText(err)}` });
      }
    }

    // 下行事件：把"有人说话"推给网关（2026-12-02）。
    //
    // 为什么订阅 `actor:say` 而不是在 `opIntent` 里推：`world.say()` 是**所有**说话的
    // 唯一出口（真人、Agent、日程 NPC、打招呼脚本都走它）。订阅它，就自动覆盖了
    // "真人说话 Agent 能听到"这个最关键的场景——而这正是轮询模型做不到的。
    // 在 `opIntent` 里推只能覆盖"Agent 自己说的话"，那没有意义。
    const events = opts.events;
    if (events) {
      try {
        this.unsubscribeSay = events.on('actor:say', (p) => this.onWorldSpeech(p.id, p.text, 'say'));
        this.unsubscribeVoice = events.on('actor:voice', (p) => this.onWorldSpeech(p.id, p.text ?? '', 'voice'));
      } catch (err) {
        this.emit({ type: 'error', message: `订阅世界说话事件失败：${errText(err)}` });
      }
    }
  }

  /** WebSocket 是否已连上（注入了 `send` 时表示"逻辑上已连上"）。 */
  get connected(): boolean {
    return this.opened;
  }

  /** 网关侧身份的个数（调试/HUD 用）。 */
  get agentCount(): number {
    return this.sessions.size;
  }

  /**
   * 连上网关。重复调用会先关掉旧连接（不会触发重连）。
   * `dispose()` 之后再调不会抛：React 严格模式/HMR 下这是常态。
   */
  connect(baseUrl: string, token = ''): void {
    if (this.disposed) {
      this.emit({ type: 'error', message: 'dispose() 之后不能再 connect（已忽略）' });
      return;
    }
    const full = bridgeUrl(baseUrl, token);
    if (!full) {
      this.emit({ type: 'error', message: 'connect: 网关地址为空' });
      return;
    }
    this.url = baseUrl;
    this.token = token;
    this.attempt = 0;
    this.closeSocket();

    // 注入了出口 = 单测/自定义传输：不建 socket，但 hello 照发，
    // 这样"连上第一件事是报身份"这条契约也能被测到。
    if (this.opts.send) {
      this.opened = true;
      this.emit({ type: 'open', url: full });
      this.announce();
      return;
    }
    if (typeof WebSocket === 'undefined') {
      // 只有 node 里裸跑（没有 ws polyfill）才会走到这；重连也不会让 WebSocket 出现。
      this.emit({ type: 'error', message: 'WebSocket 不可用（这个环境没有浏览器 WebSocket）' });
      return;
    }
    this.open(full);
  }

  /** 关连接、清定时器，并且**不动**世界里的 Agent（见文件头的接线契约第 2 条）。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer();
    this.closeSocket();
    if (this.unsubscribe) {
      try {
        this.unsubscribe();
      } catch { /* 退订失败无所谓，进程/页面要走了 */ }
      this.unsubscribe = null;
    }
    for (const un of [this.unsubscribeSay, this.unsubscribeVoice, this.unsubscribeComplete]) {
      if (!un) continue;
      try { un(); } catch { /* 同上 */ }
    }
    this.unsubscribeSay = null;
    this.unsubscribeVoice = null;
    this.unsubscribeComplete = null;
    this.sessions.clear();
    this.moves.clear();
    this.cityRoutes.clear();
    this.settledCityMoves.clear();
    this.explorationViews.clear();
  }

  // ── 收帧 ──

  /**
   * 处理一帧文本。
   *
   * 公开而不是私有：传输层（浏览器 WebSocket / 单测 / 将来的 node ws）只有一个差异点，
   * 把 parse+dispatch 放在这里，三种传输就共用同一套健壮性逻辑。
   * **本方法保证不抛**——它是从 `ws.onmessage` 进来的，抛一次就是渲染循环停摆。
   */
  receive(text: string): void {
    if (this.disposed) return;

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      // 坏 JSON：能捞到 id 就 ack（网关立刻拿到明确失败），捞不到就只能记事件。
      const id = extractCommandId(text);
      if (id) {
        this.ackFail(id, BRIDGE_REASON.BAD_REQUEST, '帧不是合法 JSON（被截断或被改写？）');
      } else {
        this.emit({ type: 'bad_frame', bytes: text.length, hint: '坏 JSON 且没有可恢复的命令 id' });
      }
      return;
    }

    if (!isRecord(raw) || typeof raw['t'] !== 'string') {
      const id = isRecord(raw) && typeof raw['id'] === 'string' ? raw['id'] : null;
      if (id) this.ackFail(id, BRIDGE_REASON.BAD_REQUEST, '帧缺少字符串字段 t');
      else this.emit({ type: 'bad_frame', bytes: text.length, hint: '帧形状不对且没有命令 id' });
      return;
    }

    const t = raw['t'];
    if (t === 'ping') {
      // 网关 1Hz 心跳，30s 没 pong 就掉线。t0 原样带回（网关用它算 RTT 的余量）。
      const t0 = finiteOrNull(raw['t0']);
      this.transmit({ t: 'pong', t0: t0 ?? this.now() });
      return;
    }
    if (t === 'cmd') {
      const id = typeof raw['id'] === 'string' ? raw['id'] : '';
      if (!id) {
        this.emit({ type: 'bad_frame', bytes: text.length, hint: 'cmd 帧没有 id，无法 ack' });
        return;
      }
      this.guard(id, () => this.dispatch(id, raw['op'], raw['args']));
      return;
    }
    // 网关→世界只会发 cmd/ping；ack/hello/pong 是我们的方向，收到说明两端接反了。
    const id = typeof raw['id'] === 'string' ? raw['id'] : null;
    if (id) this.ackFail(id, BRIDGE_REASON.BAD_REQUEST, `世界不该收到 t="${clipText(t, 16)}"`);
    else this.emit({ type: 'bad_frame', bytes: text.length, hint: `未知 t="${clipText(t, 24)}"` });
  }

  // ── dispatch ──

  private dispatch(id: string, op: unknown, args: unknown): void {
    if (typeof op !== 'string') {
      this.ackFail(id, BRIDGE_REASON.BAD_REQUEST, 'op 必须是字符串');
      return;
    }
    if (!isRecord(args)) {
      this.ackFail(id, BRIDGE_REASON.BAD_REQUEST, `op ${clipText(op, 24)} 缺少 args 对象`);
      return;
    }
    // 所有 op 都要 agentId（enter 也一样：它就是 Agent 的身份证）。
    const agentId = readAgentId(args);
    if (!agentId) {
      this.ackFail(id, BRIDGE_REASON.BAD_REQUEST, 'agentId 必填，且必须是不超过 64 字符的字符串');
      return;
    }

    const entityId = this.sessionEntity(agentId);
    if (op.startsWith('npc_')) {
      this.opNpc(id, op, agentId, args);
      return;
    }
    const plan = mapCmd(op, args);

    if (plan.kind === 'bad') {
      this.ackFail(id, plan.reason, plan.message);
      this.emit({ type: 'op', op, ok: false, reason: plan.reason });
      return;
    }

    switch (plan.kind) {
      case 'enter':
        this.opEnter(id, agentId, args);
        return;
      case 'look':
        this.opLook(id, agentId, entityId, plan.explore === true);
        return;
      case 'state':
        this.opState(id, agentId, entityId);
        return;
      case 'snapshot':
        void this.opSnapshot(id, entityId, plan.view).catch((err) => {
          this.ackFail(id, BRIDGE_REASON.AGENT_EYE_UNAVAILABLE, `第一视角采集失败：${errText(err)}`);
          this.emit({ type: 'op', op: 'snapshot', ok: false, reason: BRIDGE_REASON.AGENT_EYE_UNAVAILABLE });
        });
        return;
      case 'leave':
        this.opLeave(id, agentId, entityId);
        return;
      case 'emote':
        this.opEmote(id, entityId, plan.clip);
        return;
      case 'acts':
        this.opActs(id, entityId, plan.clips);
        return;
      case 'goto':
        this.opGoto(id, agentId, entityId, plan.target, plan.landmarkId);
        return;
      case 'stop':
        this.opStop(id, entityId, plan.moveId);
        return;
      case 'intent':
        this.opIntent(id, op, entityId, plan.intent);
        return;
    }
  }

  // ── 各 op ──

  private opNpc(requestId: string, op: string, operator: string, args: Record<string, unknown>): void {
    const npcs = this.opts.npcs;
    if (!npcs) return this.ackFail(requestId, BRIDGE_REASON.BAD_REQUEST, '世界未启用 NPC');
    if (op === 'npc_list') return this.ackOk(requestId, { npcs: npcs.list() });
    const id = args['id'];
    if (typeof id !== 'string' || !/^npc\/[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) {
      return this.ackFail(requestId, BRIDGE_REASON.BAD_REQUEST, 'id 必须使用 npc/<slug>');
    }
    const invalid = () => this.ackFail(requestId, BRIDGE_REASON.BAD_REQUEST, 'NPC 参数无效');
    const respond = (result: { ok: true; data: Record<string, unknown> }
      | { ok: false; reason: BridgeReason; remaining_ms?: number }) => {
      if (result.ok) this.ackOk(requestId, result.data);
      else this.ackFail(requestId, result.reason, result.reason,
        result.remaining_ms === undefined ? undefined : { remaining_ms: result.remaining_ms });
    };
    if (op === 'npc_create') {
      const name = args['name'];
      const home = this.npcPoint(args['home']);
      const input = args['schedule'] ?? {};
      if (typeof name !== 'string' || !name.trim() || name.length > NAME_MAX_CHARS || !home ||
        (args['avatar_key'] !== undefined && args['avatar_key'] !== 'whale-girl') ||
        !isRecord(input) || Object.keys(input).some((phase) => !PHASES.includes(phase as SchedulePhase))) {
        return invalid();
      }
      const schedule: Parameters<NpcSystem['create']>[3] = {};
      for (const phase of PHASES) {
        const stop = input[phase];
        if (stop === undefined) continue;
        if (!isRecord(stop)) return invalid();
        const position = this.npcPoint(stop['position']);
        const lines = stop['lines'];
        const emote = stop['emote'];
        const resolved = emote === undefined ? undefined : resolveEmote(emote);
        if (!position || (lines !== undefined && (!Array.isArray(lines) || !lines.length || lines.length > 3 ||
          lines.some((line) => typeof line !== 'string' || !line.trim() || line.length > SAY_MAX_CHARS))) ||
          (resolved && !resolved.ok)) return invalid();
        schedule[phase] = { position, ...(Array.isArray(lines) ? { lines } : {}),
          ...(resolved?.ok ? { clip: resolved.clip } : {}) };
      }
      const result = npcs.create(id, name.trim(), home, schedule);
      respond(result);
      if (result.ok) {
        this.notifyJoined(id, result.data.name);
        this.announce();
      }
      return;
    }
    if (op === 'npc_remove') {
      const result = npcs.remove(id, operator);
      respond(result);
      if (result.ok) {
        this.notifyLeft(id);
        this.announce();
      }
      return;
    }
    if (op === 'npc_control') {
      const mode = args['mode'];
      const input = args['action'];
      if (mode !== 'takeover' && mode !== 'release') return invalid();
      let action: Intent | undefined;
      if (input !== undefined) {
        if (mode !== 'takeover' || !isRecord(input)) return invalid();
        const plan = mapCmd(input['op'], input);
        if (plan.kind === 'intent' && plan.intent.t === 'say') action = plan.intent;
        else if (plan.kind === 'emote') action = { t: 'emote', name: plan.clip };
        else if (plan.kind === 'goto' && !plan.landmarkId && this.npcPoint([plan.target.x, plan.target.z])) {
          action = { t: 'move', to: [plan.target.x, 0, plan.target.z] };
        } else return invalid();
      }
      respond(npcs.control(id, operator, mode, action));
      return;
    }
    invalid();
  }

  private npcPoint(value: unknown): readonly [number, number] | null {
    if (!Array.isArray(value) || value.length !== 2) return null;
    const x = finiteOrNull(value[0]);
    const z = finiteOrNull(value[1]);
    return x !== null && z !== null && Math.abs(x) <= 100_000 && Math.abs(z) <= 100_000
      && insideBounds(this.opts.city?.bounds, x, z) ? [x, z] : null;
  }

  npcRoute(id: EntityId, [x, z]: readonly [number, number]): Intent[] | null {
    const actor = this.opts.actors.getActor(id);
    if (!actor) return null;
    const [fromX, y, fromZ] = actor.transform.p;
    const city = this.opts.city;
    if (!city) return [{ t: 'move', to: [x, y, z] }];
    const roads = (city.roads ?? []).map((road) => 'points' in road ? road.points : road);
    const route = findPath({ bounds: city.bounds, start: { x: fromX, z: fromZ }, goal: { x, z } },
      this.pathGridFor(city, roads));
    if (!route.ok) return null;
    return route.waypoints.slice(1).map((point) => ({ t: 'move', to: [point.x, y, point.z] }));
  }

  private opEnter(id: string, agentId: string, args: Record<string, unknown>): void {
    const name = typeof args['name'] === 'string' && args['name'].trim()
      ? clipText(args['name'].trim(), NAME_MAX_CHARS)
      : 'Agent';
    const x = finiteOrNull(args['x']);
    const z = finiteOrNull(args['z']);

    // 幂等：同一个 agentId 重复 enter 返回已有 actor，而不是抛"id 不许复用"
    // （AIO 侧的网络重试、页面刷新后的重进都会打到这条路径）。
    const existing = this.sessionEntity(agentId);
    if (existing) {
      const actor = this.opts.actors.getActor(existing);
      this.sendEnter(id, existing, actor?.name ?? name, actor?.transform.p ?? [0, 0, 0]);
      return;
    }

    if (x !== null && z !== null && !insideBounds(this.opts.city?.bounds, x, z)) {
      this.ackFail(id, BRIDGE_REASON.OUT_OF_RANGE, `出生点 (${x}, ${z}) 在场景 bounds 之外`);
      this.emit({ type: 'op', op: 'enter', ok: false, reason: BRIDGE_REASON.OUT_OF_RANGE });
      return;
    }

    try {
      // 不自己拼 EntityId：让内核分配（`a:<seq>`），我们只维护 agentId→entityId。
      const joined = this.opts.system.join({
        name,
        ...(x !== null && z !== null ? { spawnPos: [x, 0, z] as const } : {}),
      });
      this.sessions.set(agentId, joined.id);
      const actor = this.opts.actors.getActor(joined.id);
      this.sendEnter(id, joined.id, name, actor?.transform.p ?? [x ?? 0, 0, z ?? 0]);
      // 先 ack 再补化身：回执是 Agent 的阻塞点，建化身要等资产/克隆，
      // 让它等一个 GL 操作会平白多出几百毫秒。
      this.notifyJoined(joined.id, actor?.name ?? name);
      // 网关的 actors 表只由 hello 更新（healthz 与"重连核对会话"都读它），
      // 所以增删 Actor 之后补发一次；否则刚进来的 Agent 在网关那边"不存在"，
      // 而重连时又会被当成已消失的会话删掉。
      this.announce();
      this.emit({ type: 'op', op: 'enter', ok: true });
    } catch (err) {
      // 内核 join 抛错通常意味着"实体 id 撞了"，但没有专属 reason code——
      // 报 bad_request 并把原始 message 带出去，绝不吞掉。
      this.ackFail(id, BRIDGE_REASON.BAD_REQUEST, `进场失败：${errText(err)}`);
      this.emit({ type: 'op', op: 'enter', ok: false, reason: BRIDGE_REASON.BAD_REQUEST });
    }
  }

  private opLook(id: string, agentId: string, entityId: EntityId | null, explore: boolean): void {
    if (!entityId) {
      this.ackFail(id, BRIDGE_REASON.NOT_IN_WORLD, `Agent ${clipText(agentId, 32)} 还没进世界`);
      this.emit({ type: 'op', op: 'look', ok: false, reason: BRIDGE_REASON.NOT_IN_WORLD });
      return;
    }
    const p = this.opts.system.perceive(entityId);
    if (!p) {
      this.dropSession(agentId);
      this.ackFail(id, BRIDGE_REASON.NOT_IN_WORLD, '世界已经没有这个实体（被外部 despawn 了？）');
      this.emit({ type: 'op', op: 'look', ok: false, reason: BRIDGE_REASON.NOT_IN_WORLD });
      return;
    }

    const rt = this.opts.system.get(entityId);
    const stats = this.opts.system.queueStats(entityId);
    const moving = this.isMoving(entityId, p.self.p, p.self.anim);
    const env = this.environment();
    if (explore) {
      if (!this.opts.city) return this.ackFail(id, BRIDGE_REASON.BAD_REQUEST, '当前场景没有城市步行网格');
      if (moving || rt?.executor.busy || stats?.pending) {
        return this.ackFail(id, BRIDGE_REASON.BUSY, '完成现有动作后再观察漫游方向');
      }
      const city = this.opts.city;
      const roads = (city.roads ?? []).map((road) => ('points' in road ? road.points : road));
      const origin = { x: p.self.p[0], z: p.self.p[2] };
      const round = ++this.explorationRound;
      const nonce = this.movementNonce();
      const targets = new Map<string, ExplorationOption['target']>();
      const grid = withWalkObstacles(this.pathGridFor(city, roads), this.opts.walkObstacles?.() ?? []);
      const options = findExplorationOptions(origin, grid).map(({ target, ...summary }, index) => {
        const optionId = `explore:${nonce}:${index + 1}`;
        targets.set(optionId, target);
        return { id: optionId, ...summary };
      });
      this.explorationViews.set(entityId, { origin, expiresAt: Date.now() + 120_000, targets });
      this.ackOk(id, { explore: { round, options } });
      this.emit({ type: 'op', op: 'look', ok: true });
      return;
    }

    const route = this.cityRoutes.get(entityId);
    this.ackOk(id, {
      self: {
        id: entityId,
        moving,
        ...(route ? { move_id: route.moveId } : {}),
        position: [p.self.p[0], p.self.p[1], p.self.p[2]],
        anim: p.self.anim,
        yaw: p.self.yaw,
        animPhase: p.self.animPhase,
        busy: rt ? rt.executor.busy : false,
        queue: stats ? { pending: stats.pending, capacity: stats.capacity } : null,
      },
      actors: p.nearby.map((n) => ({
        id: n.id,
        name: n.name,
        kind: n.kind,
        position: [n.p[0], n.p[1], n.p[2]],
        dist: n.dist,
        distXZ: n.distXZ,
        bearing: n.bearing,
        anim: n.anim,
        ...(n.tint === undefined ? {} : { tint: n.tint }),
      })),
      places: this.places(),
      time: env.time,
      weather: env.weather,
      tick: this.opts.actors.tickCount,
    });
    this.emit({ type: 'op', op: 'look', ok: true });
  }

  /**
   * `world_state`（P1 感知）：比 `look` 多给"我在哪个区、附近有哪几栋楼、我能做什么动作"。
   *
   * 为什么不复用 `look` 的返回：`look` 是**给决策循环高频轮询**的（限频 20 次/10s），
   * 它必须便宜；`world_state` 要算楼体轮廓距离、要拼动作清单，重得多，
   * 而且 Agent 通常只在"刚进场/换区域"时读一次。两者混在一起会让 `look` 变慢。
   */
  private opState(id: string, agentId: string, entityId: EntityId | null): void {
    if (!entityId) {
      this.ackFail(id, BRIDGE_REASON.NOT_IN_WORLD, `Agent ${clipText(agentId, 32)} 还没进世界`);
      this.emit({ type: 'op', op: 'state', ok: false, reason: BRIDGE_REASON.NOT_IN_WORLD });
      return;
    }
    const p = this.opts.system.perceive(entityId);
    if (!p) {
      this.dropSession(agentId);
      this.ackFail(id, BRIDGE_REASON.NOT_IN_WORLD, '世界已经没有这个实体（被外部 despawn 了？）');
      this.emit({ type: 'op', op: 'state', ok: false, reason: BRIDGE_REASON.NOT_IN_WORLD });
      return;
    }
    const rt = this.opts.system.get(entityId);
    const env = this.environment();
    // `availableActs` 只报**这副化身真能播**的（白名单 ∩ 有 clip），
    // 与 emote 的拒绝逻辑同源，避免"state 说能做、act 却拒绝"的自相矛盾。
    const availableActs = PLAYABLE_ACTS;
    const state = buildWorldState({
      perception: p,
      ...(this.opts.city ? { city: this.opts.city } : {}),
      ...(this.opts.worldName ? { sceneKey: this.opts.worldName } : {}),
      env,
      availableActs,
      ...(rt && rt.executor.busy ? { busyRemainingMs: 0 } : {}),
    });
    this.ackOk(id, { ...state, ...(this.opts.npcs ? { npcs: this.opts.npcs.list() } : {}) });
    this.emit({ type: 'op', op: 'state', ok: true });
  }

  private async opSnapshot(id: string, entityId: EntityId | null, view: 'map' | 'agent_eye'): Promise<void> {
    if (!entityId) {
      this.ackFail(id, BRIDGE_REASON.NOT_IN_WORLD, '还没进世界，没有可拍的位置');
      this.emit({ type: 'op', op: 'snapshot', ok: false, reason: BRIDGE_REASON.NOT_IN_WORLD });
      return;
    }
    if (view === 'agent_eye') {
      const capture = this.opts.agentEye;
      if (!capture) {
        this.ackFail(id, BRIDGE_REASON.AGENT_EYE_UNAVAILABLE, '当前世界未接入第一视角渲染器');
        this.emit({ type: 'op', op: 'snapshot', ok: false, reason: BRIDGE_REASON.AGENT_EYE_UNAVAILABLE });
        return;
      }
      const shot = await capture(entityId);
      if (shot?.mime !== 'image/png' || typeof shot.image !== 'string' || !shot.image
        || !Number.isInteger(shot.width) || shot.width <= 0
        || !Number.isInteger(shot.height) || shot.height <= 0) {
        throw new Error('renderer returned invalid agent eye capture');
      }
      this.snapTick += 1;
      this.ackOk(id, {
        image: shot.image,
        facing: shot.facing,
        mime: 'image/png',
        width: shot.width,
        height: shot.height,
        tick: this.snapTick,
      });
      this.emit({ type: 'op', op: 'snapshot', ok: true });
      return;
    }
    this.snapTick += 1;
    const actors: SnapshotActor[] = this.opts.actors.listActors().map((a) => ({
      id: a.id,
      name: a.name,
      kind: a.kind,
      x: a.transform.p[0],
      z: a.transform.p[2],
    }));
    const shot = buildSnapshotSvg({
      ...(this.opts.city ? { city: this.opts.city } : {}),
      actors,
      tick: this.snapTick,
      title: this.opts.city?.name ?? this.opts.worldName,
    });
    // tick 用桥自己的计数器而不是 world.tickCount：世界重建（换场景）后
    // world.tickCount 会归零，而 Agent 会把它当"这张图比上一张旧"。
    this.ackOk(id, { svg: shot.svg, width: shot.width, height: shot.height, tick: this.snapTick });
    this.emit({ type: 'op', op: 'snapshot', ok: true });
  }

  private opLeave(id: string, agentId: string, entityId: EntityId | null): void {
    if (!entityId) {
      this.ackFail(id, BRIDGE_REASON.NOT_IN_WORLD, `Agent ${clipText(agentId, 32)} 还没进世界`);
      this.emit({ type: 'op', op: 'leave', ok: false, reason: BRIDGE_REASON.NOT_IN_WORLD });
      return;
    }
    this.dropSession(agentId);
    // 直接调内核而不是提交 `{t:'leave'}` 意图：离场是生命周期，要同步生效，
    // 而意图版离场要等下一个 tick（世界暂停/未接 tick 时会一直挂着）。
    this.opts.system.leave(entityId);
    this.notifyLeft(entityId);
    this.ackOk(id, {});
    this.announce();
    this.emit({ type: 'op', op: 'leave', ok: true });
  }

  /**
   * `world_act`（P2，2026-12-02）：一次提交一串动作，队列串行播完。
   *
   * 为什么走 `submitMany` 而不是循环调 `playOneShot`：
   * `playOneShot` 是**立刻播**、不排队——连调 3 次会三条动画同时抢同一个 mixer，
   * 结果是"看起来只播了最后一条"。而 `{t:'emote'}` 意图会进 `IntentQueue`，
   * 执行器**一条播完再播下一条**，这才是"连续动作"。
   *
   * 为什么先整体校验 clip 再提交：任何一个缺 clip 就整批拒绝，不部分执行。
   * 部分执行会让 Agent 以为"我说了 3 个动作"，实际只播了前 2 个，且它无从知道断在哪。
   */
  /**
   * `goto`（2026-12-02）：解析目标 → A* 寻路 → 拆成一串 `move` 意图。
   *
   * 为什么拆成多条 move 而不是一条：执行器只会"朝目标直线走"，一条 move 遇到楼就报 blocked。
   * 拆成 waypoint 序列后，桥在每段完成时提交下一段。受阻时后续拐点仍在桥内，可以直接丢弃。
   *
   * 为什么寻路失败要细分 reason：`out_of_range`（目标出界）/`goal_blocked`（目标在楼里）/
   * `no_path`（被隔开）——Agent 要据此决定"换目标"还是"退避"。
   */
  private opGoto(
    id: string,
    agentId: string,
    entityId: EntityId | null,
    target: { x: number; z: number },
    landmarkId?: string,
  ): void {
    if (!entityId) {
      this.ackFail(id, BRIDGE_REASON.NOT_IN_WORLD, `Agent ${clipText(agentId, 32)} 还没进世界`);
      this.emit({ type: 'op', op: 'goto', ok: false, reason: BRIDGE_REASON.NOT_IN_WORLD });
      return;
    }
    const city = this.opts.city;
    if (city && this.cityRoutes.has(entityId)) {
      this.ackFail(id, BRIDGE_REASON.BUSY, '当前城市路线还在执行');
      this.emit({ type: 'op', op: 'goto', ok: false, reason: BRIDGE_REASON.BUSY });
      return;
    }

    const actor = this.opts.actors.getActor(entityId);
    if (!actor) {
      this.dropSession(agentId);
      this.ackFail(id, BRIDGE_REASON.NOT_IN_WORLD, '世界已经没有这个实体');
      this.emit({ type: 'op', op: 'goto', ok: false, reason: BRIDGE_REASON.NOT_IN_WORLD });
      return;
    }
    const start = { x: actor.transform.p[0], z: actor.transform.p[2] };
    const explorationId = landmarkId?.startsWith('explore:') ? landmarkId : undefined;
    let goal = target;
    if (explorationId) {
      const view = this.explorationViews.get(entityId);
      const liveTarget = view?.targets.get(explorationId);
      if (!view || !liveTarget || view.expiresAt <= Date.now()
        || Math.hypot(start.x - view.origin.x, start.z - view.origin.z) > 1) {
        const reason = BRIDGE_REASON.EXPLORE_OPTION_STALE;
        this.ackFail(id, reason, '请重新观察附近可走方向');
        this.emit({ type: 'op', op: 'goto', ok: false, reason });
        return;
      }
      const rt = this.opts.system.get(entityId);
      if (rt?.executor.busy || this.opts.system.queueStats(entityId)?.pending || this.moves.has(entityId)) {
        return this.ackFail(id, BRIDGE_REASON.BUSY, '完成现有动作后再开始下一程');
      }
      goal = liveTarget;
    }

    // 先把栅格备好（若已缓存则零成本）：① 解析楼体目标时要按栅格大小决定"往外推多远"。
    const roadLinesEarly = city ? (city.roads ?? []).map((r) => ('points' in r ? r.points : r)) : [];
    const gridEarly = city ? this.pathGridFor(city, roadLinesEarly) : null;

    // ① 解析目标点
    if (landmarkId && !explorationId) {
      // 2026-12-02：地标 id 有**两套**——`navLandmarks`（导航地标）和 `buildings`（建筑）。
      // `world_state.nearbyBuildings` 给的是**建筑 id**，而 `world_look.places` 给的是地标名。
      // 所以两处都查：先查 navLandmarks，再查 buildings（用楼体轮廓中心作目标点）。
      // 只查一处会让"用 nearbyBuildings 的 id 去 goto"直接 404——实测踩过。
      const lm = city?.navLandmarks?.find((l) => l.id === landmarkId);
      if (lm && typeof lm.x === 'number' && typeof lm.z === 'number') {
        goal = { x: lm.x, z: lm.z };
      } else {
        const bld = city?.buildings?.find((b) => (b as { id?: string }).id === landmarkId);
        if (bld) {
          // 楼体没有坐标字段，用外环质心当"楼心"，再从楼心向外找**最近的可走格**当落点。
          // 为什么不用"往外推固定距离"：栅格大小（futian ~5.85m）、相邻楼都会让固定推距失败
          //（实测推 2m / 12m 都 goal_blocked）。螺旋找可走格是**确定能成功**的做法。
          const ring = bld.rings[0];
          if (ring && ring.length > 0) {
            let sx = 0, sz = 0;
            for (const p of ring) { sx += p[0]; sz += p[1]; }
            const cx = sx / ring.length, cz = sz / ring.length;
            const near = gridEarly ? nearestWalkablePoint(gridEarly, { x: cx, z: cz }, 60) : null;
            if (near) {
              goal = near;
            } else {
              this.ackFail(id, BRIDGE_REASON.OUT_OF_RANGE, `楼 ${clipText(landmarkId, 32)} 周围 60m 内没有可走点`);
              this.emit({ type: 'op', op: 'goto', ok: false, reason: BRIDGE_REASON.OUT_OF_RANGE });
              return;
            }
          }
        }
        if (Number.isNaN(goal.x)) {
          this.ackFail(id, BRIDGE_REASON.OUT_OF_RANGE, `没有这个地标/建筑：${clipText(landmarkId, 32)}`);
          this.emit({ type: 'op', op: 'goto', ok: false, reason: BRIDGE_REASON.OUT_OF_RANGE });
          return;
        }
      }
    }

    // ③ 没有城市数据（demo 场景）→ 退化成单条 move（与改动前一致）
    if (!city) {
      const y = actor.transform.p[1];
      const r = this.opts.system.submit(entityId, { t: 'move', to: [goal.x, y, goal.z] });
      if (!('ok' in r)) {
        const reason = mapFailureReason(r.reason);
        this.ackFail(id, reason, `内核拒绝：${r.reason}`);
        this.emit({ type: 'op', op: 'goto', ok: false, reason });
        return;
      }
      // 记账：`look` 的 `moving` 靠这个账本（与 opIntent 的 move 分支同一条口径）。
      this.moves.set(entityId, { target: [goal.x, y, goal.z], startedAt: this.now() });
      this.ackOk(id, { target: [goal.x, y, goal.z], waypoints: 1, path: 'direct' });
      this.emit({ type: 'op', op: 'goto', ok: true });
      return;
    }

    // ④ A* 寻路（栅格**按场景缓存**：建一次 ~1.3s，之后每次 goto 只跑 A* 几毫秒）
    const grid = gridEarly!;
    const path = findPathAroundObstacles({ bounds: city.bounds, start, goal }, grid, this.opts.walkObstacles?.() ?? []);
    if (!path.ok) {
      const reason = path.reason === 'out_of_range' ? BRIDGE_REASON.OUT_OF_RANGE
        : path.reason === 'goal_blocked' ? BRIDGE_REASON.OUT_OF_RANGE
          : BRIDGE_REASON.NO_PATH;
      this.ackFail(id, reason, path.message);
      this.emit({ type: 'op', op: 'goto', ok: false, reason });
      return;
    }
    if (!this.unsubscribe || !this.unsubscribeComplete) {
      this.ackFail(id, BRIDGE_REASON.BAD_REQUEST, '内核缺少城市路线所需的移动回调');
      this.emit({ type: 'op', op: 'goto', ok: false, reason: BRIDGE_REASON.BAD_REQUEST });
      return;
    }

    // ⑤ 跳过起点。同一栅格只返回一个点，仍交给内核判定是否实际到位。
    const y = actor.transform.p[1];
    const legs = this.moveLegs(path.waypoints, goal, y);
    const result = this.submitCityLeg(entityId, legs[0]!);
    if (!('ok' in result)) {
      const reason = mapFailureReason(result.reason);
      this.ackFail(id, reason, `首段路径被拒：${result.reason}`);
      this.emit({ type: 'op', op: 'goto', ok: false, reason });
      return;
    }
    this.explorationViews.delete(entityId);
    this.settledCityMoves.delete(entityId);
    const moveId = explorationId ?? `move:${this.movementNonce()}`;
    this.cityRoutes.set(entityId, { legs, next: 1, moveId, goal, replans: 0 });
    this.ackOk(id, {
      move_id: moveId,
      ...(explorationId ? {} : { target: [goal.x, y, goal.z] }),
      waypoints: legs.length,
      total: legs.length,
      path: 'astar',
      ...(landmarkId ? { landmarkId } : {}),
      hint: '到达用 world_events 的 intent_done{intent:move,ok:true} 判断，不用轮询 look',
    });
    this.emit({ type: 'op', op: 'goto', ok: true });
  }

  private movementNonce(): string {
    return Array.from(crypto.getRandomValues(new Uint8Array(12)), (part) => part.toString(16).padStart(2, '0')).join('');
  }

  private moveLegs(points: readonly { x: number; z: number }[], goal: { x: number; z: number }, y: number): MoveIntent[] {
    return (points.length > 1 ? points.slice(1) : [goal]).map((p) => ({ t: 'move', to: [p.x, y, p.z] }));
  }

  /** World objects notify the bridge after their collision geometry has changed. */
  refreshWalkObstacles(): void {
    this.explorationViews.clear();
    const city = this.opts.city;
    const obstacles = this.opts.walkObstacles?.() ?? [];
    if (!city || obstacles.length === 0 || this.cityRoutes.size === 0) return;
    const roads = (city.roads ?? []).map((road) => ('points' in road ? road.points : road));
    const grid = this.pathGridFor(city, roads);
    for (const [entityId, route] of this.cityRoutes) {
      const actor = this.opts.actors.getActor(entityId);
      if (!actor) continue;
      const [x, y, z] = actor.transform.p;
      const start = { x, z };
      const remaining = route.legs.slice(route.next - 1);
      let from = start;
      const affected = remaining.some(({ to }) => {
        const point = { x: to[0], z: to[2] };
        const blocked = blocksWalkSegment(from, point, obstacles);
        from = point;
        return blocked;
      });
      if (!affected || !this.opts.system.cancelMove?.(entityId, remaining[0]!)) continue;
      // Every route owns one executor leg. The new plan replaces all remaining legs under the same ID.
      if (route.replans >= 3) {
        this.finishCityRoute(entityId, 'blocked');
        continue;
      }
      const path = findPathAroundObstacles({ bounds: city.bounds, start, goal: route.goal }, grid, obstacles);
      if (!path.ok) {
        this.finishCityRoute(entityId, 'blocked');
        continue;
      }
      const legs = this.moveLegs(path.waypoints, route.goal, y);
      const accepted = this.submitCityLeg(entityId, legs[0]!);
      if (!('ok' in accepted)) {
        this.finishCityRoute(entityId, accepted.reason);
        continue;
      }
      this.cityRoutes.set(entityId, { ...route, legs, next: 1, replans: route.replans + 1 });
      this.transmit({ t: 'evt', kind: 'route_replanned', actor: entityId, move_id: route.moveId, waypoints: legs.length });
    }
  }

  private opStop(id: string, entityId: EntityId | null, moveId: string): void {
    if (!entityId) return this.ackFail(id, BRIDGE_REASON.NOT_IN_WORLD, 'Agent 还没进世界');
    if (!this.opts.city) return this.ackFail(id, BRIDGE_REASON.BAD_REQUEST, '当前场景没有城市路线');
    const route = this.cityRoutes.get(entityId);
    if (!route) return this.ackOk(id, { stopped: false, move_id: moveId });
    if (route.moveId !== moveId) return this.ackFail(id, BRIDGE_REASON.MOVE_MISMATCH, '当前执行的是另一条路线');
    const activeLeg = route.legs[route.next - 1]!;
    if (!this.opts.system.cancelMove?.(entityId, activeLeg)) {
      return this.ackFail(id, BRIDGE_REASON.BUSY, '当前路段状态改变，请重新观察');
    }
    this.finishCityRoute(entityId, 'cancelled');
    this.ackOk(id, { stopped: true, move_id: moveId });
    this.emit({ type: 'op', op: 'stop', ok: true });
  }

  private submitCityLeg(entityId: EntityId, intent: MoveIntent): IntentResult {
    // AgentSystem.submit 会同步广播拒绝，此处统一从返回值处理，避免重复回执。
    this.submittingCityLeg.add(entityId);
    try {
      return this.opts.system.submit(entityId, intent);
    } catch (err) {
      this.emit({ type: 'error', message: `提交路径失败：${errText(err)}` });
      return { t: 'failed', reason: FAIL_REASON.INVALID_INTENT };
    } finally {
      this.submittingCityLeg.delete(entityId);
    }
  }

  /**
   * 取（或建）本场景的寻路栅格。**缓存**——这是"每次 goto 2s → 几毫秒"的关键。
   *
   * 为什么懒建而不是构造时建：建栅格要 ~1.3s（futian 的 1132 栋楼 × 120k 格），
   * 而很多会话根本不 goto。第一次 goto 时才建，之后复用；代价只付一次。
   */
  private pathGridFor(city: SnapshotCity, roadLines: readonly (readonly (readonly [number, number])[])[]): PathGrid {
    const key = `${this.opts.worldName}|${city.bounds.join(',')}|${city.buildings?.length ?? 0}`;
    if (this.pathGrid && this.pathGrid.key === key) return this.pathGrid.grid;
    const grid = buildPathGrid({
      bounds: city.bounds,
      ...(city.buildings ? { buildings: city.buildings } : {}),
      ...(roadLines.length > 0 ? { roads: roadLines } : {}),
    });
    this.pathGrid = { key, grid };
    return grid;
  }

  private opActs(id: string, entityId: EntityId | null, clips: string[]): void {
    if (!entityId) {
      this.ackFail(id, BRIDGE_REASON.NOT_IN_WORLD, '还没进世界，没有人做动作');
      this.emit({ type: 'op', op: 'act', ok: false, reason: BRIDGE_REASON.NOT_IN_WORLD });
      return;
    }
    const avatars = this.opts.avatars;
    if (!avatars) {
      this.ackFail(id, BRIDGE_REASON.MISSING_CLIP, '世界没有接化身（没有可播的 clip）');
      this.emit({ type: 'op', op: 'act', ok: false, reason: BRIDGE_REASON.MISSING_CLIP });
      return;
    }
    // 先整体校验：缺一条就整批拒绝（见方法头注释）。
    if (avatars.hasClip) {
      for (const clip of clips) {
        if (!avatars.hasClip(entityId, clip)) {
          this.ackFail(id, BRIDGE_REASON.MISSING_CLIP, `这副化身没有 clip "${clip}"（整批未执行）`);
          this.emit({ type: 'op', op: 'act', ok: false, reason: BRIDGE_REASON.MISSING_CLIP });
          return;
        }
      }
    }

    const intents: Intent[] = clips.map((name) => ({ t: 'emote', name }));
    let results: IntentResult[];
    try {
      results = this.opts.system.submitMany
        ? this.opts.system.submitMany(entityId, intents)
        : intents.map((i) => this.opts.system.submit(entityId, i));
    } catch (err) {
      this.ackFail(id, BRIDGE_REASON.BAD_REQUEST, `提交动作失败：${errText(err)}`);
      this.emit({ type: 'op', op: 'act', ok: false, reason: BRIDGE_REASON.BAD_REQUEST });
      return;
    }

    // 队列满（busy）是**部分成功**：前面的进了、后面的被拒。
    // 如实报"接受了几条、哪条失败"，而不是笼统 ok:true——Agent 要据此决定是否退避重试。
    const rejected = results
      .map((r, i) => ('ok' in r ? null : { index: i, act: clips[i]!, reason: mapFailureReason(r.reason) }))
      .filter((x): x is { index: number; act: string; reason: BridgeReason } => x !== null);
    const accepted = results.length - rejected.length;

    if (accepted === 0) {
      const reason = rejected[0]?.reason ?? BRIDGE_REASON.BUSY;
      this.ackFail(id, reason, `一条都没进队列（${rejected.map((r) => `${r.act}:${r.reason}`).join(',')}）`);
      this.emit({ type: 'op', op: 'act', ok: false, reason });
      return;
    }

    this.ackOk(id, {
      accepted,
      total: clips.length,
      acts: clips.slice(0, accepted),
      ...(rejected.length > 0 ? { rejected } : {}),
      hint: '动作会按顺序逐个播放；完成情况用 world_events 的 intent_done 事件跟踪',
    });
    this.emit({ type: 'op', op: 'act', ok: true });
  }

  private opEmote(id: string, entityId: EntityId | null, clipName: string): void {
    if (!entityId) {
      this.ackFail(id, BRIDGE_REASON.NOT_IN_WORLD, '还没进世界，没有人做动作');
      this.emit({ type: 'op', op: 'emote', ok: false, reason: BRIDGE_REASON.NOT_IN_WORLD });
      return;
    }
    const avatars = this.opts.avatars;
    if (!avatars) {
      this.ackFail(id, BRIDGE_REASON.MISSING_CLIP, '世界没有接化身（没有可播的 clip）');
      this.emit({ type: 'op', op: 'emote', ok: false, reason: BRIDGE_REASON.MISSING_CLIP });
      return;
    }
    if (avatars.hasClip && !avatars.hasClip(entityId, clipName)) {
      this.ackFail(id, BRIDGE_REASON.MISSING_CLIP, `这副化身没有 clip "${clipName}"`);
      this.emit({ type: 'op', op: 'emote', ok: false, reason: BRIDGE_REASON.MISSING_CLIP });
      return;
    }

    let played = false;
    try {
      played = avatars.playOneShot(entityId, clipName);
    } catch (err) {
      // 渲染层抛错不是"动作播了"——如实报失败，别把异常吞进渲染循环。
      this.ackFail(id, BRIDGE_REASON.MISSING_CLIP, `播放失败：${errText(err)}`);
      this.emit({ type: 'op', op: 'emote', ok: false, reason: BRIDGE_REASON.MISSING_CLIP });
      return;
    }
    if (!played) {
      this.ackFail(id, BRIDGE_REASON.MISSING_CLIP, `动画器拒绝播放 "${clipName}"（没有这个化身或这条 clip）`);
      this.emit({ type: 'op', op: 'emote', ok: false, reason: BRIDGE_REASON.MISSING_CLIP });
      return;
    }
    // visual = **真的播出去的那个 clip**（不是调用方给的名字）：AIO 侧要靠它判断
    // "heart 到底播的是 heart_pose 还是别的"。
    this.ackOk(id, { visual: clipName });
    this.emit({ type: 'op', op: 'emote', ok: true });
  }

  private opIntent(id: string, op: string, entityId: EntityId | null, intent: Intent): void {
    if (!entityId) {
      this.ackFail(id, BRIDGE_REASON.NOT_IN_WORLD, '还没进世界，意图无处可去');
      this.emit({ type: 'op', op, ok: false, reason: BRIDGE_REASON.NOT_IN_WORLD });
      return;
    }

    if (intent.t === 'move' && !insideBounds(this.opts.city?.bounds, intent.to[0], intent.to[2])) {
      this.ackFail(id, BRIDGE_REASON.OUT_OF_RANGE, `目标点 (${intent.to[0]}, ${intent.to[2]}) 在场景外`);
      this.emit({ type: 'op', op, ok: false, reason: BRIDGE_REASON.OUT_OF_RANGE });
      return;
    }

    const result = this.opts.system.submit(entityId, intent);
    if (!('ok' in result)) {
      // 失败必须回报（spec §4.2）。队列满报 busy 而不是 no_path，否则 Agent 会去换目标点，
      // 而真正该做的是退避。
      const reason = mapFailureReason(result.reason);
      this.ackFail(id, reason, `内核拒绝意图：${result.reason}`);
      this.emit({ type: 'op', op, ok: false, reason });
      return;
    }

    if (intent.t === 'move') {
      this.settledCityMoves.delete(entityId);
      // 记账从"提交成功"这一刻开始，而不是从执行器真正起步那一刻：
      // 否则中间那一两帧的 look 会报 moving:false（见文件头第 3 条）。
      this.moves.set(entityId, {
        target: [intent.to[0], intent.to[1], intent.to[2]],
        startedAt: this.now(),
      });
      this.ackOk(id, { target: [intent.to[0], intent.to[1], intent.to[2]] });
    } else {
      this.ackOk(id, {});
    }
    this.emit({ type: 'op', op, ok: true });
  }

  // ── 账本与状态 ──

  /**
   * `moving` 的三路合成：
   * 1. 账本里还有没到的目标点（`goto` 刚提交，执行器还没起步）；
   * 2. actor 的 anim 是 walk/run（执行器已经在驱动身体了）；
   * 3. 其它情况——包括"被挡住停在半路"：执行器自己会超时报 `blocked/no_path`，
   *    我们通过 `onFailure` 清账，所以这里不需要猜。
   */
  private isMoving(entityId: EntityId, pos: readonly [number, number, number], anim: AnimName): boolean {
    if (this.cityRoutes.has(entityId)) return true;
    if (this.settledCityMoves.has(entityId)) return false;
    const track = this.moves.get(entityId);
    let tracked = false;
    if (track) {
      const d = Math.hypot(track.target[0] - pos[0], track.target[2] - pos[2]);
      const age = this.now() - track.startedAt;
      if (d <= ARRIVE_XZ) {
        this.moves.delete(entityId);
      } else if (age > (this.opts.moveTimeoutMs ?? DEFAULT_MOVE_TIMEOUT_MS)) {
        this.moves.delete(entityId);
      } else {
        tracked = true;
      }
    }
    return tracked || anim === 'walk' || anim === 'run';
  }

  private onKernelFailure(e: AgentFailure): void {
    if (!e || typeof e.id !== 'string') return;
    if (e.intent === 'move') {
      if (this.submittingCityLeg.has(e.id)) return;
      if (this.finishCityRoute(e.id, e.reason)) return;
    }
    // 意图失败（blocked/no_path/timeout…）→ 立刻清账，让 Agent 下一次 look 就知道别等了。
    this.moves.delete(e.id);
    // 同时推一条 `intent_done`（ok=false）：Agent 不用轮询就知道"这条失败了"。
    this.transmit({
      t: 'evt',
      kind: 'intent_done',
      actor: e.id,
      intent: typeof e.intent === 'string' ? e.intent : 'unknown',
      ok: false,
      ...(typeof e.reason === 'string' ? { reason: e.reason } : {}),
    });
  }

  /**
   * 意图**成功完成** → 推 `intent_done{ok:true}`（2026-12-02）。
   *
   * 与 `onKernelFailure` 对称。`moves` 账本也在这里清掉——之前只有失败才清，
   * 成功要靠 `look` 的 `moving=false` 才发现，这正是"必须轮询"的根源。
   */
  private onKernelComplete(e: AgentComplete): void {
    if (!e || typeof e.id !== 'string') return;
    const route = e.intent === 'move' ? this.cityRoutes.get(e.id) : undefined;
    if (route) {
      const next = route.legs[route.next];
      if (!next) {
        this.finishCityRoute(e.id);
      } else {
        const result = this.submitCityLeg(e.id, next);
        if ('ok' in result) route.next += 1;
        else this.finishCityRoute(e.id, result.reason);
      }
      return;
    }
    this.moves.delete(e.id);
    this.transmit({
      t: 'evt',
      kind: 'intent_done',
      actor: e.id,
      intent: typeof e.intent === 'string' ? e.intent : 'unknown',
      ok: true,
    });
  }

  private finishCityRoute(entityId: EntityId, reason?: string): boolean {
    const route = this.cityRoutes.get(entityId);
    if (!route) return false;
    this.cityRoutes.delete(entityId);
    this.settledCityMoves.add(entityId);
    this.transmit({
      t: 'evt',
      kind: 'intent_done',
      actor: entityId,
      intent: 'move',
      ok: reason === undefined,
      move_id: route.moveId,
      ...(reason === undefined ? {} : { reason }),
    });
    return true;
  }

  /**
   * 世界里有谁说了话（`actor:say` / `actor:voice`）→ 推一条 `heard`（2026-12-02）。
   *
   * **距离由桥接算**，不是网关。理由：桥接能直接读所有 actor 的位置（`listActors()`），
   * 而网关只知道 `agentId → entityId`，要算距离就得自己维护一份位置副本——
   * 那份副本会随物理漂移，还要额外同步，是纯粹的 bug 来源。
   * 所以这里一次算好"每个在场 agent 到说话人的水平距离"，随事件带出去。
   * 网关只做一件事：按 `nearby` 表把事件转给距离 ≤ `HEARD_RADIUS` 的 Agent。
   *
   * 为什么用 `nearby` 距离表而不是 `dist:0`：上一版给 0 是"我不知道"，
   * 但网关确实需要距离才能筛"附近"，而它没有位置。把距离算在唯一有位置的地方，
   * 比让网关去猜要诚实得多。
   */
  private onWorldSpeech(fromId: EntityId, text: string, via: 'say' | 'voice'): void {
    if (typeof fromId !== 'string') return;
    const speaker = this.opts.actors.getActor(fromId);
    if (!speaker) return;
    const [sx, , sz] = speaker.transform.p;
    const nearby: { id: string; dist: number }[] = [];
    for (const a of this.opts.actors.listActors()) {
      if (a.kind !== 'agent') continue;
      if (a.id === fromId) continue; // 不推给说话人自己
      const dx = a.transform.p[0] - sx;
      const dz = a.transform.p[2] - sz;
      nearby.push({ id: a.id, dist: Math.round(Math.hypot(dx, dz) * 100) / 100 });
    }
    this.transmit({
      t: 'evt',
      kind: 'heard',
      from: fromId,
      fromName: speaker.name,
      text: typeof text === 'string' ? text : '',
      via,
      nearby,
    });
  }

  /** 通知宿主"补一个化身"。异步失败只记事件：坏了一个角色不该让整个桥停摆。 */
  private notifyJoined(entityId: EntityId, name: string): void {
    const fn = this.opts.onJoined;
    if (!fn) return;
    try {
      const r = fn(entityId, name);
      if (r && typeof (r as PromiseLike<void>).then === 'function') {
        (r as Promise<void>).catch((err: unknown) => {
          this.emit({ type: 'error', message: `onJoined: ${errText(err)}` });
        });
      }
    } catch (err) {
      this.emit({ type: 'error', message: `onJoined: ${errText(err)}` });
    }
  }

  private notifyLeft(entityId: EntityId): void {
    const fn = this.opts.onLeft;
    if (!fn) return;
    try {
      fn(entityId);
    } catch (err) {
      this.emit({ type: 'error', message: `onLeft: ${errText(err)}` });
    }
  }

  /** agentId → 仍然活着的 EntityId。内核说没有就是没有（世界可能被外部清过）。 */
  private sessionEntity(agentId: string): EntityId | null {
    const entityId = this.sessions.get(agentId);
    if (!entityId) return null;
    if (!this.opts.system.get(entityId)) {
      this.dropSession(agentId);
      return null;
    }
    return entityId;
  }

  private dropSession(agentId: string): void {
    const entityId = this.sessions.get(agentId);
    if (entityId) {
      this.moves.delete(entityId);
      this.explorationViews.delete(entityId);
      this.finishCityRoute(entityId, 'cancelled');
      this.settledCityMoves.delete(entityId);
    }
    this.sessions.delete(agentId);
  }

  /** 可去地点。显式 provider 优先；否则用场景索引里的具名地点（顺序即数据顺序，确定性）。 */
  private places(): string[] {
    const explicit = this.opts.places?.();
    if (explicit) return explicit.slice(0, 24);
    const city = this.opts.city;
    const nav = city?.navLandmarks
      ?.map((l) => l.name)
      .filter((n): n is string => typeof n === 'string' && n.length > 0);
    if (nav && nav.length > 0) return nav.slice(0, 16);
    const named = city?.buildings
      ?.map((b) => b.name)
      .filter((n): n is string => typeof n === 'string' && n.length > 0);
    return (named ?? []).slice(0, 16);
  }

  /**
   * 时间/天气。
   *
   * 世界目前**没有天气系统**（`storm` 只是 `main.ts` 的一个光照预设），所以默认
   * `unknown`——这层宁可说"我不知道"，也不编一个 `clear` 让 Agent 据此写文案。
   */
  private environment(): { time: string; weather: string } {
    const raw = this.opts.env?.() ?? {};
    const now = this.opts.actors.now;
    const time = typeof raw.time === 'string' && raw.time
      ? raw.time
      : `world+${Number.isFinite(now) ? now.toFixed(1) : '0.0'}s`;
    const weather = typeof raw.weather === 'string' && raw.weather ? raw.weather : 'unknown';
    return { time, weather };
  }

  // ── 收发 ──

  /** 报身份。连上就发一次，**每次重连都重发**（网关的 actors 表就是这么更新的）。 */
  private announce(): void {
    const actors = this.opts.actors
      .listActors()
      .filter((a) => a.kind === 'agent')
      .map((a) => ({ id: a.id, name: a.name }));
    this.transmit({
      t: 'hello',
      proto: BRIDGE_PROTO,
      world: clipText(this.opts.worldName, 64),
      actors,
    });
  }

  private sendEnter(id: string, entityId: EntityId, name: string, p: readonly [number, number, number]): void {
    this.ackOk(id, {
      entityId,
      name: clipText(name, NAME_MAX_CHARS),
      position: [p[0], p[1], p[2]],
      places: this.places(),
    });
  }

  private ackOk(id: string, data: Record<string, unknown>): void {
    this.transmit({ t: 'ack', id, ok: true, data });
  }

  private ackFail(id: string, reason: BridgeReason, message: string, extra?: { remaining_ms: number }): void {
    this.transmit({ t: 'ack', id, ok: false, reason, message: clipText(message, MAX_ACK_MESSAGE), ...(extra ? { extra } : {}) });
  }

  /**
   * 唯一出口。
   *
   * 没连上时不抛也不排队：命令有时效（网关 8s 超时），排队只会让"世界已断开"
   * 变成一条迟到的回执。发不出去就记一条 `send_failed`，让宿主的日志能对上。
   */
  private transmit(msg: BridgeOutbound): void {
    const sink = this.opts.send;
    if (sink) {
      try {
        sink(msg);
      } catch (err) {
        this.emit({ type: 'send_failed', message: errText(err) });
      }
      return;
    }
    const ws = this.ws;
    // 1 === WebSocket.OPEN（用字面量，避免依赖某些 polyfill 没有静态常量）
    if (!ws || ws.readyState !== 1) {
      this.emit({ type: 'send_failed', message: `socket 未打开（${msg.t}）` });
      return;
    }
    try {
      ws.send(JSON.stringify(msg));
    } catch (err) {
      this.emit({ type: 'send_failed', message: errText(err) });
    }
  }

  // ── socket 生命周期 ──

  private open(fullUrl: string): void {
    if (this.disposed) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(fullUrl);
    } catch (err) {
      // 地址非法之类：重连也没用，如实报事件。
      this.emit({ type: 'error', message: `new WebSocket 失败：${errText(err)}` });
      return;
    }
    this.ws = ws;

    ws.onopen = () => this.safe(() => {
      this.opened = true;
      this.attempt = 0;
      this.emit({ type: 'open', url: stripToken(fullUrl) });
      // 重连后必须重发 hello：网关会把这一侧当成"新的世界页面"，
      // 没有 hello 它的 actors 表是空的，重连核对时会把所有会话删掉。
      this.announce();
    }, 'onopen');

    ws.onmessage = (ev) => this.safe(() => {
      const data: unknown = ev.data;
      if (typeof data === 'string') {
        this.receive(data);
        return;
      }
      // 命令通道只有 JSON 文本（网关的 FrameParser 只把 TEXT 交给 onText）。
      // 收到二进制帧说明中间被改写了——不解码（没有 id 就没法 ack），只记事件。
      this.emit({ type: 'bad_frame', bytes: 0, hint: '收到二进制帧（命令通道只认 JSON 文本）' });
    }, 'onmessage');

    ws.onerror = () => this.safe(() => {
      // 浏览器不给错误的细节（安全限制），真正的线索在随后的 close 里。
      this.emit({ type: 'error', message: 'WebSocket error（细节由 close 事件给出）' });
    }, 'onerror');

    ws.onclose = (ev) => this.safe(() => {
      const willRetry = !this.disposed;
      this.opened = false;
      this.emit({ type: 'close', code: ev.code, willRetry });
      // 断线不进渲染循环：这里只排一个定时器，什么都不抛。
      if (willRetry) this.scheduleReconnect();
    }, 'onclose');
  }

  /**
   * 重连：1s 起、每次翻倍、封顶 `maxMs`（默认 10s）。
   *
   * 为什么不做抖动：网关是单桥接（只有一个世界页面在连），不存在重连风暴；
   * 加了随机只会让"第几次重连"这种日志不可复现。
   */
  private scheduleReconnect(): void {
    if (this.disposed || !this.url) return;
    const base = this.opts.reconnect?.baseMs ?? RECONNECT_BASE_MS;
    const max = this.opts.reconnect?.maxMs ?? RECONNECT_MAX_MS;
    const delay = Math.min(max, base * 2 ** Math.min(this.attempt, 8));
    this.attempt += 1;
    this.emit({ type: 'reconnect', attempt: this.attempt, delayMs: delay });

    this.clearTimer();
    const timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed || !this.url) return;
      this.open(bridgeUrl(this.url, this.token));
    }, delay);
    this.timer = timer;
    unrefTimer(timer);
  }

  private closeSocket(): void {
    const ws = this.ws;
    this.ws = null;
    this.opened = false;
    if (!ws) return;
    // 先摘掉回调再 close：否则我们自己触发的 close 会排一次重连，
    // 而这次 close 是 connect()/dispose() 主动做的。
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000);
    } catch { /* 已经断了 */ }
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  // ── 事件 ──

  /** 宿主回调抛错也不能进渲染循环。 */
  private emit(e: BridgeEvent): void {
    const fn = this.opts.onEvent;
    if (!fn) return;
    try {
      fn(e);
    } catch { /* 日志回调坏了不该弄坏桥 */ }
  }

  private guard(id: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      // 兜底：任何 handler 的意外异常都要变成一条可读的 ack，**绝不**冒泡到 onmessage。
      this.ackFail(id, BRIDGE_REASON.BAD_REQUEST, `处理命令时异常：${errText(err)}`);
      this.emit({ type: 'error', message: `cmd ${id} 异常：${errText(err)}` });
    }
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private safe(fn: () => void, where: string): void {
    try {
      fn();
    } catch (err) {
      this.emit({ type: 'error', message: `${where}: ${errText(err)}` });
    }
  }
}

/** 日志里的 URL 不要带 token（会被留存、也会被贴进截图）。 */
function stripToken(url: string): string {
  return url.replace(/token=[^&]+/, 'token=***');
}

/** node 里的 `setTimeout` 会拖住进程退出；浏览器里返回 number，没有 unref，所以用鸭子类型。 */
function unrefTimer(t: ReturnType<typeof setTimeout>): void {
  (t as unknown as { unref?: () => void }).unref?.();
}
