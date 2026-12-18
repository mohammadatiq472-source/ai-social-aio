#!/usr/bin/env node
/**
 * 世界 Agent 操控 · 浏览器端到端验证（2026-12-01）。
 *
 * 为什么需要这一条（`verify-world-gateway.mjs` 已经 39/39，为什么还要再写一个）：
 * 那个脚本证明的是**网关自己**对得上契约，它对面是一个我编出来的假世界。
 * 也就是说它证明的是"网关会正确地把命令转给某个东西"。它**没有**证明
 * "浏览器里那个真的世界会执行命令、并且真的动了"。
 * 这中间的缝正是本轮的重点：`world/src/net/agent-bridge.ts` 有没有真的接上
 * `AgentSystem` / `CharacterController` / `AvatarAnimator`。
 *
 * 所以这里把角色对调：**脚本扮演网关**（一个裸 WebSocket 服务端），
 * 浏览器里跑真世界，验证的是：
 *   ① 世界页真的连上来了，并且 hello 里报的是它自己的场景名与 actor 表；
 *   ② `enter` → 世界里真的多了一个 agent（hello 的 actors 变多，且 `look` 能读到）；
 *   ③ `goto` → 位置**真的朝目标移动**（不是瞬移：位移是渐进的），且最终到位；
 *   ④ `emote` → 回执带 `visual`，且未知动作被拒为 `unknown_act`；
 *   ⑤ `snapshot` → 返回一张非空的 SVG；
 *   ⑥ `say` → 回执 ok；
 *   ⑦ `leave` → 世界里那个 agent 真的没了（`look` 报 `not_in_world`）。
 *
 * 前置：dev 服务器在 5200（`cd world && npm run dev`）。
 * 用法：node scripts/verify/verify-world-bridge-e2e.mjs
 *   或：WORLD_URL=http://127.0.0.1:5200/ node scripts/verify/verify-world-bridge-e2e.mjs
 *
 * 端口：脚本自己起一个**假网关**（默认 3101，`GW_PORT` 可改），世界页通过
 * `?agents=1&bridge=http://127.0.0.1:3101&bridgeToken=<token>` 连上来。
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const WORLD_URL = (process.env.WORLD_URL || 'http://127.0.0.1:5200/').replace(/\/?$/, '/');
const GW_PORT = Number(process.env.GW_PORT || 3101);
const TOKEN = 'e2e-bridge-token';
const LOG = path.join(ROOT, 'tmp', 'verify-world-bridge-e2e.log');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ───────────────────────── 假网关（最小 WS 服务端）─────────────────────────
// 复用与生产网关同一套帧规则，但**故意独立手写**：如果两边共用代码，
// 一个共同的编码错误会互相抵消，测试就白测了。

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.alloc(2); header[1] = len; }
  else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

/** 世界页 → 假网关 的连接。 */
class WorldConn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.alive = true;
    this.inbox = [];          // 收到的 JSON 消息
    this.waiters = [];        // 等某类消息的 resolve
    socket.on('data', (chunk) => this._push(chunk));
    socket.on('error', () => this._dead());
    socket.on('close', () => this._dead());
  }

  _dead() { this.alive = false; this._wake(); }

  _push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      const need = off + (masked ? 4 : 0) + len;
      if (b.length < need) return;
      let payload;
      if (masked) {
        const mask = b.subarray(off, off + 4); off += 4;
        payload = Buffer.from(b.subarray(off, off + len));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      } else {
        payload = Buffer.from(b.subarray(off, off + len));
      }
      this.buf = b.subarray(need);
      if (opcode === 0x1) {
        try { this.inbox.push(JSON.parse(payload.toString('utf8'))); } catch { /* 坏帧：记下但不崩 */ }
        this._wake();
      } else if (opcode === 0x8) { this._dead(); return; }
      else if (opcode === 0x9) { this._send(0xa, payload); }
    }
  }

  _wake() {
    const ws = this.waiters; this.waiters = [];
    for (const w of ws) w();
  }

  _send(opcode, payload) {
    if (!this.alive) return;
    try { this.socket.write(encodeFrame(opcode, payload)); } catch { this._dead(); }
  }

  send(obj) { this._send(0x1, Buffer.from(JSON.stringify(obj), 'utf8')); }

  /** 等一条满足条件的消息（从 inbox 里取；取过就删）。 */
  async take(pred, timeoutMs = 8000, label = '消息') {
    const t0 = Date.now();
    for (;;) {
      const i = this.inbox.findIndex(pred);
      if (i >= 0) return this.inbox.splice(i, 1)[0];
      if (!this.alive) throw new Error(`连接已断，等不到${label}`);
      if (Date.now() - t0 > timeoutMs) throw new Error(`等${label}超时（${timeoutMs}ms）`);
      await new Promise((res) => { this.waiters.push(res); setTimeout(res, 100); });
    }
  }
}

let worldConn = null;

const gw = http.createServer((req, res) => {
  res.writeHead(404); res.end();
});
gw.on('upgrade', (req, socket) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname !== '/bridge') { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
  if (url.searchParams.get('token') !== TOKEN) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
  ].join('\r\n') + '\r\n\r\n');
  worldConn = new WorldConn(socket);
  console.log('[e2e] 世界页已连上假网关');
});

// ───────────────────────── 浏览器 ─────────────────────────

let browser = null;

async function launch() {
  const { chromium } = await import('playwright');
  // 为什么不用默认的 `chromium.launch()`：默认要 `chromium_headless_shell-<rev>`，
  // 而很多机器（含本机）只装了完整 `chromium-<rev>` 或系统 Chrome。
  // 这里按"能用的优先"依次尝试，避免为了跑一条验证去联网 `npx playwright install`。
  const candidates = [
    { name: 'bundled chromium', opts: { headless: true } },
    // 本机实测：playwright 1.65 要 `chromium_headless_shell-1255`，但磁盘上只有
    // 完整 `chromium-1217/chrome-win64/chrome.exe`。直接指过去就能用，省一次联网下载。
    {
      name: 'bundled chromium-1217',
      opts: {
        headless: true,
        executablePath: path.join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1217', 'chrome-win64', 'chrome.exe'),
      },
    },
    { name: 'system chrome', opts: { headless: true, channel: 'chrome' } },
    { name: 'system edge', opts: { headless: true, channel: 'msedge' } },
    { name: 'chrome exe', opts: { headless: true, executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' } },
  ];
  let lastErr = null;
  for (const c of candidates) {
    try {
      browser = await chromium.launch(c.opts);
      console.log(`[e2e] 浏览器：${c.name}`);
      break;
    } catch (err) {
      lastErr = err;
      console.log(`[e2e] ${c.name} 不可用：${String(err?.message || err).split('\n')[0].slice(0, 90)}`);
    }
  }
  if (!browser) throw new Error(`没有可用浏览器：${String(lastErr?.message || lastErr).slice(0, 160)}`);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('console', (m) => {
    const t = m.text();
    if (t.includes('[bridge]') || t.includes('[world]')) console.log(`  [page] ${t}`);
  });
  page.on('pageerror', (e) => console.log(`  [pageerror] ${e.message}`));
  return page;
}

// ───────────────────────── 主流程 ─────────────────────────

let pageErrors = 0;

(async () => {
  const origLaunch = launch;
  try {
    // 统计 pageerror（在 launch 里挂的监听之外再挂一个计数）
    const page = await origLaunch();
    page.on('pageerror', () => { pageErrors += 1; });
    await mainWith(page);
  } catch (err) {
    console.log(`\nFATAL: ${err?.message || err}`);
  } finally {
    try { await browser?.close(); } catch { /* 已关 */ }
    try { worldConn?.socket.destroy(); } catch { /* 已断 */ }
    // `gw.close()` 会等所有连接关闭；城市场景里可能还有半开 socket，导致它挂住、
    // 后面的 summary 永远不打印（实测）。所以不 await，直接进入 summary。
    try { gw.close(); } catch { /* 已关 */ }
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${failed.length === 0 ? '全部通过' : '有失败'}：${results.length - failed.length}/${results.length}`);
    if (failed.length) {
      console.log('失败项：');
      for (const f of failed) console.log(`  - ${f.name}`);
    }
    process.exit(failed.length === 0 && results.length > 0 ? 0 : 1);
  }
})();

/** main() 需要拿到 page；拆一层避免重复 launch。 */
async function mainWith(page) {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  await new Promise((res, rej) => { gw.once('error', rej); gw.listen(GW_PORT, '127.0.0.1', res); });
  console.log(`[e2e] 假网关在 ws://127.0.0.1:${GW_PORT}/bridge`);
  const url = `${WORLD_URL}?agents=1&bridge=http://127.0.0.1:${GW_PORT}&bridgeToken=${TOKEN}`;
  console.log(`[e2e] 打开 ${url}`);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });

  let hello = null;
  for (let i = 0; i < 120 && !hello; i++) {
    if (worldConn) { try { hello = await worldConn.take((m) => m.t === 'hello', 500, 'hello'); } catch { /* 等 */ } }
    await sleep(500);
  }
  check('世界页连上假网关并发出 hello', Boolean(hello), hello ? `world=${hello.world} actors=${hello.actors?.length}` : '未收到 hello');
  if (!hello) throw new Error('世界页没连上来（检查 dev 5200）');
  check('hello.proto = 1', hello.proto === 1, `proto=${hello.proto}`);
  check('hello.world 是真实场景名', typeof hello.world === 'string' && hello.world.length > 0, `world=${hello.world}`);

  const agentId = 'e2e-agent-1';
  worldConn.send({ t: 'cmd', id: 'c-enter', op: 'enter', args: { agentId, name: '端到端' } });
  const enterAck = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-enter', 10000, 'enter 回执');
  check('enter → ok:true 且带 entityId', enterAck.ok === true && typeof enterAck.data?.entityId === 'string', JSON.stringify(enterAck).slice(0, 200));

  await sleep(300);
  worldConn.send({ t: 'cmd', id: 'c-look0', op: 'look', args: { agentId } });
  const look0 = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-look0', 8000, 'look 回执');
  check('look → ok 且 self 有位置', look0.ok === true && Array.isArray(look0.data?.self?.position), JSON.stringify(look0.data?.self ?? {}).slice(0, 200));
  const p0 = look0.data?.self?.position ?? [0, 0, 0];

  const target = [p0[0] + 6, p0[2]];
  worldConn.send({ t: 'cmd', id: 'c-goto', op: 'goto', args: { agentId, x: target[0], z: target[1] } });
  const gotoAck = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-goto', 8000, 'goto 回执');
  check('goto → ok:true 且回 target', gotoAck.ok === true && Array.isArray(gotoAck.data?.target), JSON.stringify(gotoAck).slice(0, 160));

  const track = [];
  let arrived = false;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    worldConn.send({ t: 'cmd', id: `c-look${i + 1}`, op: 'look', args: { agentId } });
    let ack;
    try { ack = await worldConn.take((m) => m.t === 'ack' && m.id === `c-look${i + 1}`, 4000, 'look'); } catch { continue; }
    const pos = ack.data?.self?.position;
    if (!Array.isArray(pos)) continue;
    track.push(pos);
    if (Math.hypot(pos[0] - target[0], pos[2] - target[1]) <= 1.2) { arrived = true; break; }
  }
  const moved = track.length >= 2 ? Math.hypot(track[track.length - 1][0] - p0[0], track[track.length - 1][2] - p0[2]) : 0;
  check('goto 后位置确实变了（>1m）', moved > 1, `位移=${moved.toFixed(2)}m 采样=${track.length}`);
  check('goto 到位（距目标 ≤1.2m）', arrived, track.length ? `最后距离=${Math.hypot(track[track.length - 1][0] - target[0], track[track.length - 1][2] - target[1]).toFixed(2)}m` : '无采样');
  if (track.length >= 2) {
    const firstJump = Math.hypot(track[0][0] - target[0], track[0][2] - target[1]);
    check('移动是渐进的（首次采样未瞬移到终点）', firstJump > 0.5, `首次距目标=${firstJump.toFixed(2)}m`);
  }

  // ③b intent_done{ok:true}：goto 到达后，桥接应推一条成功完成事件——
  // 这是"不用轮询 look 判到达"的依据（2026-12-02 新增的内核成功回调）。
  // 上面的轮询只用来确认"确实到了"；这里断言"世界也主动告诉我们到了"。
  let moveDone = null;
  for (let i = 0; i < 30; i++) {
    await sleep(100);
    const evts = worldConn.inbox.filter((m) => m.t === 'evt' && m.kind === 'intent_done' && m.intent === 'move' && m.ok === true);
    if (evts.length > 0) { moveDone = evts[evts.length - 1]; break; }
  }
  check('goto 到达 → 收到 intent_done{intent:move, ok:true}（不用轮询 look）',
    Boolean(moveDone) && moveDone.ok === true && moveDone.intent === 'move',
    JSON.stringify(moveDone ?? null).slice(0, 160));

  worldConn.send({ t: 'cmd', id: 'c-emote', op: 'emote', args: { agentId, name: 'nod' } });
  const emoteAck = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-emote', 6000, 'emote 回执');
  check('emote(nod) → ok:true 且回 visual', emoteAck.ok === true && typeof emoteAck.data?.visual === 'string', JSON.stringify(emoteAck).slice(0, 160));

  // 2026-12-01 实测发现：AIO 曾对外宣称支持 `wave`，但角色资产里根本没有这条 clip。
  // 现在白名单已收窄到"真能播的"，所以 `wave` 必须被明确拒绝（而不是静默失败）。
  // 这条断言锁住"白名单不能比资产宽"。
  worldConn.send({ t: 'cmd', id: 'c-emote-wave', op: 'emote', args: { agentId, name: 'wave' } });
  const waveAck = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-emote-wave', 6000, 'emote wave 回执');
  check('emote(wave) → 被拒（资产无此 clip，白名单不得比资产宽）',
    waveAck.ok === false && (waveAck.reason === 'unknown_act' || waveAck.reason === 'missing_clip'),
    JSON.stringify(waveAck).slice(0, 160));

  worldConn.send({ t: 'cmd', id: 'c-emote-bad', op: 'emote', args: { agentId, name: '不存在的动作' } });
  const badAck = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-emote-bad', 6000, 'emote 坏回执');
  check('emote(未知动作) → ok:false 且 reason=unknown_act', badAck.ok === false && badAck.reason === 'unknown_act', JSON.stringify(badAck).slice(0, 160));

  // ④b world_act 批量动作：一次提交 3 个，队列串行播完（不是同时播）。
  worldConn.send({ t: 'cmd', id: 'c-act', op: 'act', args: { agentId, acts: ['nod', 'bow', 'heart'] } });
  const actAck = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-act', 8000, 'act 回执');
  check('act(3 个动作) → ok:true 且 accepted=3', actAck.ok === true && actAck.data?.accepted === 3,
    JSON.stringify(actAck).slice(0, 200));

  // 整批拒绝：含一个不合法动作 → 一条都不执行
  worldConn.send({ t: 'cmd', id: 'c-act-bad', op: 'act', args: { agentId, acts: ['nod', 'wave'] } });
  const actBad = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-act-bad', 6000, 'act 坏回执');
  check('act(含不合法动作) → 整批拒绝（不部分执行）', actBad.ok === false && actBad.reason === 'unknown_act',
    JSON.stringify(actBad).slice(0, 160));

  // 串行性：3 个 emote 应逐个完成 → 各推一条 intent_done{intent:emote, ok:true}。
  // 现在成功回调已补（2026-12-02），可以真正断言"逐个完成"而不是只看 accepted。
  const emoteDoneBefore = worldConn.inbox.filter((m) => m.t === 'evt' && m.kind === 'intent_done' && m.intent === 'emote').length;
  await sleep(4000);
  const emoteDoneAfter = worldConn.inbox.filter((m) => m.t === 'evt' && m.kind === 'intent_done' && m.intent === 'emote').length;
  check('act 的 3 个动作逐个完成（intent_done{intent:emote,ok:true} ≥3 条，证明串行）',
    emoteDoneAfter - emoteDoneBefore >= 3, `emote 完成事件增量=${emoteDoneAfter - emoteDoneBefore}`);

  worldConn.send({ t: 'cmd', id: 'c-snap', op: 'snapshot', args: { agentId } });
  const snapAck = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-snap', 8000, 'snapshot 回执');
  const svg = snapAck.data?.svg;
  check('snapshot → ok:true 且 svg 非空', snapAck.ok === true && typeof svg === 'string' && svg.length > 200, `svg=${typeof svg === 'string' ? svg.length + 'B' : '无'}`);
  check('snapshot svg 以 <svg 开头', typeof svg === 'string' && svg.trimStart().startsWith('<svg'), typeof svg === 'string' ? svg.slice(0, 40) : '');

  // ⑤b world_state（P1 感知）：字段齐、位置与 look 一致、availableActs 非空且不含 wave
  worldConn.send({ t: 'cmd', id: 'c-state', op: 'state', args: { agentId } });
  const stateAck = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-state', 8000, 'state 回执');
  const st = stateAck.data ?? {};
  const STATE_FIELDS = ['position', 'zone', 'time', 'weather', 'facing',
    'nearbyBuildings', 'nearbyNpcs', 'interactables', 'availableActs', 'tick'];
  const missing = STATE_FIELDS.filter((k) => !Object.prototype.hasOwnProperty.call(st, k));
  check('world_state → ok:true 且字段齐全', stateAck.ok === true && missing.length === 0,
    missing.length ? `缺 ${missing.join(',')}` : `zone=${st.zone} acts=${(st.availableActs || []).length}`);
  check('world_state.position 是三元组且与 look 同源', Array.isArray(st.position) && st.position.length === 3,
    JSON.stringify(st.position));
  check('world_state.availableActs 非空且不含 wave（与 emote 白名单同源）',
    Array.isArray(st.availableActs) && st.availableActs.length > 0 && !st.availableActs.includes('wave'),
    `acts=${JSON.stringify(st.availableActs)}`);
  check('world_state.nearbyBuildings 是数组（demo 场景可为空）', Array.isArray(st.nearbyBuildings),
    `buildings=${Array.isArray(st.nearbyBuildings) ? st.nearbyBuildings.length : '非数组'}`);

  worldConn.send({ t: 'cmd', id: 'c-say', op: 'say', args: { agentId, text: '你好，我是端到端验证' } });
  const sayAck = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-say', 6000, 'say 回执');
  check('say → ok:true', sayAck.ok === true, JSON.stringify(sayAck).slice(0, 120));

  // ⑥b 关键：say 之后**画面上**要真的出现气泡（数据层写了不算数）。
  // 这是 2026-12-02 修的 bug：world.say() 写了 actor.bubble，但渲染层 update() 不读它，
  // 结果 Agent 说话"数据在、画面没有"。这条断言锁住"数据→画面"这条线。
  let bubbleSeen = 0;
  for (let i = 0; i < 20; i++) {
    await sleep(100);
    bubbleSeen = await page.evaluate(() => {
      const d = window.__bridgeDebug;
      return d && typeof d.bubbleCount === 'function' ? d.bubbleCount() : -1;
    });
    if (bubbleSeen > 0) break;
  }
  check('say 之后画面上出现气泡（渲染层真的显示，不只是数据层）', bubbleSeen > 0,
    `__bridgeDebug.bubbleCount()=${bubbleSeen}`);

  // ⑥c 语音：world_voice 之后，按 V 应该能播到"最近那个"的语音，并出一行小字。
  // 用一个**本地可解析但不会真的出声**的 https 地址（headless 里音频被静音，
  // 我们断言的是"挑中了正确的 actor + 字幕出现"，不是"听到了声音"）。
  const VOICE_URL = 'https://example.com/e2e-voice.mp3';
  // `ms` 给足 60s：E2E 在 voice 和按 V 之间还有几个 await（含一次坏请求往返），
  // 默认 6s 窗口在慢机器上会被等过期——那不是 bug，是测试节奏问题。
  worldConn.send({ t: 'cmd', id: 'c-voice', op: 'voice', args: { agentId, url: VOICE_URL, text: '这是语音转写', ms: 60000 } });
  const voiceAck = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-voice', 6000, 'voice 回执');
  check('voice → ok:true', voiceAck.ok === true, JSON.stringify(voiceAck).slice(0, 160));

  // 非 https 必须被拒
  worldConn.send({ t: 'cmd', id: 'c-voice-bad', op: 'voice', args: { agentId, url: 'http://insecure/a.mp3' } });
  const voiceBad = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-voice-bad', 6000, 'voice 坏回执');
  check('voice(http://) → 被拒（只收 https）', voiceBad.ok === false, JSON.stringify(voiceBad).slice(0, 140));

  // 按 V 之前先确认语音还在（诊断口 voices()），过期就重发一次——
  // 这样失败信息能区分"没写进去"和"测试太慢过期了"。
  const voiceAlive = await page.evaluate(() => {
    const d = window.__bridgeDebug;
    const v = d && typeof d.voices === 'function' ? d.voices() : null;
    return v ? v.actors.some((a) => a.voice && !a.voice.expired) : false;
  });
  check('按 V 之前语音仍在有效期内', voiceAlive, 'voices() 里找不到未过期的语音（可能过期了或没写进去）');

  // 按 V：挑最近的语音 + 出字幕。用真实键盘事件，走 main.ts 的 onVoiceKey。
  //
  // 为什么不用 `page.keyboard.press('KeyV')`：headless Chromium 里这条**不会**把 keydown
  // 送到 window（实测 code=TIMEOUT，页面无焦点）。而 `dispatchEvent(new KeyboardEvent(...))`
  // 产生的事件与真实按键在 `event.code`/`event.key` 上完全一致，正好测的是 handler 逻辑。
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV', key: 'v', bubbles: true }));
  });
  await sleep(400);
  const voiceState = await page.evaluate(() => {
    const d = window.__bridgeDebug;
    return d && typeof d.voiceDebug === 'function' ? d.voiceDebug() : null;
  });
  check('按 V 后挑中了最近的语音（voiceDebug.lastPick 非空）',
    Boolean(voiceState && voiceState.lastPick && voiceState.lastPick.url === 'https://example.com/e2e-voice.mp3'),
    JSON.stringify(voiceState?.lastPick ?? null).slice(0, 160));
  check('按 V 后字幕出现"一行小字"（含说话人名字）',
    Boolean(voiceState && typeof voiceState.lastSubtitle === 'string' && voiceState.lastSubtitle.includes('端到端')),
    JSON.stringify(voiceState?.lastSubtitle ?? null).slice(0, 160));

  // ⑥d 下行事件：**真人说话**也要推成 heard（这是轮询模型做不到的核心能力）。
  // 做法：让页面里的"玩家"（heroId）调用 world.say()，桥接应订阅到 actor:say 并推 evt。
  // ⚠ 注意：世界里的日程 NPC 也会自己说话（也会推 heard），所以这里必须**按文本精确匹配**
  // 玩家那句，不能"取最后一条 heard"——否则会抓到 NPC 的台词（实测踩过）。
  const PLAYER_LINE = '我是真人玩家-ZZZ';
  await page.evaluate((line) => {
    const d = window.__bridgeDebug;
    if (d && typeof d.sayAsPlayer === 'function') d.sayAsPlayer(line);
  }, PLAYER_LINE);
  let heardEvt = null;
  for (let i = 0; i < 25; i++) {
    await sleep(100);
    const evts = worldConn.inbox.filter((m) => m.t === 'evt' && m.kind === 'heard' && m.text === PLAYER_LINE);
    if (evts.length > 0) { heardEvt = evts[evts.length - 1]; break; }
  }
  check('真人说话 → 桥接推出 heard 事件（含说话人/文本/nearby 距离表）',
    Boolean(heardEvt) && heardEvt.text === PLAYER_LINE && Array.isArray(heardEvt.nearby),
    JSON.stringify(heardEvt ?? null).slice(0, 200));

  worldConn.send({ t: 'cmd', id: 'c-leave', op: 'leave', args: { agentId } });
  const leaveAck = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-leave', 6000, 'leave 回执');
  check('leave → ok:true', leaveAck.ok === true, JSON.stringify(leaveAck).slice(0, 120));

  await sleep(300);
  worldConn.send({ t: 'cmd', id: 'c-look-after', op: 'look', args: { agentId } });
  const afterAck = await worldConn.take((m) => m.t === 'ack' && m.id === 'c-look-after', 6000, 'leave 后 look');
  check('leave 后 look → ok:false 且 reason=not_in_world', afterAck.ok === false && afterAck.reason === 'not_in_world', JSON.stringify(afterAck).slice(0, 160));

  check('全程无 pageerror', pageErrors === 0, `pageerror=${pageErrors}`);

  // ⑦ 寻路（2026-12-02）：换到**真实城市场景**（futian，有楼有路），验证
  // goto(landmarkId) 走 A* 而不是直线——这是"不给几何坐标也能走"的核心。
  // 为什么单独开一个页面：demo 场景没有城市数据，A* 无从谈起。
  console.log('[e2e] 切到城市场景验证寻路…');
  worldConn = null; // 旧连接会被新页面顶掉
  const cityUrl = `${WORLD_URL}?agents=1&bridge=http://127.0.0.1:${GW_PORT}&bridgeToken=${TOKEN}&scene=futian`;
  await page.goto(cityUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });

  let hello2 = null;
  for (let i = 0; i < 180 && !hello2; i++) {
    if (worldConn) { try { hello2 = await worldConn.take((m) => m.t === 'hello', 500, 'hello'); } catch { /* 等 */ } }
    await sleep(500);
  }
  check('城市场景（futian）世界页连上并 hello', Boolean(hello2), hello2 ? `world=${hello2.world}` : '未收到 hello');
  if (hello2) {
    check('hello.world = futian（真实城市场景）', hello2.world === 'futian', `world=${hello2.world}`);
    const aid = 'e2e-city-1';
    worldConn.send({ t: 'cmd', id: 'cc-enter', op: 'enter', args: { agentId: aid, name: '寻路者' } });
    const ce = await worldConn.take((m) => m.t === 'ack' && m.id === 'cc-enter', 15000, 'enter 回执');
    check('城市场景 enter → ok', ce.ok === true, JSON.stringify(ce).slice(0, 160));

    // 读 world_state 拿一个真实地标（nearbyBuildings 或 places）
    worldConn.send({ t: 'cmd', id: 'cc-state', op: 'state', args: { agentId: aid } });
    const st = await worldConn.take((m) => m.t === 'ack' && m.id === 'cc-state', 10000, 'state 回执');
    const bldgs = st.data?.nearbyBuildings ?? [];
    check('城市场景 world_state 有 nearbyBuildings（有楼可寻路）', bldgs.length > 0, `buildings=${bldgs.length}`);

    if (bldgs.length > 0) {
      // 用最近那栋楼的 id 作 landmarkId（nearbyBuildings 的 id 就是建筑 id）
      const lmId = bldgs[0].id;
      worldConn.send({ t: 'cmd', id: 'cc-goto', op: 'goto', args: { agentId: aid, landmarkId: lmId } });
      const g = await worldConn.take((m) => m.t === 'ack' && m.id === 'cc-goto', 15000, 'goto 回执');
      check('goto(landmarkId) → ok:true 且 path=astar（真的寻路了，不是直线）',
        g.ok === true && g.data?.path === 'astar', JSON.stringify(g).slice(0, 220));
      check('goto(landmarkId) → 至少 1 个 waypoint', g.ok === true && (g.data?.waypoints ?? 0) >= 1,
        `waypoints=${g.data?.waypoints}`);

      // 不存在的 landmarkId → out_of_range
      worldConn.send({ t: 'cmd', id: 'cc-goto-bad', op: 'goto', args: { agentId: aid, landmarkId: 'no-such-landmark-zzz' } });
      const gb = await worldConn.take((m) => m.t === 'ack' && m.id === 'cc-goto-bad', 8000, 'goto 坏回执');
      check('goto(不存在的地标) → ok:false 且 reason=out_of_range',
        gb.ok === false && gb.reason === 'out_of_range', JSON.stringify(gb).slice(0, 160));
    }
  }
}