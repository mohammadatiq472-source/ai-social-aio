#!/usr/bin/env node
/**
 * 世界 Agent 网关（交接 §3 P0「传输层」）。
 *
 * 它解决的问题只有一句话：**浏览器里的世界能被外面的 Agent 指挥**。
 * 前后两端都已经写好了，中间这条线不存在——AIO 的 `src/mcp/world-tools.mjs`
 * 一直在向 `http://127.0.0.1:3100/agents/*` 发 REST，而那个端口上跑的是
 * 旧 Hyperfy 的 `aio-world/scripts/agent-gateway.mjs`（已降级为只读参照）。
 *
 * ───────────────────── 四个刻意的决定 ─────────────────────
 *
 * 1. **命令通道用 JSON，而不是 `net/protocol.ts` 的二进制。**
 *    交接单 §3 写的是「复用 encodeHello/decodeInput/encodeSnapshot，不要另造协议」。
 *    读完那份协议后这条要打一个折：`protocol.ts` 定义的是**第一人称多人**——
 *    `InputMsg` 里装的是 `moveX/moveZ/jump/look`（每 30Hz 一股**连续摇杆量**），
 *    `SnapshotMsg` 是**渲染用**的 20Hz 位姿广播。而 Agent 侧发的是**离散语义意图**
 *    （`{t:'move',to}` / `{t:'emote'}` / `{t:'say'}`），一条意图要等一条回执，
 *    两者不是同一种东西：把意图塞进 InputMsg 没有字段可放，把回执塞进 SnapshotMsg
 *    会被下一帧快照覆盖。
 *    所以这里走交接单 §9.1 自己留的那个口子——**「命令/回执子集」**，JSON 文本帧。
 *    `protocol.ts` 一个字节都没动：它仍然是 v0.2 多人位姿协议的唯一定义，
 *    将来多人上线时这条命令通道和它并存（命令管意图，快照管渲染）。
 *
 * 2. **零依赖，手写最小 WebSocket 服务端。**
 *    `world/` 是独立仓库，`package.json` 里没有 `ws`；为了一个脚本加依赖会带来
 *    `npm i` 这一步（离线环境装不上就没法验收）。而服务端只需要接受升级握手、
 *    收带掩码的帧、发不带掩码的文本帧、回 pong——约 150 行，边界清楚。
 *    **风险与对冲**：手写帧编解码最容易在「分片 / 64 位长度 / 掩码」上出岔子，
 *    所以 `scripts/verify/verify-world-gateway.mjs` 用的是 **Node 内置的
 *    `WebSocket` 客户端**（v22 起全局可用）去打这个服务端——两个独立实现互相对照，
 *    而不是自己测自己。
 *
 * 3. **单桥接（一个浏览器世界），不是多进程房间。**
 *    v0.1 是「单机世界 + Agent 操控」：只有一个浏览器页面在跑这个城市。
 *    网关维护 `worldBridge`（当前连着的那一个 WS），新连接**顶掉旧连接**
 *    （浏览器刷新后旧 socket 常常还挂着半开，不顶掉会双写命令）。
 *    多人房间（多桥接 + 广播）留到 v0.2，那时由 `protocol.ts` 承担。
 *
 * 4. **会话表跨桥接存活，但每一条 REST 先查「桥接在不在」。**
 *    浏览器一关，Agent 名下的 actor 就没了，可是从 AIO 的视角 Agent 并没有
 *    退场（它没收到 leave）——所以**不**清会话，否则 Agent 再调 `world_look`
 *    会拿到 404「你还没进世界」，而它明明进过，这是最难查的一类误导。
 *    正确顺序：先桥接 → 503 `world_unavailable`（世界页面不在）；
 *    桥接在 → 再查会话 → 404 `not_in_world`（世界在，但这个 Agent 不在里面）。
 *
 * ───────────────────── 线上契约 ─────────────────────
 *
 * 面向上游（AIO 的 world_* 工具，Bearer 鉴权）：
 *   GET  /healthz
 *   POST /agents/enter   {agentId,name,x?,z?} → {entityId,name,position,places}
 *   GET  /agents/look    ?agentId=            → {self{...moving},places,actors}
 *   GET  /agents/state   ?agentId=            → {position,zone,time,weather,facing,nearbyBuildings,…}
 *   GET  /agents/events  ?agentId=&since=     → {seq,events:[{seq,kind,…}],next_since}   ← 增量事件
 *   POST /agents/goto    {agentId,x,z}        → {target}
 *   POST /agents/stop    {agentId,move_id}    → {stopped,move_id}
 *   POST /agents/say     {agentId,text}       → {}
 *   POST /agents/emote   {agentId,name}       → {visual}
 *   GET  /agents/snapshot?agentId=&view=map   → {svg,width,height,tick}
 *   GET  /agents/snapshot?agentId=&view=agent_eye
 *                                       → {image,mime:'image/png',width,height,tick}
 *                                        （只回图和尺寸；绝不回 actor 坐标/路线/目标）
 *   POST /agents/leave   {agentId}            → {}
 *
 * 面向下游（浏览器世界，`/bridge?token=…`，JSON 文本帧）：
 *   W→G  {"t":"hello","proto":1,"world":"...","actors":[{id,name}]}
 *   G→W  {"t":"cmd","id":"c1","op":"enter","args":{…}}
 *   W→G  {"t":"ack","id":"c1","ok":true,"data":{…}}
 *        {"t":"ack","id":"c1","ok":false,"reason":"no_path","message":"…"}
 *   G→W  {"t":"ping","t0":<ms>}   W→G {"t":"pong","t0":<ms>}   （心跳，1Hz）
 *
 * `hello.actors` 的**缺席**和**空数组**含义不同（这条踩过坑）：缺席 = 世界没报，
 * 网关不据此清算会话；`[]` = 世界明确说"场上没人"，网关据此清算所有陈旧会话。
 * `enter` 的回执**必须**带 `entityId`，否则网关当场回 `protocol_error`——没有它，
 * 重连时就没有任何依据判断"这个世界里还有没有这个 Agent"，会话会变成清不掉的幽灵。
 *
 * 失败原因统一 `reason`：`world_unavailable | agent_eye_unavailable | timeout | not_in_world |
 * unknown_act | missing_clip | not_grounded | busy | out_of_range | no_path |
 * rate_limited | bad_request | forbidden | protocol_error`。
 *
 * 用法：
 *   node world/scripts/agent-gateway.mjs                 # 默认 :3100
 *   PORT=3101 GW_TOKEN=xxx node world/scripts/agent-gateway.mjs
 * 环境变量：PORT(3100) / HOST(127.0.0.1) / GW_TOKEN(dev-gateway-token) /
 *          CMD_TIMEOUT_MS(8000) / BRIDGE_IDLE_MS(30000)
 *
 * 审计纪律（与 AIO 日志一致）：只记 `{agentId, op, reason, latencyMs}`。
 * **绝不记 `say` 的正文**，也不记 token。
 */

import http from 'node:http';
import { createDiningGateway } from './dining-agent-gateway.mjs';
import { verifyDiningHost } from './dining-host-ticket.mjs';
import { createDiningSharedGateway } from './dining-shared-room.mjs';
import crypto from 'node:crypto';

// ───────────────────────────── 配置 ─────────────────────────────

const PORT = Number(process.env.PORT || 3100);
const HOST = process.env.HOST || '127.0.0.1';
const TOKEN = process.env.GW_TOKEN || 'dev-gateway-token';
const NPC_TOKEN = process.env.WORLD_NPC_TOKEN;
const requestedDiningToken = process.env.WORLD_DINING_BRIDGE_TOKEN;
const diningBridgeToken = requestedDiningToken && requestedDiningToken !== TOKEN && requestedDiningToken !== NPC_TOKEN
  ? requestedDiningToken : null;
const requestedDiningSecret = process.env.WORLD_DINING_HOST_SECRET;
const diningHostSecret = requestedDiningSecret && requestedDiningSecret.length >= 32
  && ![TOKEN, NPC_TOKEN, diningBridgeToken].includes(requestedDiningSecret) ? requestedDiningSecret : null;
const dining = createDiningGateway();
const sharedDining = createDiningSharedGateway();
const CMD_TIMEOUT_MS = Number(process.env.CMD_TIMEOUT_MS || 8000);
/** 桥接空闲多久算掉线（世界页面 1Hz 心跳；30s 没动静就是挂了/被冻结了）。 */
const BRIDGE_IDLE_MS = Number(process.env.BRIDGE_IDLE_MS || 30000);
const PROTO_VERSION = 1;
/** 单帧上限：快照 SVG 会到几十 KB，1MB 足够且能挡住内存滥用。 */
const MAX_FRAME_BYTES = 1024 * 1024;

// ───────────────────────────── 最小 WebSocket 服务端 ─────────────────────────────
// 只实现世界页面这一侧需要的东西：升级握手 / 文本帧 / ping-pong / close。
// 不做：扩展协商（不声明 permessage-deflate）、二进制帧（命令都是 JSON）。

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

/** 服务器→客户端：不带掩码（RFC 6455 规定服务端禁止掩码）。 */
function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  return Buffer.concat([header, payload]);
}

/**
 * 增量帧解析器。
 *
 * 为什么写成状态机而不是「等一帧到齐再解」：TCP 不保证一次 `data` 事件里是
 * 整帧——快照帧可能跨 3 个事件，两个小命令也可能挤在一个事件里。写成一帧一帧
 * 往外吐的 push 循环，两种情况都是一个代码路径。
 *
 * `onFatal(code, why)` 里必须 close，否则半解析状态会一直留着。
 */
class FrameParser {
  constructor({ onText, onControl, onFatal }) {
    this.buf = Buffer.alloc(0);
    this.onText = onText;
    this.onControl = onControl;
    this.onFatal = onFatal;
    /** 分片续传：首帧的 opcode + 已累积的负载。 */
    this.fragOp = 0;
    this.fragParts = [];
    this.fragBytes = 0;
    this.dead = false;
  }

  push(chunk) {
    if (this.dead) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    try {
      while (this._step()) { /* 一次事件里可能有多帧 */ }
    } catch (err) {
      this._fatal(1002, `frame parse: ${err?.message || err}`);
    }
  }

  /** 解出一帧返回 true（继续循环），数据不够返回 false。 */
  _step() {
    const buf = this.buf;
    if (buf.length < 2) return false;

    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const rsv = b0 & 0x70;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let off = 2;

    if (rsv !== 0) return this._fatal(1002, 'rsv bits set (no extensions negotiated)');
    // 客户端→服务端必须掩码（RFC 6455 §5.1），否则是坏包/被代理改写。
    if (!masked) return this._fatal(1002, 'client frame is not masked');

    if (len === 126) {
      if (buf.length < 4) return false;
      len = buf.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (buf.length < 10) return false;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(MAX_FRAME_BYTES)) return this._fatal(1009, 'frame too large');
      len = Number(big);
      off = 10;
    }

    if (len > MAX_FRAME_BYTES) return this._fatal(1009, 'frame too large');
    if (buf.length < off + 4 + len) return false;

    const mask = buf.subarray(off, off + 4);
    off += 4;
    const payload = Buffer.from(buf.subarray(off, off + len));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.buf = buf.subarray(off + len);
    this._dispatch(fin, opcode, payload);
    return true;
  }

  _dispatch(fin, opcode, payload) {
    // 控制帧（close/ping/pong）不参与分片，且负载 ≤125。
    if (opcode === OP.CLOSE || opcode === OP.PING || opcode === OP.PONG) {
      if (!fin) return this._fatal(1002, 'fragmented control frame');
      if (payload.length > 125) return this._fatal(1002, 'control frame too large');
      this.onControl(opcode, payload);
      return;
    }

    if (opcode === OP.CONT) {
      if (!this.fragOp) return this._fatal(1002, 'continuation without start');
      this.fragParts.push(payload);
      this.fragBytes += payload.length;
      if (this.fragBytes > MAX_FRAME_BYTES) return this._fatal(1009, 'fragmented message too large');
      if (!fin) return;
      const full = Buffer.concat(this.fragParts);
      const startOp = this.fragOp;
      this.fragOp = 0;
      this.fragParts = [];
      this.fragBytes = 0;
      if (startOp === OP.TEXT) this.onText(full.toString('utf8'));
      return; // 二进制帧：命令通道不认，静默丢弃（不崩）
    }

    if (opcode === OP.TEXT || opcode === OP.BINARY) {
      if (this.fragOp) return this._fatal(1002, 'new data frame inside fragmented message');
      if (!fin) {
        this.fragOp = opcode;
        this.fragParts = [payload];
        this.fragBytes = payload.length;
        return;
      }
      if (opcode === OP.TEXT) this.onText(payload.toString('utf8'));
      return;
    }

    return this._fatal(1002, `unknown opcode 0x${opcode.toString(16)}`);
  }

  _fatal(code, why) {
    if (this.dead) return false;
    this.dead = true;
    this.onFatal(code, why);
    return false;
  }
}

/** 一条已升级的连接：发文本、发 close、心跳。 */
class BridgeSocket {
  constructor(socket, req) {
    this.socket = socket;
    this.remote = req.socket.remoteAddress;
    this.alive = true;
    this.connectedAt = Date.now();
    this.lastSeenAt = Date.now();
    this.parser = new FrameParser({
      onText: (text) => this._onText(text),
      onControl: (opcode, payload) => this._onControl(opcode, payload),
      onFatal: (code, why) => {
        this.log('frame_error', { why });
        this.close(code);
      },
    });
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      this.lastSeenAt = Date.now();
      this.parser.push(chunk);
    });
    socket.on('error', () => this.close(1006));
    socket.on('close', () => this.close(1006));
    socket.on('end', () => this.close(1000));
  }

  static handshake(req) {
    const key = req.headers['sec-websocket-key'];
    const version = req.headers['sec-websocket-version'];
    if (!key || version !== '13') return null;
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    return [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
    ];
  }

  send(obj) {
    if (!this.alive || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(OP.TEXT, Buffer.from(JSON.stringify(obj), 'utf8')));
      return true;
    } catch {
      return false;
    }
  }

  get bufferedAmount() {
    return this.socket.writableLength;
  }

  close(code = 1000) {
    if (!this.alive) return;
    this.alive = false;
    try {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      this.socket.write(encodeFrame(OP.CLOSE, payload));
    } catch { /* 已断 */ }
    try { this.socket.end(); } catch { /* 已断 */ }
    this.onClose?.();
  }

  _onControl(opcode, payload) {
    if (opcode === OP.CLOSE) {
      this.close(1000);
      return;
    }
    if (opcode === OP.PING) {
      // 客户端主动 ping：原样回 pong（RFC §5.5.3）。
      try { this.socket.write(encodeFrame(OP.PONG, payload)); } catch { /* 已断 */ }
      return;
    }
    // pong：桥接心跳由网关单向发起（见 heartbeat），这里只更新时间戳。
    this.lastSeenAt = Date.now();
  }

  _onText(text) {
    this.onText?.(text);
  }

  log(event, fields = {}) {
    // 只记结构化字段，不记正文/令牌。
    console.log(JSON.stringify({ at: new Date().toISOString(), evt: event, ...fields }));
  }
}

// ───────────────────────────── 会话与桥接状态 ─────────────────────────────

/**
 * 当前连着的那个浏览器世界。`null` = 没有世界页面在跑。
 * @type {null | { sock: BridgeSocket, world: string, actors: Array<{id:string,name:string}>, since: number }}
 */
let worldBridge = null;

/** 命令 id → 等待中的回执。 */
const pending = new Map();
let cmdSeq = 0;

/**
 * 进入过世界的 Agent。
 * `agentId → { entityId, name, enteredAt, lastSeenAt }`。
 * 刻意跨桥接存活（见文件头第 4 条）。
 */
const sessions = new Map();

/** 简易限频：`${agentId}:${op}` → 时间戳数组。 */
const rateBuckets = new Map();
const RATE_LIMITS = {
  goto: { max: 3, windowMs: 10_000 },
  stop: { max: 6, windowMs: 10_000 },
  emote: { max: 4, windowMs: 5_000 },
  // act 是批量动作：一次能提交 5 个，所以给得比 emote 紧（否则 4×5=20 个动作/5s 会塞满队列）。
  act: { max: 2, windowMs: 5_000 },
  say: { max: 6, windowMs: 10_000 },
  // 语音和 say 同档：都是"发出去就完事"的一次性动作，成本相当。
  voice: { max: 6, windowMs: 10_000 },
  enter: { max: 6, windowMs: 60_000 },
  // look 是 Agent 的"感知"通道，决策循环每一步都要读，所以给得宽；
  // 但也不能真无限：一个不 sleep 的轮询会每分钟打几千次。
  look: { max: 20, windowMs: 10_000 },
  // snapshot 每条是一张完整 SVG（几十 KB）→ 限量既省带宽也省上游 sharp 的 CPU。
  // `leave` 刻意**不在**表里：退场是清理动作，任何限流都会让幽灵 actor 留在场上。
  snapshot: { max: 12, windowMs: 60_000 },
  // state 比 look 重（要算楼体轮廓距离、拼动作清单），但比 snapshot 轻；
  // 12 次/分钟够"进场读一次 + 换区域再读"，也挡得住死循环轮询。
  state: { max: 12, windowMs: 60_000 },
  // events 是增量拉取：给得比 look 宽（Agent 每轮决策都可能拉一次），
  // 但也不能无限——30 次/10s 足够"每条消息后拉一次"，也挡住死循环。
  events: { max: 30, windowMs: 10_000 },
};

function checkRate(agentId, op) {
  const lim = RATE_LIMITS[op];
  if (!lim) return null;
  const key = `${agentId}:${op}`;
  const now = Date.now();
  const arr = (rateBuckets.get(key) || []).filter((t) => now - t < lim.windowMs);
  if (arr.length >= lim.max) {
    return { retryAfterMs: arr[0] + lim.windowMs - now };
  }
  arr.push(now);
  rateBuckets.set(key, arr);
  return null;
}

/** 审计日志：只有 agentId/op/reason/latency，**没有正文**。 */
function audit(agentId, op, reason, startedAt, extra = {}) {
  console.log(JSON.stringify({
    at: new Date().toISOString(),
    evt: 'agent_cmd',
    agentId: agentId ? String(agentId).slice(0, 64) : null,
    op,
    reason: reason ?? null,
    latencyMs: Date.now() - startedAt,
    ...extra,
  }));
}

/**
 * 向世界发一条命令并等回执。
 * 桥接不在 → 立刻 `world_unavailable`（不排队：世界页面关了，排队只会积压僵尸命令）。
 */
function sendCommand(op, args, timeoutMs = CMD_TIMEOUT_MS) {
  if (!worldBridge || !worldBridge.sock.alive) {
    return Promise.resolve({ ok: false, reason: 'world_unavailable', message: '世界页面未连接（先在浏览器打开世界）' });
  }
  const id = `c${++cmdSeq}`;
  const sock = worldBridge.sock;
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      pending.delete(id);
      resolve({ ok: false, reason: 'timeout', message: `世界在 ${timeoutMs}ms 内没有回执` });
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, {
      resolve: (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pending.delete(id);
        resolve(v);
      },
    });
    if (!sock.send({ t: 'cmd', id, op, args })) {
      pending.get(id)?.resolve({ ok: false, reason: 'world_unavailable', message: '命令写入失败（桥接已断）' });
    }
  });
}

/** 桥接断线：把所有在飞命令判失败，别让上游等到超时。 */
function failAllPending(reason, message) {
  for (const [, p] of pending) p.resolve({ ok: false, reason, message });
  pending.clear();
}

function dropBridge(why) {
  const old = worldBridge;
  worldBridge = null;
  failAllPending('world_unavailable', `世界断开（${why}）`);
  if (old) old.sock.log('world_disconnected', { why, world: old.world });
}

/** 处理桥接发来的 JSON（坏 JSON 不崩、只记一条）。 */
function onBridgeMessage(text) {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    worldBridge?.sock.log('bad_json', { bytes: text.length });
    return;
  }
  if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') {
    worldBridge?.sock.log('bad_shape', {});
    return;
  }
  if (msg.t === 'hello') {
    // `actors` 的**缺席**与**空数组**是两件事，不能混：
    //   · 缺席/不是数组 → 世界只是没报（老版本/半实现），我们对场内演员一无所知，
    //     此时**不能**清算会话，否则重连一次就把所有 Agent 踢掉。
    //   · `actors: []` → 世界明确说"我场里一个人都没有"，这是权威信息，必须清算。
    // 曾经两者都走 `actors.length > 0` 的判据，结果是"重连后 agents.count 永远降不下来"，
    // 而网关还在为一个世界已经不存在的 actor 转发 look（验收脚本里复现过）。
    const actorsKnown = Array.isArray(msg.actors);
    const actors = actorsKnown ? msg.actors.filter((a) => a && typeof a.id === 'string') : [];
    worldBridge.world = typeof msg.world === 'string' ? msg.world.slice(0, 64) : 'unknown';
    worldBridge.actors = actors;
    worldBridge.since = Date.now();
    if (actorsKnown) {
      // 桥接重连后核对会话：世界那边已经没有的 actor → 会话作废
      //（否则 look 会被转给一个不存在的 actor，报 404 也报不到点子上）。
      const alive = new Set(actors.map((a) => a.id));
      for (const [agentId, s] of sessions) {
        if (!s.entityId || !alive.has(s.entityId)) {
          sessions.delete(agentId);
          worldBridge.sock.log('session_dropped', { agentId, entityId: s.entityId });
        }
      }
    }
    worldBridge.sock.log('world_hello', { world: worldBridge.world, proto: msg.proto ?? null, actors: actors.length, actorsKnown });
    return;
  }
  if (msg.t === 'pong') {
    worldBridge.sock.lastSeenAt = Date.now();
    return;
  }
  if (msg.t === 'ack') {
    const p = pending.get(String(msg.id));
    if (!p) return; // 迟到的回执（已超时判失败）——丢掉，别当成新命令
    if (msg.ok === true) {
      p.resolve({ ok: true, data: msg.data && typeof msg.data === 'object' ? msg.data : {} });
    } else {
      p.resolve({
        ok: false,
        reason: typeof msg.reason === 'string' && msg.reason ? msg.reason.slice(0, 48) : 'unknown',
        message: typeof msg.message === 'string' ? msg.message.slice(0, 160) : undefined,
        extra: msg.extra && typeof msg.extra === 'object' ? msg.extra : undefined,
      });
    }
    return;
  }
  if (msg.t === 'evt') {
    onWorldEvent(msg);
    return;
  }
  worldBridge?.sock.log('unknown_msg_type', { t: msg.t.slice(0, 24) });
}

// ───────────────────── 下行事件收件箱（2026-12-02）─────────────────────
//
// 为什么是"收件箱 + 拉取"而不是真推送：AIO 侧的 MCP 工具是**请求-响应**模型
// （模型在用户客户端，只有调工具时才拿得到数据），没有长连接可以推。
// 但"增量事件队列"和"轮询全量状态"有本质区别：
//   · 轮询 look：每次读一份完整状态，Agent 要自己 diff 才知道"有新消息"；
//   · 事件队列：只读**上次之后新增的**，天然不丢、不重、不用 diff。
// 这才是"push 语义"在拉模型下的正确形态。

/** 每个 agentId 的事件队列。`seq` 单调递增，Agent 用 `since` 拉增量。 */
const eventBoxes = new Map(); // agentId -> { seq, items: [{seq, at, ...evt}] }
/** 单 Agent 事件队列上限：满了丢最旧的（事件是"最近发生了什么"，不是审计日志）。 */
const EVENT_BOX_MAX = 64;
/** "附近"的判定半径（米）。超出这个距离的 Agent 收不到 `heard`。 */
const HEARD_RADIUS = 12;

function eventBox(agentId) {
  let box = eventBoxes.get(agentId);
  if (!box) {
    box = { seq: 0, items: [] };
    eventBoxes.set(agentId, box);
  }
  return box;
}

function pushEvent(agentId, evt) {
  const box = eventBox(agentId);
  box.seq += 1;
  box.items.push({ seq: box.seq, at: Date.now(), ...evt });
  if (box.items.length > EVENT_BOX_MAX) box.items.splice(0, box.items.length - EVENT_BOX_MAX);
}

/**
 * 世界推上来一条事件 → 分发给相关 Agent。
 *
 * `heard`：按桥接给的 `nearby` 距离表筛"≤ HEARD_RADIUS"，只推给附近的。
 * `intent_done`：只推给**发起这条意图的那个 Agent**（按 entityId 反查 agentId）。
 */
function onWorldEvent(msg) {
  if (msg.kind === 'heard') {
    const nearby = Array.isArray(msg.nearby) ? msg.nearby : [];
    let delivered = 0;
    for (const n of nearby) {
      if (!n || typeof n.id !== 'string') continue;
      if (!(typeof n.dist === 'number' && n.dist <= HEARD_RADIUS)) continue;
      // entityId → agentId（会话表反查）
      const agentId = agentIdOfEntity(n.id);
      if (!agentId) continue;
      pushEvent(agentId, {
        kind: 'heard',
        from: typeof msg.from === 'string' ? msg.from.slice(0, 64) : '',
        fromName: typeof msg.fromName === 'string' ? msg.fromName.slice(0, 64) : '',
        text: typeof msg.text === 'string' ? msg.text.slice(0, 200) : '',
        via: msg.via === 'voice' ? 'voice' : 'say',
        dist: Math.round(n.dist * 100) / 100,
      });
      delivered += 1;
    }
    worldBridge?.sock.log('evt_heard', { from: msg.from, delivered, nearby: nearby.length });
    return;
  }
  if (msg.kind === 'route_replanned') {
    const agentId = agentIdOfEntity(msg.actor);
    if (!agentId || typeof msg.move_id !== 'string' || !Number.isSafeInteger(msg.waypoints) || msg.waypoints < 1) return;
    pushEvent(agentId, { kind: 'route_replanned', move_id: msg.move_id.slice(0, 64), waypoints: msg.waypoints });
    return;
  }
  if (msg.kind === 'intent_done') {
    const agentId = agentIdOfEntity(msg.actor);
    if (!agentId) return;
    pushEvent(agentId, {
      kind: 'intent_done',
      intent: typeof msg.intent === 'string' ? msg.intent.slice(0, 24) : 'unknown',
      ok: msg.ok === true,
      ...(typeof msg.move_id === 'string' ? { move_id: msg.move_id.slice(0, 64) } : {}),
      ...(typeof msg.reason === 'string' ? { reason: msg.reason.slice(0, 48) } : {}),
    });
    worldBridge?.sock.log('evt_intent_done', { actor: msg.actor, ok: msg.ok === true });
    return;
  }
  worldBridge?.sock.log('evt_unknown_kind', { kind: String(msg.kind).slice(0, 24) });
}

/** entityId → agentId（会话表反查；会话表是 agentId→{entityId}，这里反向扫）。 */
function agentIdOfEntity(entityId) {
  if (typeof entityId !== 'string') return null;
  for (const [agentId, s] of sessions) {
    if (s.entityId === entityId) return agentId;
  }
  return null;
}

// ───────────────────────────── HTTP 面 ─────────────────────────────

const STATUS_BY_REASON = {
  world_unavailable: 503,
  agent_eye_unavailable: 503,
  timeout: 504,
  not_in_world: 404,
  rate_limited: 429,
  move_mismatch: 409,
  bad_request: 400,
  forbidden: 401,
  protocol_error: 400,
  npc_not_found: 404,
  npc_exists: 409,
  npc_limit: 409,
};

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (c) => {
      bytes += c.length;
      if (bytes > 256 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        const v = JSON.parse(raw);
        resolve(v && typeof v === 'object' ? v : {});
      } catch {
        reject(new Error('bad json'));
      }
    });
    req.on('error', reject);
  });
}

function authorized(req, token = TOKEN) {
  const h = req.headers['authorization'] || '';
  if (!h.startsWith('Bearer ')) return false;
  const got = h.slice(7);
  // 定长比较：token 泄露会连带把计时侧信道也送出去，这里避免。
  const a = Buffer.from(got);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handleNpc(req, res, url, op) {
  const startedAt = Date.now();
  const list = op === 'list';
  let body;
  try {
    body = list ? {} : await readBody(req);
  } catch {
    return fail(res, null, 'npc_' + op, startedAt, { reason: 'bad_request' });
  }
  const agentId = list ? url.searchParams.get('agentId') : body.agentId;
  if (typeof agentId !== 'string' || !agentId.trim() || agentId.length > 64) {
    return fail(res, null, 'npc_' + op, startedAt, { reason: 'bad_request' });
  }
  const result = await sendCommand('npc_' + op, { ...body, agentId });
  if (!result.ok) {
    if (result.reason === 'busy') {
      audit(agentId, 'npc_' + op, 'busy', startedAt, { status: 409 });
      const remaining = result.extra?.remaining_ms;
      return json(res, 409, { ok: false, reason: 'busy', error: 'busy',
        remaining_ms: Number.isFinite(remaining) ? Math.max(0, remaining) : 0 });
    }
    return fail(res, agentId, 'npc_' + op, startedAt, result);
  }
  audit(agentId, 'npc_' + op, 'ok', startedAt);
  return json(res, 200, result.data);
}

/** 把一条下游失败映射成 HTTP 状态 + 统一 body。 */
function fail(res, agentId, op, startedAt, r) {
  const status = STATUS_BY_REASON[r.reason] ?? 400;
  audit(agentId, op, r.reason, startedAt, status >= 400 ? { status } : {});
  return json(res, status, {
    ok: false,
    reason: r.reason,
    error: r.reason,      // AIO 客户端读的是 `error`
    message: r.message,
    ...(r.extra ? { extra: r.extra } : {}),
  });
}

async function handleAgents(req, res, url, op) {
  const startedAt = Date.now();
  let agentId = null;

  if (req.method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return fail(res, null, op, startedAt, { reason: 'bad_request', message: String(err?.message || err) });
    }
    agentId = typeof body.agentId === 'string' || typeof body.agentId === 'number' ? String(body.agentId) : null;
    if (!agentId) {
      return fail(res, null, op, startedAt, { reason: 'bad_request', message: 'agentId 必填' });
    }
    // 桥接优先：世界页面不在就 503，不要用「不在世界」去糊弄（见文件头第 4 条）。
    if (!worldBridge || !worldBridge.sock.alive) {
      return fail(res, agentId, op, startedAt, { reason: 'world_unavailable', message: '世界页面未连接（先在浏览器打开世界）' });
    }

    // 先校验参数、再扣配额。反过来的话，一个反复发 NaN 坐标的坏客户端
    // 会把配额吃干净，然后正经命令被动 429 —— 上限被"没生效的请求"占满。
    const args = { agentId };
    if (op === 'enter') {
      args.name = typeof body.name === 'string' ? body.name.slice(0, 24) : 'Agent';
      if (Number.isFinite(+body.x)) args.x = +body.x;
      if (Number.isFinite(+body.z)) args.z = +body.z;
    } else if (op === 'stop') {
      if (typeof body.move_id !== 'string' || !/^[A-Za-z0-9:_-]{1,64}$/.test(body.move_id)) {
        return fail(res, agentId, op, startedAt, { reason: 'bad_request', message: 'stop 需要有效的 move_id' });
      }
      args.move_id = body.move_id;
    } else if (op === 'goto') {
      // 2026-12-02：`landmarkId` 优先（语义目标），否则必须给有限 x/z。
      const landmarkId = typeof body.landmarkId === 'string' ? body.landmarkId.trim() : '';
      if (landmarkId) {
        if (landmarkId.startsWith('explore:') && ('x' in body || 'z' in body)) {
          return fail(res, agentId, op, startedAt, { reason: 'bad_request', message: '漫游候选不能和坐标一起提交' });
        }
        args.landmarkId = landmarkId.slice(0, 64);
      } else {
        if (!Number.isFinite(+body.x) || !Number.isFinite(+body.z)) {
          return fail(res, agentId, op, startedAt, { reason: 'bad_request', message: 'goto 需要 landmarkId，或有限的 x/z' });
        }
        args.x = +body.x;
        args.z = +body.z;
      }
    } else if (op === 'say') {
      const text = typeof body.text === 'string' ? body.text.trim().slice(0, 200) : '';
      if (!text) return fail(res, agentId, op, startedAt, { reason: 'bad_request', message: 'text 必填（≤200 字）' });
      args.text = text;
    } else if (op === 'voice') {
      // 只收 https：与 world.voice() / agent-bridge 同一条纪律（二进制不进 events，
      // 也不许把 javascript:/data: 从 Agent 可控输入带进渲染层）。
      const url = typeof body.url === 'string' ? body.url.trim() : '';
      if (!url) return fail(res, agentId, op, startedAt, { reason: 'bad_request', message: 'url 必填（https 直链）' });
      if (!/^https:\/\//i.test(url)) {
        return fail(res, agentId, op, startedAt, { reason: 'bad_request', message: 'url 必须是 https 直链' });
      }
      args.url = url.slice(0, 2048);
      if (typeof body.text === 'string' && body.text.trim()) args.text = body.text.trim().slice(0, 200);
      if (Number.isFinite(+body.ms) && +body.ms > 0) args.ms = +body.ms;
    } else if (op === 'act') {
      // P2 批量动作（2026-12-02）：`acts` 是一串语义动作名。
      // 这里只做形状校验（非空数组、元素是字符串、长度上限），
      // 动作名是否合法由世界的 emote 白名单决定（网关不认识 clip）。
      const raw = body.acts;
      if (!Array.isArray(raw) || raw.length === 0) {
        return fail(res, agentId, op, startedAt, { reason: 'bad_request', message: 'acts 必须是非空数组' });
      }
      if (raw.length > 5) {
        return fail(res, agentId, op, startedAt, { reason: 'bad_request', message: 'acts 最多 5 个' });
      }
      const acts = raw.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 32));
      if (acts.length !== raw.length) {
        return fail(res, agentId, op, startedAt, { reason: 'bad_request', message: 'acts 里每一项都必须是非空字符串' });
      }
      args.acts = acts;
    } else if (op === 'emote') {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) return fail(res, agentId, op, startedAt, { reason: 'bad_request', message: 'name 必填' });
      args.name = name.slice(0, 32);
    }

    const limited = checkRate(agentId, op);
    if (limited) {
      res.setHeader?.('retry-after', String(Math.ceil(limited.retryAfterMs / 1000)));
      return fail(res, agentId, op, startedAt, { reason: 'rate_limited', message: `太快了，${Math.ceil(limited.retryAfterMs / 1000)}s 后重试` });
    }

    const r = await sendCommand(op, args);
    if (!r.ok) {
      if (r.reason === 'not_in_world') sessions.delete(agentId);
      return fail(res, agentId, op, startedAt, r);
    }
    const data = r.data || {};
    if (op === 'enter') {
      // 没有 entityId 就没法在重连时核对"这个世界里还有没有它"，
      // 会话会变成一条永远清不掉的幽灵记录。宁可当场失败（这是世界侧的实现错误）。
      const entityId = typeof data.entityId === 'string' ? data.entityId
        : (typeof data.entity_id === 'string' ? data.entity_id : null);
      if (!entityId) {
        return fail(res, agentId, op, startedAt, {
          reason: 'protocol_error',
          message: '世界回执缺少 entityId，无法建立会话',
        });
      }
      sessions.set(agentId, {
        entityId,
        name: args.name,
        enteredAt: startedAt,
        lastSeenAt: Date.now(),
      });
    }
    if (op === 'leave') {
      sessions.delete(agentId);
      // 事件队列一起清：退场后不该再攒"附近有人说话"（否则下次进场会读到一堆旧噪音）。
      eventBoxes.delete(agentId);
    }
    const s = sessions.get(agentId);
    if (s) s.lastSeenAt = Date.now();
    audit(agentId, op, null, startedAt);
    return json(res, 200, { ok: true, ...data });
  }

  // GET：look / state / events / snapshot
  agentId = typeof url.searchParams.get('agentId') === 'string' ? url.searchParams.get('agentId') : null;
  if (!agentId) return fail(res, null, op, startedAt, { reason: 'bad_request', message: 'agentId 必填' });

  // `events` 是**纯本地队列**，不需要世界在线——世界断了，之前攒的事件仍然该能拉走
  // （否则"世界崩了"会连带把"它崩之前说过什么"一起吞掉）。
  if (op === 'events') {
    const limitedEv = checkRate(agentId, 'events');
    if (limitedEv) {
      res.setHeader?.('retry-after', String(Math.ceil(limitedEv.retryAfterMs / 1000)));
      return fail(res, agentId, op, startedAt, { reason: 'rate_limited', message: `太快了，${Math.ceil(limitedEv.retryAfterMs / 1000)}s 后重试` });
    }
    const sinceRaw = url.searchParams.get('since');
    const since = Number.isFinite(+sinceRaw) ? Math.max(0, Math.floor(+sinceRaw)) : 0;
    const box = eventBox(agentId);
    const items = box.items.filter((e) => e.seq > since);
    audit(agentId, op, null, startedAt, { since, returned: items.length });
    return json(res, 200, { ok: true, seq: box.seq, events: items, next_since: box.seq });
  }

  if (!worldBridge || !worldBridge.sock.alive) {
    return fail(res, agentId, op, startedAt, { reason: 'world_unavailable', message: '世界页面未连接（先在浏览器打开世界）' });
  }
  const limitedGet = checkRate(agentId, op);
  if (limitedGet) {
    res.setHeader?.('retry-after', String(Math.ceil(limitedGet.retryAfterMs / 1000)));
    return fail(res, agentId, op, startedAt, { reason: 'rate_limited', message: `太快了，${Math.ceil(limitedGet.retryAfterMs / 1000)}s 后重试` });
  }
  const requestedEyeView = op === 'snapshot' && url.searchParams.get('view') === 'agent_eye';
  if (op === 'snapshot' && url.searchParams.has('view')
    && url.searchParams.get('view') !== 'map' && url.searchParams.get('view') !== 'agent_eye') {
    return fail(res, agentId, op, startedAt, { reason: 'bad_request', message: 'view 只支持 map 或 agent_eye' });
  }
  const r = await sendCommand(op, {
    agentId,
    ...(op === 'look' && url.searchParams.get('explore') === 'true' ? { explore: true } : {}),
    ...(requestedEyeView ? { view: 'agent_eye' } : {}),
  });
  if (!r.ok) {
    if (r.reason === 'not_in_world') sessions.delete(agentId);
    return fail(res, agentId, op, startedAt, r);
  }
  if (requestedEyeView) {
    const data = r.data || {};
    const width = Number(data.width);
    const height = Number(data.height);
    const tick = Number(data.tick);
    const imageLength = typeof data.image === 'string' ? data.image.length : 0;
    if (data.mime !== 'image/png' || typeof data.image !== 'string' || !data.image
      || !Number.isInteger(width) || width <= 0 || width > 512
      || !Number.isInteger(height) || height <= 0 || height > 384
      || !['南', '东南', '东', '东北', '北', '西北', '西', '西南'].includes(data.facing)
      || !Number.isSafeInteger(tick) || tick <= 0 || imageLength > 768 * 1024) {
      return fail(res, agentId, op, startedAt, {
        reason: 'agent_eye_unavailable',
        message: '第一视角回执形状或大小无效',
      });
    }
    audit(agentId, op, null, startedAt, { view: 'agent_eye' });
    return json(res, 200, {
      ok: true,
      image: data.image,
      facing: data.facing,
      mime: 'image/png',
      width,
      height,
      tick,
    });
  }
  const s = sessions.get(agentId);
  if (s) s.lastSeenAt = Date.now();
  audit(agentId, op, null, startedAt);
  return json(res, 200, { ok: true, ...(r.data || {}) });
}

/**
 * 从请求里取 pathname/searchParams，**不信任 `Host`**。
 *
 * 为什么不能 `new URL(req.url, 'http://' + req.headers.host)`：`Host` 是客户端
 * 完全可控的字符串，`Host: bad host`（带空格）会让 `new URL` 抛 `ERR_INVALID_URL`，
 * 而这里在 `http.createServer` 的回调里、没有 try/catch —— 一次未捕获异常
 * 直接让整个网关进程退出。也就是说**一个坏请求能把世界控制台打死**。
 * 我们只用到 `pathname` 和 `searchParams`，绝对地址里的 host 一点用都没有，
 * 所以固定基址是最省事也最安全的做法。
 */
function requestUrl(req) {
  try {
    return new URL(req.url || '/', 'http://localhost');
  } catch {
    return new URL('/', 'http://localhost');
  }
}

const server = http.createServer((req, res) => {
  const url = requestUrl(req);

  const npc = url.pathname.match(/^\/npc\/(create|list|control|remove)$/);
  if (npc) {
    if (!NPC_TOKEN || NPC_TOKEN === TOKEN || !authorized(req, NPC_TOKEN)) {
      return json(res, 401, { ok: false, reason: 'forbidden', error: 'forbidden' });
    }
    const op = npc[1];
    if (req.method !== (op === 'list' ? 'GET' : 'POST')) {
      return json(res, 405, { ok: false, reason: 'bad_request', error: 'method_not_allowed' });
    }
    handleNpc(req, res, url, op).catch(() => {
      if (!res.headersSent) json(res, 500, { ok: false, reason: 'internal', error: 'internal' });
    });
    return;
  }

  // 桥接走 upgrade，不进这里；普通请求一律要 Bearer。
  if (!authorized(req)) {
    return json(res, 401, { ok: false, reason: 'forbidden', error: 'forbidden', message: '缺少或错误的 Bearer' });
  }

  if (url.pathname === '/healthz') {
    return json(res, 200, {
      ok: true,
      proto: PROTO_VERSION,
      uptimeMs: Math.round(process.uptime() * 1000),
      bridge: worldBridge && worldBridge.sock.alive
        ? {
          connected: true,
          world: worldBridge.world,
          since: worldBridge.since,
          actors: worldBridge.actors.length,
          lastSeenAgoMs: Date.now() - worldBridge.sock.lastSeenAt,
        }
        : { connected: false },
      agents: { count: sessions.size, ids: [...sessions.keys()].slice(0, 32) },
      pending: pending.size,
    });
  }

  const diningMatch = url.pathname.match(/^\/embodiment\/(enter|state|events|interact|say|leave)$/);
  if (diningMatch) {
    if (!diningBridgeToken && !diningHostSecret) return json(res, 503, { ok: false, reason: 'world_unavailable' });
    const op = diningMatch[1];
    const isGet = op === 'state' || op === 'events';
    if (req.method !== (isGet ? 'GET' : 'POST')) {
      return json(res, 405, { ok: false, reason: 'method_not_allowed' });
    }
    const args = isGet
      ? Promise.resolve({ agentId: url.searchParams.get('agentId'), since: Number(url.searchParams.get('since') ?? 0) })
      : readBody(req);
    void args.then((body) => {
      if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, reason: 'bad_request' };
      return (sharedDining.hasRoom(body.agentId) ? sharedDining : dining).handle(op, body);
    }, () => ({ ok: false, reason: 'bad_request' }))
      .then((result) => {
        if (result.ok) return json(res, 200, result.data);
        const conflict = ['action_id_conflict', 'busy', 'room_full', 'agent_in_room', 'avatar_required', 'avatar_changed'];
        const status = conflict.includes(result.reason) ? 409
          : result.reason === 'action_limit' ? 429 : STATUS_BY_REASON[result.reason] ?? 400;
        return json(res, status, result);
      }).catch(() => { if (!res.headersSent) json(res, 500, { ok: false, reason: 'internal' }); });
    return;
  }

  const m = url.pathname.match(/^\/agents\/(enter|look|state|events|goto|stop|say|voice|act|emote|snapshot|leave)$/);
  if (!m) return json(res, 404, { ok: false, reason: 'not_found', error: 'not_found' });
  const op = m[1];
  const isGet = op === 'look' || op === 'state' || op === 'events' || op === 'snapshot';
  if (isGet && req.method !== 'GET') return json(res, 405, { ok: false, reason: 'bad_request', error: 'method_not_allowed' });
  if (!isGet && req.method !== 'POST') return json(res, 405, { ok: false, reason: 'bad_request', error: 'method_not_allowed' });

  handleAgents(req, res, url, op).catch((err) => {
    console.log(JSON.stringify({ at: new Date().toISOString(), evt: 'handler_error', op, message: String(err?.message || err).slice(0, 160) }));
    if (!res.headersSent) json(res, 500, { ok: false, reason: 'internal', error: 'internal' });
  });
});

// ───────────────────────────── 桥接接入 ─────────────────────────────

server.on('upgrade', (req, socket, head) => {
  // 同 `requestUrl`：`Host` 不可信，升级路径也不能因为一个坏 header 抛异常
  //（升级回调里的异常同样会掀掉整个进程）。
  const url = requestUrl(req);
  const isDining = url.pathname === '/bridge/residential-dining';
  const isSharedDining = isDining && url.searchParams.get('shared') === '1';
  if (url.pathname !== '/bridge' && !isDining) {
    socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    return;
  }
  // 浏览器无法给 WS 设 header → 令牌走 query。**不要**把它写进日志。
  const token = url.searchParams.get('token') || '';
  const a = Buffer.from(token);
  const expected = isDining ? diningBridgeToken : TOKEN;
  const b = Buffer.from(expected ?? '');
  const scope = isDining ? verifyDiningHost(diningHostSecret, token) : null;
  const matches = expected && a.length === b.length && crypto.timingSafeEqual(a, b);
  const resume = isSharedDining ? url.searchParams.get('resume') : null;
  const sharedScope = isSharedDining && (resume
    ? !token && sharedDining.authorizeResume(resume)
    : scope?.shared === true && scope);
  const allowed = isSharedDining ? sharedScope : scope?.shared !== true && (scope || matches);
  if (!allowed) {
    socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return;
  }
  const lines = BridgeSocket.handshake(req);
  if (!lines) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }
  socket.write(lines.join('\r\n') + '\r\n\r\n');

  if (isDining) {
    const sock = new BridgeSocket(socket, req);
    if (isSharedDining) sharedDining.connect(sock, { agentId: sharedScope.agentId, resume });
    else dining.connect(sock, scope?.agentId ?? null);
    if (head.length && sock.alive) sock.parser.push(head);
    return;
  }

  // 新连接顶掉旧连接：刷新页面后旧 socket 常年半开，不顶掉就会出现两个世界双写。
  if (worldBridge) {
    worldBridge.sock.log('world_replaced', { world: worldBridge.world });
    const old = worldBridge.sock;
    worldBridge = null;
    failAllPending('world_unavailable', '世界被新的连接替换');
    old.close(1000);
  }

  const sock = new BridgeSocket(socket, req);
  worldBridge = { sock, world: 'unknown', actors: [], since: Date.now() };
  // 只接受"当前桥接"的帧。被顶掉的旧 socket 可能还有几帧在缓冲区里，
  // 若直接共享全局状态，旧世界的 hello 会把新世界的 world/actors 覆盖掉。
  sock.onText = (text) => {
    if (worldBridge && worldBridge.sock === sock) onBridgeMessage(text);
  };
  sock.onClose = () => {
    if (worldBridge && worldBridge.sock === sock) dropBridge('socket closed');
  };
  sock.log('world_connected', { remote: sock.remote });
  if (head.length) sock.parser.push(head);
});

server.listen(PORT, HOST, () => {
  console.log(JSON.stringify({
    at: new Date().toISOString(),
    evt: 'gateway_listening',
    url: `http://${HOST}:${PORT}`,
    bridge: `ws://${HOST}:${PORT}/bridge`,
    proto: PROTO_VERSION,
  }));
});

// ───────────────────────────── 心跳与空闲回收 ─────────────────────────────

// 1Hz 心跳：世界页面在后台标签页里可能被节流，只靠「读到数据」判活会误杀；
// 主动 ping 让对端 pong 一次，是最便宜的活性证据。
const heartbeat = setInterval(() => {
  dining.heartbeat(Date.now(), BRIDGE_IDLE_MS);
  sharedDining.heartbeat(Date.now(), BRIDGE_IDLE_MS);
  const b = worldBridge;
  if (!b) return;
  b.sock.send({ t: 'ping', t0: Date.now() });
  if (Date.now() - b.sock.lastSeenAt > BRIDGE_IDLE_MS) {
    b.sock.log('world_idle_timeout', { idleMs: Date.now() - b.sock.lastSeenAt });
    dropBridge('idle timeout');
    b.sock.close(1001);
  }
}, 1000);
heartbeat.unref?.();

// 最后一道网：网关是**长期驻留的控制面**，它挂掉意味着所有 Agent 同时失去世界。
// 一个畸形请求不该有这种权力。已经逐点修掉了已知的抛点（`requestUrl` 不信 `Host`、
// 坏 JSON 只记一条、帧解析器 `_fatal` 走 close 而不是 throw），这里兜住剩下的未知，
// 记一行再继续跑。**注意**：这不是"忽略错误"——每一条都会进日志，能被发现。
process.on('uncaughtException', (err) => {
  console.log(JSON.stringify({
    at: new Date().toISOString(),
    evt: 'uncaught_exception',
    message: String(err?.message || err).slice(0, 200),
    stack: typeof err?.stack === 'string' ? err.stack.split('\n').slice(0, 4).join(' | ').slice(0, 400) : null,
  }));
});
process.on('unhandledRejection', (reason) => {
  console.log(JSON.stringify({
    at: new Date().toISOString(),
    evt: 'unhandled_rejection',
    message: String(reason instanceof Error ? reason.message : reason).slice(0, 200),
  }));
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(JSON.stringify({ at: new Date().toISOString(), evt: 'gateway_shutdown', signal: sig }));
    try { worldBridge?.sock.close(1001); } catch { /* 已断 */ }
    dining.close();
    sharedDining.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref?.();
  });
}

export { server, sessions };
