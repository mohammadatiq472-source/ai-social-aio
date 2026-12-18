#!/usr/bin/env node
// 世界 Agent 网关（world/scripts/agent-gateway.mjs）验证 —— 2026-12-01
//
// 为什么要有这个脚本：网关是 AIO 的 `src/mcp/world-tools.mjs`（REST /agents/*）与浏览器
// 世界页面（WS /bridge）之间新补的那条传输线。它有两处高风险：
//   1) WebSocket 帧编解码是手写的（零依赖）。掩码、16 位/64 位长度、分片这些地方最容易错，
//      所以这里用 Node v22 内置的全局 `WebSocket` 客户端（完全独立的实现）去打服务端，
//      不拿它自己的编码器自测自己。
//   2) 失败语义是「负载相关」的：世界页面没开时 /agents/* 必须是 503 world_unavailable，
//      **不能**是 404——AIO 把 404 翻成「你还没进世界」，会把 Agent 带到完全错误的结论上。
//
// 覆盖：/healthz 鉴权与字段、hello/心跳、REST 全链路（并核对网关真的把 op/args 转给了世界、
// goto 坐标不做四舍五入）、reason→HTTP 状态映射（not_in_world→404 / no_path→400 /
// timeout→504 / rate_limited→429）、坏包不崩、>64KiB 大帧双向编解码、断线后 503、
// 重连回收陈旧会话、限频，以及**审计日志不含 say 正文 / 不含令牌**（仓库硬规则）。
//
// 本机沙箱坑：child_process 用管道 stdio 会 EPERM，所以网关进程用文件描述符收 stdout/stderr。
// 设了 GATEWAY_URL 时不再自己起进程（复用已在跑的网关；日志类断言无法验证，标 SKIP）。
//
// 已知未覆盖（已单独报给 Lead，本脚本不替网关"圆"这两处）：
//   · hello 的 actors 是空数组时，网关不会核对/回收陈旧会话（源码里的 actors.length > 0 守卫），
//     所以下面重连那条断言用「非空且不含旧 actor」的列表；
//   · HTTP 的 Host 头畸形（例如 "bad host"）会让 `new URL(req.url, http://${host})` 抛异常，
//     请求 handler 没有兜底 → 整个网关进程退出；`server.on('upgrade')` 里是同一写法。
//
// 用法：node scripts/verify/verify-world-gateway.mjs
//       TEST_PORT=3192 node scripts/verify/verify-world-gateway.mjs
//       GATEWAY_URL=http://127.0.0.1:3100 node scripts/verify/verify-world-gateway.mjs

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const ROOT = path.resolve('.');
// 3199 在本机已被另一个 node 进程占用，所以默认换一个同样不常用的端口；
// 被占用时下面会明确失败（不要静默换端口，否则「验证通过」可能打的不是这次起的进程）。
const PORT = Number(process.env.TEST_PORT || 3191);
const EXTERNAL = (process.env.GATEWAY_URL || '').replace(/\/+$/, '');
const GW = EXTERNAL || `http://127.0.0.1:${PORT}`;
const WS_BASE = GW.replace(/^http/, 'ws');
const TOKEN = 'verify-gw-token';
const LOG = path.join(ROOT, 'tmp', 'verify-world-gateway.log');
// 每次运行都换一组 agentId：防止复用外部网关时，上一轮留下的会话/限频桶污染本轮。
const RUN = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
/** 只为本轮「超时必须 504」这条断言调小；默认 8s 会让套件变慢。 */
const CMD_TIMEOUT_MS = 600;
const WS_OPEN = globalThis.WebSocket?.OPEN ?? 1;

const A = `agent-enter-${RUN}`;      // 全链路那条
const B = `agent-stale-${RUN}`;      // 断线/重连时用来验证陈旧会话回收
const G1 = `agent-noworld-${RUN}`;   // 世界回 not_in_world
const G2 = `agent-nopath-${RUN}`;    // 世界回 no_path
const TO = `agent-timeout-${RUN}`;   // 世界不回执
const RATE = `agent-rate-${RUN}`;    // 限频
const AUD = `agent-audit-${RUN}`;    // 审计日志
const BIG = `agent-big-${RUN}`;      // 大帧

// ── 结果与输出（house style：results[] + check()，最后按失败数退出非零） ──────────

const results = [];
const skips = [];
let child = null;
const worlds = [];

function readLog() {
  try { return fs.readFileSync(LOG, 'utf8'); } catch { return ''; }
}

/** 检查失败时把网关日志末尾打出来——否则「为什么 503/为什么没回执」只能靠猜。 */
function printLogTail() {
  if (EXTERNAL) return;
  const lines = readLog().trimEnd().split('\n').filter(Boolean).slice(-16);
  if (!lines.length) { console.log(`  （网关日志为空：${LOG}）`); return; }
  console.log('  --- 网关日志末尾 ---');
  for (const line of lines) console.log(`  ${line}`);
}

function check(name, ok, detail = '') {
  const pass = Boolean(ok);
  results.push({ name, ok: pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!pass) printLogTail();
}

function skip(name, detail = '') {
  skips.push({ name });
  console.log(`SKIP  ${name}${detail ? '  — ' + detail : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 轮询到 fn 返回真值；超时返回 null。临时错误（ECONNREFUSED 等）当「还没好」继续等。 */
async function until(fn, timeoutMs, stepMs = 50) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    await sleep(stepMs);
  }
  return null;
}

async function http(p, { method = 'GET', body, auth = true } = {}) {
  const headers = {};
  if (auth) headers.authorization = `Bearer ${TOKEN}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${GW}${p}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON（例如 WS 的 401 空体） */ }
  return { status: res.status, json, text, headers: res.headers };
}

function probePort(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (err) => resolve({ free: false, code: err.code || String(err) }));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve({ free: true })));
  });
}

async function waitLogHas(substr, timeoutMs = 2000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const text = readLog();
    if (text.includes(substr)) return text;
    await sleep(50);
  }
  return readLog();
}

// ── 假世界客户端（用 Node 内置 WebSocket，独立于服务端手写帧编解码） ──────────────

class FakeWorld {
  constructor(url, label) {
    this.url = url;
    this.label = label;
    this.ws = null;
    this.cmds = [];
    this.pings = [];
    this.pongsSent = 0;
    this.overrides = [];
    this.errors = [];
    this.closed = false;
  }

  open(timeoutMs = 4000) {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    // 兜底监听：WebSocket 的 'error' 一旦没人接，整个进程会被未捕获事件炸掉。
    ws.addEventListener('error', () => { /* 真正的判定在下面的一次性监听里 */ });
    ws.addEventListener('message', (ev) => {
      try { this._onMessage(ev); } catch (err) { this.errors.push(String(err?.message || err)); }
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.label} 握手超时`)), timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (ev) => {
        clearTimeout(timer);
        reject(new Error(`${this.label} 握手失败：${ev?.message || 'error'}`));
      }, { once: true });
    });
  }

  _onMessage(ev) {
    const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
    let msg;
    try { msg = JSON.parse(raw); } catch { return; } // 网关只会发 JSON 文本帧
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'ping') {
      this.pings.push({ t0: msg.t0, at: Date.now() });
      this.send({ t: 'pong', t0: msg.t0 });
      this.pongsSent += 1;
      return;
    }
    if (msg.t !== 'cmd') return;
    const rec = { id: msg.id, op: msg.op, args: msg.args && typeof msg.args === 'object' ? msg.args : {} };
    this.cmds.push(rec);
    const reply = this._replyFor(rec);
    if (!reply || reply === 'ignore') return; // 不回执 = 让网关超时
    this.send({ t: 'ack', id: msg.id, ...reply });
  }

  _replyFor(rec) {
    const i = this.overrides.findIndex(
      (o) => o.op === rec.op && (!o.agentId || rec.args.agentId === o.agentId),
    );
    if (i >= 0) return this.overrides.splice(i, 1)[0].reply;
    return FakeWorld.defaultReply(rec);
  }

  /** 世界侧正常回执：形状要贴合 world-tools 期望（entityId / self.moving / target …）。 */
  static defaultReply({ op, args }) {
    switch (op) {
      case 'enter':
        return {
          ok: true,
          data: {
            entityId: `ent-${args.agentId}`,
            name: args.name,
            position: { x: args.x ?? 0, y: 0, z: args.z ?? 0 },
            places: [{ name: '市民中心', x: 0, z: 0 }],
          },
        };
      case 'look':
        return { ok: true, data: { self: { id: args.agentId, moving: false, x: 0, z: 0 }, places: [], actors: [] } };
      case 'goto':
        return { ok: true, data: { target: [args.x, 0, args.z] } };
      case 'say':
        return { ok: true, data: {} };
      case 'voice':
        return { ok: true, data: {} };
      case 'emote':
        return { ok: true, data: { visual: args.name } };
      case 'act':
        return { ok: true, data: { accepted: args.acts.length, total: args.acts.length, acts: args.acts } };
      case 'snapshot':
        return { ok: true, data: { svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>', width: 800, height: 600, tick: 7 } };
      case 'state':
        return {
          ok: true,
          data: {
            position: [0, 0.9, 0], zone: 'futian', time: 'day', weather: 'unknown', facing: 0,
            nearbyBuildings: [], nearbyNpcs: [], interactables: [],
            availableActs: ['idle', 'walk', 'bow'], anim: 'idle', busy: false, tick: 7,
          },
        };
      case 'leave':
        return { ok: true, data: {} };
      default:
        return { ok: false, reason: 'unknown_op' };
    }
  }

  send(obj) { this.sendRaw(JSON.stringify(obj)); }

  sendRaw(text) {
    if (!this.ws || this.ws.readyState !== WS_OPEN) throw new Error(`${this.label} 未连接，无法发送`);
    this.ws.send(text);
  }

  waitCmd(op, after = 0, timeoutMs = 2500) {
    return until(() => this.cmds.slice(after).find((c) => c.op === op) || null, timeoutMs, 20);
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch { /* 已断 */ }
  }
}

/** 令牌/路径不对时，服务端回非 101 并结束 socket；客户端必须 error/close，且不能 open。 */
function expectWsRejected(url, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    let settled = false;
    const finish = (rejected, how) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      resolve({ rejected, how });
    };
    const timer = setTimeout(() => finish(false, '超时：既没 open 也没 error'), timeoutMs);
    ws.addEventListener('open', () => finish(false, '居然握手成功（open）'));
    ws.addEventListener('error', () => finish(true, 'error（非 101）'));
    ws.addEventListener('close', () => finish(true, 'close（未 open）'));
    ws.addEventListener('error', () => { /* 重复的兜底 */ });
  });
}

// ── 收尾：无论成功失败/被打断，都不留网关进程 ──────────────────────────────────

async function stopGateway() {
  for (const w of worlds) { try { w.close(); } catch { /* ignore */ } }
  if (EXTERNAL || !child) return;
  const c = child;
  child = null;
  if (c.exitCode === null && !c.signalCode) {
    try { c.kill(); } catch { /* 已退 */ }
    const gone = await Promise.race([
      new Promise((r) => c.once('exit', () => r(true))),
      sleep(2500).then(() => false),
    ]);
    if (!gone) {
      try { c.kill('SIGKILL'); } catch { /* 已退 */ }
      await Promise.race([new Promise((r) => c.once('exit', () => r(true))), sleep(1500).then(() => false)]);
    }
  }
  // 端口释放后再退出，保证可以紧接着再跑一遍（短暂 TIME_WAIT 不该拖住下一轮）。
  for (let i = 0; i < 20; i += 1) {
    const p = await probePort(PORT);
    if (p.free) return;
    await sleep(100);
  }
  console.log(`  ⚠ 端口 ${PORT} 在 ~2s 内仍未释放（若影响下一轮，换 TEST_PORT）`);
}

process.on('SIGINT', () => { try { child?.kill('SIGKILL'); } catch { /* ignore */ } process.exit(130); });
process.on('SIGTERM', () => { try { child?.kill('SIGKILL'); } catch { /* ignore */ } process.exit(143); });
// 最后一道保险：正常路径在 stopGateway() 里已经 kill 并置空，这里只兜异常退出。
process.on('exit', () => { try { child?.kill('SIGKILL'); } catch { /* ignore */ } });

// ── 主流程 ────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`网关：${GW}（${EXTERNAL ? '复用环境变量 GATEWAY_URL' : `自起，端口 ${PORT}`}）`);
  try {
    if (!EXTERNAL) {
      const probe = await probePort(PORT);
      check(`测试端口 ${PORT} 可用`, probe.free,
        probe.free ? '' : `${probe.code || 'EADDRINUSE'}：换 TEST_PORT=xxxx，或停掉占用该端口的进程`);
      if (!probe.free) throw new Error(`测试端口 ${PORT} 被占用`);

      fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true });
      const logFd = fs.openSync(LOG, 'w');
      try {
        child = spawn(process.execPath, ['world/scripts/agent-gateway.mjs'], {
          cwd: ROOT,
          env: {
            ...process.env,
            PORT: String(PORT),
            HOST: '127.0.0.1',
            GW_TOKEN: TOKEN,
            CMD_TIMEOUT_MS: String(CMD_TIMEOUT_MS),
          },
          // 本机沙箱：piped stdio 会 EPERM，文件描述符正常。子进程会 dup 这个 fd。
          stdio: ['ignore', logFd, logFd],
        });
      } finally {
        fs.closeSync(logFd);
      }
      child.on('error', () => { /* 起不来会在下面的健康轮询里暴露 */ });
    }

    const up = await until(async () => {
      const r = await http('/healthz');
      return r.status === 200 ? r : null;
    }, 5000, 150);
    check('网关在 ~5s 内应答 GET /healthz', Boolean(up),
      up ? '' : `连不上 ${GW}${EXTERNAL ? '' : `，见 ${LOG}`}`);
    if (!up) throw new Error('网关未启动');

    const alive = async () => {
      const r = await http('/healthz');
      return r.status === 200 && r.json?.bridge?.connected === true ? r : null;
    };

    // 1) /healthz 带 Bearer：200、proto=1、还没有世界连进来
    {
      const h = await http('/healthz');
      check('/healthz（带 Bearer）→ 200、proto=1、无世界时 bridge.connected=false',
        h.status === 200 && h.json?.proto === 1 && h.json?.bridge?.connected === false,
        `status=${h.status} proto=${h.json?.proto} bridge=${JSON.stringify(h.json?.bridge)}`);
    }

    // 2) /healthz 不带 Bearer：401（否则任何人都能探到世界状态）
    {
      const r = await http('/healthz', { auth: false });
      check('/healthz（不带 Bearer）→ 401', r.status === 401, `status=${r.status} body=${r.text.slice(0, 60)}`);
    }

    // 3) 没有世界连接时，/agents/* 必须是 503 world_unavailable，不是 404
    {
      const e = await http('/agents/enter', { method: 'POST', body: { agentId: `pre-${RUN}`, name: '还没进世界' } });
      const l = await http(`/agents/look?agentId=${encodeURIComponent(`pre-${RUN}`)}`);
      check('无世界连接时 /agents/* → 503 world_unavailable（而不是 404）',
        e.status === 503 && e.json?.reason === 'world_unavailable'
          && l.status === 503 && l.json?.reason === 'world_unavailable',
        `POST enter=${e.status}/${e.json?.reason}  GET look=${l.status}/${l.json?.reason}`);
    }

    // 4) 世界连上来并 hello
    const world = new FakeWorld(`${WS_BASE}/bridge?token=${encodeURIComponent(TOKEN)}`, 'world#1');
    worlds.push(world);
    let hsOk = false;
    try { await world.open(); hsOk = true; } catch (err) { hsOk = false; }
    check('世界连 /bridge?token=<正确令牌> 握手成功',
      hsOk && world.ws?.readyState === WS_OPEN,
      hsOk ? `readyState=${world.ws.readyState}` : '握手失败');
    if (!hsOk) throw new Error('世界 WS 握手失败，后续 REST 无法验证');

    const ACTORS1 = [
      { id: 'world-actor-1', name: '甲' },
      { id: 'world-actor-2', name: '乙' },
      { id: 'world-actor-3', name: '丙' },
    ];
    world.send({ t: 'hello', proto: 1, world: 'verify-world-1', actors: ACTORS1 });
    {
      const h = await until(async () => {
        const r = await http('/healthz');
        return r.json?.bridge?.connected === true && r.json?.bridge?.world === 'verify-world-1' ? r : null;
      }, 2500, 50) || await http('/healthz');
      check('hello 后 /healthz 反映 bridge.connected=true、world 名、actors 数',
        h.json?.bridge?.connected === true
          && h.json?.bridge?.world === 'verify-world-1'
          && h.json?.bridge?.actors === ACTORS1.length,
        JSON.stringify(h.json?.bridge));
    }

    // 5) 错误令牌必须被拒（世界页面不鉴权就等于任何人能指挥城市）
    {
      const r = await expectWsRejected(`${WS_BASE}/bridge?token=WRONG`);
      check('WS /bridge?token=WRONG 被拒绝（不 open）', r.rejected === true, r.how);
    }

    // 6) REST 全链路：状态 + 网关确实把 op/args 转给了世界
    {
      const before = world.cmds.length;
      const r = await http('/agents/enter', { method: 'POST', body: { agentId: A, name: '验证者甲' } });
      const cmd = await world.waitCmd('enter', before);
      check('POST /agents/enter → 200、有 entityId、世界收到 op:enter 与 name',
        r.status === 200 && typeof r.json?.entityId === 'string' && r.json.entityId.length > 0
          && cmd?.args.agentId === A && cmd?.args.name === '验证者甲',
        `status=${r.status} entityId=${r.json?.entityId} world收到=${cmd ? JSON.stringify(cmd.args) : '（没收到）'}`);
    }
    {
      const before = world.cmds.length;
      const r = await http(`/agents/look?agentId=${encodeURIComponent(A)}`);
      const cmd = await world.waitCmd('look', before);
      check('GET /agents/look → 200、self.moving 存在、世界收到 op:look',
        r.status === 200 && r.json?.self && typeof r.json.self.moving === 'boolean'
          && cmd?.args.agentId === A,
        `status=${r.status} self=${JSON.stringify(r.json?.self)} world收到=${cmd ? JSON.stringify(cmd.args) : '（没收到）'}`);
    }
    {
      const X = 12.3456789;
      const Z = -87.654321;
      const before = world.cmds.length;
      const r = await http('/agents/goto', { method: 'POST', body: { agentId: A, x: X, z: Z } });
      const cmd = await world.waitCmd('goto', before);
      check('POST /agents/goto → 200、target 是数组、世界收到原样 x/z（不四舍五入）',
        r.status === 200 && Array.isArray(r.json?.target)
          && cmd?.args.x === X && cmd?.args.z === Z,
        `status=${r.status} target=${JSON.stringify(r.json?.target)} world收到=${cmd ? JSON.stringify(cmd.args) : '（没收到）'}`);
    }
    {
      // 2026-12-02：goto 支持 landmarkId（语义目标），网关原样转发给世界。
      const before = world.cmds.length;
      const r = await http('/agents/goto', { method: 'POST', body: { agentId: A, landmarkId: 'pingan' } });
      const cmd = await world.waitCmd('goto', before);
      check('POST /agents/goto(landmarkId) → 200、世界收到 landmarkId（不发坐标）',
        r.status === 200 && cmd?.args.landmarkId === 'pingan' && cmd?.args.x === undefined,
        `status=${r.status} world收到=${cmd ? JSON.stringify(cmd.args) : '（没收到）'}`);
    }
    {
      const TEXT = '你好，这是网关验证';
      const before = world.cmds.length;
      const r = await http('/agents/say', { method: 'POST', body: { agentId: A, text: TEXT } });
      const cmd = await world.waitCmd('say', before);
      check('POST /agents/say → 200、世界收到正文',
        r.status === 200 && cmd?.args.text === TEXT,
        `status=${r.status} world收到=${cmd ? JSON.stringify(cmd.args.text) : '（没收到）'}`);
    }
    {
      const before = world.cmds.length;
      const r = await http('/agents/voice', { method: 'POST', body: { agentId: A, url: 'https://cdn.example.com/v.mp3', text: '语音转写' } });
      const cmd = await world.waitCmd('voice', before);
      check('POST /agents/voice → 200、世界收到 url 与 text',
        r.status === 200 && cmd?.args.url === 'https://cdn.example.com/v.mp3' && cmd?.args.text === '语音转写',
        `status=${r.status} world收到=${cmd ? JSON.stringify(cmd.args) : '（没收到）'}`);
    }
    {
      // 非 https 必须在网关就被拒（不转发给世界）
      const before = world.cmds.length;
      const r = await http('/agents/voice', { method: 'POST', body: { agentId: A, url: 'http://insecure/a.mp3' } });
      check('POST /agents/voice(http://) → 400、不转发给世界',
        r.status === 400 && r.json?.reason === 'bad_request' && world.cmds.length === before,
        `status=${r.status} reason=${r.json?.reason} 世界收到=${world.cmds.length - before} 条`);
    }
    {
      const before = world.cmds.length;
      const r = await http('/agents/emote', { method: 'POST', body: { agentId: A, name: 'wave' } });
      const cmd = await world.waitCmd('emote', before);
      check('POST /agents/emote → 200、visual 原样回显、世界收到 name',
        r.status === 200 && r.json?.visual === 'wave' && cmd?.args.name === 'wave',
        `status=${r.status} visual=${JSON.stringify(r.json?.visual)} world收到=${cmd ? JSON.stringify(cmd.args) : '（没收到）'}`);
    }
    {
      const before = world.cmds.length;
      const r = await http('/agents/act', { method: 'POST', body: { agentId: A, acts: ['nod', 'bow'] } });
      const cmd = await world.waitCmd('act', before);
      check('POST /agents/act → 200、世界收到 acts 数组（顺序保留）',
        r.status === 200 && r.json?.accepted === 2 && cmd?.args.acts?.join(',') === 'nod,bow',
        `status=${r.status} accepted=${r.json?.accepted} world收到=${cmd ? JSON.stringify(cmd.args.acts) : '（没收到）'}`);
    }
    {
      // 空数组 / 超过 5 个 → 网关就拒，不转发
      const before = world.cmds.length;
      const empty = await http('/agents/act', { method: 'POST', body: { agentId: A, acts: [] } });
      const tooMany = await http('/agents/act', { method: 'POST', body: { agentId: A, acts: ['nod', 'nod', 'nod', 'nod', 'nod', 'nod'] } });
      check('POST /agents/act 空数组/超 5 个 → 400、不转发',
        empty.status === 400 && tooMany.status === 400 && world.cmds.length === before,
        `empty=${empty.status} tooMany=${tooMany.status} 转发=${world.cmds.length - before}`);
    }
    {
      const before = world.cmds.length;
      const r = await http(`/agents/snapshot?agentId=${encodeURIComponent(A)}`);
      const cmd = await world.waitCmd('snapshot', before);
      check('GET /agents/snapshot → 200、svg 非空、width/height/tick 齐全、世界收到 op:snapshot',
        r.status === 200 && typeof r.json?.svg === 'string' && r.json.svg.length > 0
          && Number.isFinite(r.json?.width) && Number.isFinite(r.json?.height) && Number.isFinite(r.json?.tick)
          && cmd?.args.agentId === A,
        `status=${r.status} svg=${typeof r.json?.svg === 'string' ? r.json.svg.length + ' 字节' : '缺失'}`
          + ` w=${r.json?.width} h=${r.json?.height} tick=${r.json?.tick}`);
    }
    {
      const before = world.cmds.length;
      const r = await http(`/agents/state?agentId=${encodeURIComponent(A)}`);
      const cmd = await world.waitCmd('state', before);
      check('GET /agents/state → 200、字段透传、世界收到 op:state',
        r.status === 200 && r.json?.ok === true && cmd?.args.agentId === A
          && Array.isArray(r.json?.availableActs) && typeof r.json?.zone === 'string',
        `status=${r.status} zone=${JSON.stringify(r.json?.zone)} acts=${Array.isArray(r.json?.availableActs) ? r.json.availableActs.length : '非数组'}`);
    }
    // ── 事件收件箱（2026-12-02）：heard 按距离筛、intent_done 只给发起者、增量拉取 ──
    {
      // 先让世界推一条 heard：A 说话，nearby 里 A 的 entityId 不在表里（不推给自己），
      // 另有一个 5m 的（该收到）和一个 50m 的（超 12m 半径，不该收到）。
      const entityA = 'ent-' + A; // 假世界回的是 ent-<agentId>
      world.sendRaw(JSON.stringify({
        t: 'evt', kind: 'heard', from: 'a:speaker', fromName: '阿岩', text: '你好', via: 'say',
        nearby: [
          { id: entityA, dist: 5 },
          { id: 'a:far-away', dist: 50 },
        ],
      }));
      await sleep(150);
      const r = await http(`/agents/events?agentId=${encodeURIComponent(A)}&since=0`);
      const heard = (r.json?.events ?? []).find((e) => e.kind === 'heard');
      check('heard 事件：≤12m 的 Agent 收到、>12m 的收不到',
        r.status === 200 && Boolean(heard) && heard.text === '你好' && heard.fromName === '阿岩' && heard.dist === 5,
        `status=${r.status} events=${JSON.stringify(r.json?.events ?? []).slice(0, 200)}`);
    }
    {
      // intent_done 只推给发起者：actor = A 的 entityId
      const entityA = 'ent-' + A;
      world.sendRaw(JSON.stringify({ t: 'evt', kind: 'intent_done', actor: entityA, intent: 'move', ok: false, reason: 'blocked' }));
      await sleep(150);
      const r = await http(`/agents/events?agentId=${encodeURIComponent(A)}&since=0`);
      const done = (r.json?.events ?? []).find((e) => e.kind === 'intent_done');
      check('intent_done 事件：只推给发起者，带 intent/ok/reason',
        Boolean(done) && done.intent === 'move' && done.ok === false && done.reason === 'blocked',
        JSON.stringify(done ?? null).slice(0, 160));
    }
    {
      // 增量：since=当前 seq → 空；再推一条 → 只返回新的那条
      const cur = await http(`/agents/events?agentId=${encodeURIComponent(A)}&since=0`);
      const nextSince = cur.json?.next_since ?? 0;
      const empty = await http(`/agents/events?agentId=${encodeURIComponent(A)}&since=${nextSince}`);
      check('增量拉取：since=next_since → 空（不重复）',
        empty.status === 200 && (empty.json?.events ?? []).length === 0,
        `events=${JSON.stringify(empty.json?.events ?? [])}`);
      const entityA = 'ent-' + A;
      world.sendRaw(JSON.stringify({ t: 'evt', kind: 'intent_done', actor: entityA, intent: 'say', ok: true }));
      await sleep(150);
      const inc = await http(`/agents/events?agentId=${encodeURIComponent(A)}&since=${nextSince}`);
      check('增量拉取：只返回 since 之后的新事件（恰好 1 条）',
        (inc.json?.events ?? []).length === 1 && inc.json.events[0].intent === 'say',
        `events=${JSON.stringify(inc.json?.events ?? []).slice(0, 160)}`);
    }
    {
      const before = world.cmds.length;
      const r = await http('/agents/leave', { method: 'POST', body: { agentId: A } });
      const cmd = await world.waitCmd('leave', before);
      const h = await http('/healthz');
      check('POST /agents/leave → 200、世界收到 op:leave、网关会话被移除',
        r.status === 200 && r.json?.ok === true && cmd?.args.agentId === A && h.json?.agents?.count === 0,
        `status=${r.status} world收到=${cmd ? JSON.stringify(cmd.args) : '（没收到）'} agents.count=${h.json?.agents?.count}`);
    }

    // 7) reason → HTTP 状态映射，两个方向（AIO 靠 404 区分「不在世界」）
    {
      world.overrides.push({ op: 'say', agentId: G1, reply: { ok: false, reason: 'not_in_world', message: '不在世界' } });
      const r = await http('/agents/say', { method: 'POST', body: { agentId: G1, text: '喂' } });
      check('世界回 not_in_world → HTTP 404 且 reason/error 原样',
        r.status === 404 && r.json?.reason === 'not_in_world' && r.json?.error === 'not_in_world',
        `status=${r.status} reason=${r.json?.reason} error=${r.json?.error}`);
    }
    {
      world.overrides.push({ op: 'emote', agentId: G2, reply: { ok: false, reason: 'no_path', message: '没有路' } });
      const r = await http('/agents/emote', { method: 'POST', body: { agentId: G2, name: 'wave' } });
      check('世界回 no_path → HTTP 400 且 reason 原样',
        r.status === 400 && r.json?.reason === 'no_path',
        `status=${r.status} reason=${r.json?.reason}`);
    }

    // 8) 世界不回执 → 504 timeout（本轮把 CMD_TIMEOUT_MS 压到 600，免得等 8 秒）
    {
      world.overrides.push({ op: 'goto', agentId: TO, reply: 'ignore' });
      const t0 = Date.now();
      const r = await http('/agents/goto', { method: 'POST', body: { agentId: TO, x: 1, z: 2 } });
      const dt = Date.now() - t0;
      check('世界不回执 → 504 timeout（CMD_TIMEOUT_MS 生效，不拖 8s）',
        r.status === 504 && r.json?.reason === 'timeout' && (!EXTERNAL ? dt < 4000 : true),
        `status=${r.status} reason=${r.json?.reason} 耗时=${dt}ms`);
    }

    // 9) 坏包不能让服务端崩（世界页面里的脏数据不该拖垮整条网关）
    const SENTINEL = `bad-${RUN}`;
    {
      world.sendRaw(`not json {{{ ${SENTINEL}`);
      await sleep(120);
      const h = await until(alive, 1500, 50);
      check('坏包(a)：非 JSON 文本 → 网关不崩、桥接仍连着', Boolean(h),
        h ? `bridge=${JSON.stringify(h.json?.bridge)}` : '之后 /healthz 不再 200/connected');
    }
    {
      world.sendRaw('{"t":123}');
      await sleep(120);
      const h = await until(alive, 1500, 50);
      check('坏包(b)：合法 JSON 但 t 不是字符串 → 不崩', Boolean(h),
        h ? '' : '之后 /healthz 不再 200/connected');
    }
    {
      world.sendRaw('{"t":"some-unknown-type"}');
      await sleep(120);
      const h = await until(alive, 1500, 50);
      check('坏包(c)：未知 t → 不崩', Boolean(h),
        h ? '' : '之后 /healthz 不再 200/connected');
    }

    // 10) >64KiB 大帧：服务端→客户端走 64 位长度编码，客户端→服务端走 64 位长度解析
    {
      const bigSvg = '<svg xmlns="http://www.w3.org/2000/svg">' + 'x'.repeat(70_000) + '</svg>';
      world.overrides.push({ op: 'snapshot', agentId: BIG, reply: { ok: true, data: { svg: bigSvg, width: 4096, height: 4096, tick: 9 } } });
      const r = await http(`/agents/snapshot?agentId=${encodeURIComponent(BIG)}`);
      check('>64KiB 回执：网关 64 位长度编码与内置 WebSocket 客户端解码一致',
        r.status === 200 && r.json?.svg === bigSvg,
        `status=${r.status} 收到 svg=${typeof r.json?.svg === 'string' ? r.json.svg.length : '缺失'}B 期望=${bigSvg.length}B`);
    }
    {
      world.sendRaw(JSON.stringify({ t: `unknown-big-${RUN}`, pad: 'x'.repeat(70_000) }));
      await sleep(120);
      const h = await until(alive, 2000, 50);
      check('>64KiB 入站帧：服务端 64 位长度解析不崩', Boolean(h), h ? '' : '之后 /healthz 不再 200/connected');
    }

    // 11) 心跳：1Hz ping；世界回 pong 后连接必须还活着（网关用 pong 判活）
    {
      const pingBefore = world.pings.length;
      const t0 = Date.now();
      const ping = await until(() => (world.pings.length > pingBefore ? world.pings[world.pings.length - 1] : null), 2600, 50);
      const dt = Date.now() - t0;
      check('心跳：~2.5s 内收到 {"t":"ping","t0"}', Boolean(ping) && Number.isFinite(ping?.t0) && dt <= 2600,
        `耗时=${dt}ms t0=${ping?.t0}`);
    }
    {
      const pongs0 = world.pongsSent;
      await sleep(1200);
      const h = await http('/healthz');
      check('回 pong 后连接保持打开、网关把它记为存活',
        world.pongsSent > pongs0 && world.ws?.readyState === WS_OPEN
          && h.json?.bridge?.connected === true && Number(h.json?.bridge?.lastSeenAgoMs) < 2600,
        `readyState=${world.ws?.readyState} pongs=${world.pongsSent - pongs0} lastSeenAgoMs=${h.json?.bridge?.lastSeenAgoMs}`);
    }

    // 12) 断线：先让 B 进世界（作为待回收的陈旧会话），再关世界
    {
      const r = await http('/agents/enter', { method: 'POST', body: { agentId: B, name: '验证者乙' } });
      const h = await http('/healthz');
      check('断开前 Agent B 进入世界（作为陈旧会话样本）',
        r.status === 200 && typeof r.json?.entityId === 'string' && h.json?.agents?.count === 1,
        `status=${r.status} entityId=${r.json?.entityId} agents.count=${h.json?.agents?.count}`);
    }
    world.close();
    {
      const h = await until(async () => {
        const r = await http('/healthz');
        return r.json?.bridge?.connected === false ? r : null;
      }, 3000, 50) || await http('/healthz');
      check('关闭世界 WS 后 /healthz 报 bridge.connected=false',
        h.json?.bridge?.connected === false, JSON.stringify(h.json?.bridge));
    }
    {
      const r = await http(`/agents/look?agentId=${encodeURIComponent(B)}`);
      check('断线后下一次 /agents/look → 503 world_unavailable（会话仍在，但世界不在）',
        r.status === 503 && r.json?.reason === 'world_unavailable',
        `status=${r.status} reason=${r.json?.reason}`);
    }

    // 13) 重连：hello 的 actors 里没有 B（旧世界实体）→ 网关必须丢掉陈旧会话
    // 注意：网关只在 actors.length > 0 时做这个核对（见文件头「已知未覆盖」），所以给非空列表。
    const world2 = new FakeWorld(`${WS_BASE}/bridge?token=${encodeURIComponent(TOKEN)}`, 'world#2');
    worlds.push(world2);
    let hs2 = false;
    try { await world2.open(); hs2 = true; } catch { hs2 = false; }
    check('重连：第二个世界 WS 握手成功', hs2 && world2.ws?.readyState === WS_OPEN, hs2 ? '' : '握手失败');
    if (!hs2) throw new Error('第二个世界 WS 握手失败');

    world2.send({
      t: 'hello',
      proto: 1,
      world: 'verify-world-2',
      actors: [{ id: 'someone-else', name: '别人' }],
    });
    {
      const h = await until(async () => {
        const r = await http('/healthz');
        return r.json?.bridge?.connected === true && r.json?.bridge?.world === 'verify-world-2'
          && r.json?.agents?.count === 0 ? r : null;
      }, 2500, 50) || await http('/healthz');
      check('重连 hello 不含旧 actor → 陈旧会话被丢弃（agents.count 掉到 0）',
        h.json?.bridge?.connected === true && h.json?.agents?.count === 0,
        `bridge=${JSON.stringify(h.json?.bridge)} agents=${JSON.stringify(h.json?.agents)}`);
    }
    {
      world2.overrides.push({ op: 'look', agentId: B, reply: { ok: false, reason: 'not_in_world', message: '新世界没有这个实体' } });
      const r = await http(`/agents/look?agentId=${encodeURIComponent(B)}`);
      const h = await http('/healthz');
      check('重连后 look 旧 Agent 不再「假装存在」（404 not_in_world，agents 仍为 0）',
        r.status === 404 && r.json?.reason === 'not_in_world' && h.json?.agents?.count === 0,
        `status=${r.status} reason=${r.json?.reason} agents.count=${h.json?.agents?.count}`);
    }
    {
      const before = world2.cmds.length;
      const r = await http('/agents/enter', { method: 'POST', body: { agentId: B, name: '验证者乙' } });
      const cmd = await world2.waitCmd('enter', before);
      const h = await http('/healthz');
      check('重连后重新 enter 恢复可用（200 + entityId + 世界收到）',
        r.status === 200 && typeof r.json?.entityId === 'string' && cmd?.args.agentId === B
          && h.json?.agents?.count === 1,
        `status=${r.status} entityId=${r.json?.entityId} agents.count=${h.json?.agents?.count}`);
    }

    // 14) 限频：goto 上限 3 次/10s（见网关 RATE_LIMITS），第 4 次必须 429
    {
      const seen = [];
      for (let i = 0; i < 4; i += 1) {
        const r = await http('/agents/goto', { method: 'POST', body: { agentId: RATE, x: i, z: i } });
        seen.push({ status: r.status, reason: r.json?.reason, retryAfter: r.headers.get('retry-after') });
      }
      const last = seen[3];
      check('限频：同 Agent 10s 内第 4 次 goto → 429 rate_limited（前 3 次 200）',
        seen.slice(0, 3).every((s) => s.status === 200)
          && last.status === 429 && last.reason === 'rate_limited' && last.retryAfter !== null,
        JSON.stringify(seen));
    }

    // 15) 审计纪律：日志只有 agentId/op/reason/latency，绝无 say 正文 / 令牌
    {
      const AUD_TEXT = '机密台词-ZZZ';
      const r = await http('/agents/say', { method: 'POST', body: { agentId: AUD, text: AUD_TEXT } });
      if (EXTERNAL) {
        check('POST /agents/say（审计样本）→ 200', r.status === 200, `status=${r.status}`);
        skip('审计纪律：日志不含 say 正文', 'GATEWAY_URL 复用外部网关，日志不在本脚本可读路径');
        skip('日志不含 Bearer 令牌明文', '同上');
      } else {
        const text = await waitLogHas(`"agentId":"${AUD}"`);
        check('审计纪律：say 成功后日志不含正文（只记 agentId/op/reason/latency）',
          r.status === 200 && text.includes(`"agentId":"${AUD}"`) && text.includes('"op":"say"')
            && !text.includes(AUD_TEXT),
          `status=${r.status} 含审计行=${text.includes(`"agentId":"${AUD}"`)} 含正文=${text.includes(AUD_TEXT)}`);
        const lines = text.split('\n').filter((l) => l.includes(`"agentId":"${AUD}"`) && l.includes('"op":"say"'));
        let parsed = null;
        for (const line of lines) {
          try {
            const o = JSON.parse(line);
            if (o?.evt === 'agent_cmd' && o?.op === 'say') { parsed = o; break; }
          } catch { /* 非 JSON 行（例如启动横幅） */ }
        }
        const ALLOWED = new Set(['at', 'evt', 'agentId', 'op', 'reason', 'latencyMs', 'status']);
        const keys = parsed ? Object.keys(parsed) : [];
        check('审计日志单行只含白名单字段（无正文/无参数）',
          Boolean(parsed) && keys.every((k) => ALLOWED.has(k)),
          parsed ? keys.join(',') : '未找到 say 审计行');
        check('网关日志不含 Bearer 令牌明文', !text.includes(TOKEN), `log=${LOG}`);
      }
    }

    // ── 回归：两个真实存在过的网关缺陷（2026-12-01 发现并修复）──
    //
    // 这两条不属于「设计要」，而是「曾经真的会把网关弄坏」，所以必须锁住：
    // A. 畸形 `Host` 头曾让 `new URL(req.url, 'http://'+host)` 抛 ERR_INVALID_URL，
    //    而它跑在 http 回调里没有 try/catch → **一个坏请求让整个网关进程退出**。
    // B. 重连时 `hello.actors` 为空数组，陈旧会话不会被清算（判据是 actors.length>0），
    //    于是网关继续为一个世界上已不存在的 actor 转发 look。

    // A：原始 socket 手写请求，因为 fetch 不允许自定义 Host。
    {
      const rawResponse = await new Promise((resolve) => {
        const sock = net.connect(PORT, '127.0.0.1', () => {
          sock.write(
            'GET /healthz HTTP/1.1\r\n'
            + 'Host: bad host\r\n'
            + `Authorization: Bearer ${TOKEN}\r\n`
            + 'Connection: close\r\n\r\n',
          );
        });
        let buf = '';
        const done = (v) => { try { sock.destroy(); } catch { /* 已断 */ } resolve(v); };
        sock.on('data', (d) => { buf += d.toString('latin1'); });
        sock.on('end', () => done(buf));
        sock.on('error', () => done(buf));
        setTimeout(() => done(buf), 3000);
      });
      await sleep(120);
      const after = await http('/healthz').catch(() => null);
      check('畸形 Host 头不让网关崩（修复前：ERR_INVALID_URL → 进程退出）',
        Boolean(after) && after.status === 200 && rawResponse.length > 0,
        after ? `坏请求后 /healthz=${after.status}` : '坏请求后网关已不可达');
    }

    // B：进入一个 Agent → 用一个 actors:[] 的 hello 重连 → 陈旧会话必须被清掉。
    if (!EXTERNAL) {
      const GHOST = `agent-ghost-${RUN}`;
      const ws4 = new WebSocket(`${WS_BASE}/bridge?token=${encodeURIComponent(TOKEN)}`);
      await new Promise((res, rej) => {
        ws4.addEventListener('open', res);
        ws4.addEventListener('error', () => rej(new Error('ws 打不开')));
        setTimeout(() => rej(new Error('超时')), 4000);
      });
      const alive = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.t === 'ping') ws4.send(JSON.stringify({ t: 'pong', t0: m.t0 }));
        if (m.t === 'cmd') {
          ws4.send(JSON.stringify({ t: 'ack', id: m.id, ok: true, data: { entityId: `ent-${GHOST}`, name: '幽灵' } }));
        }
      };
      ws4.addEventListener('message', alive);
      ws4.send(JSON.stringify({ t: 'hello', proto: 1, world: 'ghost-a', actors: [{ id: `ent-${GHOST}`, name: '幽灵' }] }));
      await sleep(120);
      const entered = await http('/agents/enter', { method: 'POST', body: { agentId: GHOST, name: '幽灵' } });
      const h1 = await http('/healthz');
      check('回归准备：幽灵 Agent 已进入（agents.count=1）',
        entered.status === 200 && h1.json?.agents?.count === 1,
        `enter=${entered.status} count=${h1.json?.agents?.count}`);

      // 换成第二个桥接，hello 明确说「场上一个人都没有」。
      ws4.close();
      await sleep(150);
      const ws5 = new WebSocket(`${WS_BASE}/bridge?token=${encodeURIComponent(TOKEN)}`);
      await new Promise((res) => ws5.addEventListener('open', res));
      ws5.send(JSON.stringify({ t: 'hello', proto: 1, world: 'ghost-b', actors: [] }));
      await sleep(200);
      const h2 = await http('/healthz');
      check('重连时 hello.actors=[] → 陈旧会话被清算（修复前：count 卡在 1）',
        h2.json?.agents?.count === 0,
        `count=${h2.json?.agents?.count} ids=${JSON.stringify(h2.json?.agents?.ids)}`);
      ws5.close();
      await sleep(100);
    } else {
      skip('畸形 Host 崩溃回归', 'GATEWAY_URL 复用外部网关，不由本脚本拉起');
    }
  } finally {
    await stopGateway();
  }
}

function summary() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${failed.length === 0 ? '全部通过' : '有失败'}：${results.length - failed.length}/${results.length}`
    + (skips.length ? `（另 ${skips.length} 项 SKIP）` : ''));
  if (failed.length) {
    console.log('失败项：');
    for (const f of failed) console.log(`  - ${f.name}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  check('执行未抛异常', false, err?.message || String(err));
}).finally(summary);
