#!/usr/bin/env node
// Finite client only. The main agent owns the scratch database and every service.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { terminal, validateAcceptance, validateCachedOutcome, scrub } from './verify-embodied-agent-v1.mjs';

const SCENE = 'residential-dining', GUEST = 'p:guest';
const must = (condition, message) => { if (!condition) throw new Error(message); };
const dist = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
const point = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);
const reason = (r) => r?.reason_code ?? r?.reason ?? r?.error;
class Blocked extends Error {}

export function stableState(s) {
  return {
    room_id: s.room_id,
    actors: Object.fromEntries(Object.entries(s.actors).map(([id, a]) => [id, {
      agent_id: a.agent_id, avatar_id: a.avatar_id, phase: a.phase,
      seat_id: a.current_seat_id ?? a.seat_id, held: a.held_object_id ?? a.held_item_id ?? null,
    }])),
    seats: Object.fromEntries(Object.entries(s.seats).map(([id, a]) => [id, a.holder_id])),
    objects: Object.fromEntries(Object.entries(s.objects).map(([id, a]) => [id, a.holder_id])),
  };
}
export function validatePair(a, b) {
  must(a.connected && b.connected, 'both room connections must be live');
  must(typeof a.room_id === 'string' && a.room_id.length > 0 && a.room_id === b.room_id, 'room_id differs or missing');
  must(a.role === 'host' && b.role === 'guest', 'gateway roles must be host/guest');
  assert.deepEqual(stableState(a), stableState(b), 'two independently observed rooms disagree');
}
function local(value, label) {
  if (!value) throw new Blocked(`missing ${label}`);
  const u = new URL(value);
  must(['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname), `${label} must be local HTTP`);
  must(!u.username && !u.password && !u.search && !u.hash, `${label} must not contain credentials/query/fragment`);
  return u;
}
// Never retain full WebSocket frames: room_ready contains a secret resume ticket.
export function frameSummary(frame) {
  return Object.fromEntries(['t', 'role', 'roomId', 'proto', 'action', 'ok', 'reason']
    .filter((key) => ['string', 'boolean', 'number'].includes(typeof frame[key]))
    .map((key) => [key, frame[key]]));
}

export function guestIntent(frame) {
  must(frame?.t === 'guest_action' && typeof frame.id === 'string' && /^[\w.-]{1,96}$/.test(frame.id), 'invalid guest action identity');
  must(['join', 'leave', 'approach', 'sit', 'stand', 'take', 'place'].includes(frame.action), 'invalid guest action');
  must(frame.target === null || typeof frame.target === 'string' || Number.isInteger(frame.target), 'invalid guest target');
  // Only this credential-free intent is retained or replayed, never an arbitrary captured frame.
  must(Object.keys(frame).every((key) => ['t', 'id', 'action', 'target'].includes(key)), 'unexpected guest intent field');
  return { t: 'guest_action', id: frame.id, action: frame.action, target: frame.target };
}

// Runs before B's production code, on initial load and every subsequent tab/reload.
// Proxy preserves the native constructor, prototype, static constants and event behavior.
export function installDiningSocketProbe() {
  if (Object.hasOwn(window, '__v2DiningSocket')) return;
  const NativeWebSocket = window.WebSocket;
  let current = null;
  Object.defineProperty(window, '__v2DiningSocket', { get: () => current });
  window.WebSocket = new Proxy(NativeWebSocket, {
    construct(Target, args, NewTarget) {
      const socket = Reflect.construct(Target, args, NewTarget);
      if (new URL(String(args[0]), window.location.href).pathname === '/bridge/residential-dining') {
        current = socket;
        socket.addEventListener('close', () => { if (current === socket) current = null; });
      }
      return socket;
    },
  });
}

export async function main(env = process.env, argv = process.argv.slice(2)) {
  if (argv.includes('--self-test')) return selfTest();
  if (argv.includes('--help')) {
    console.log('Main-owned entry: node scripts/verify/run-embodied-agent-local.mjs <artifact> scripts/verify/verify-embodied-agent-v2.mjs\nStandalone requires AIO_BASE_URL DINING_URL DINING_GATEWAY_URL AIO_EMBODIED_EVIDENCE_DIR. --self-test is offline. No services are started.');
    return 0;
  }
  const runId = randomUUID(), browsers = [], contexts = [], pages = [], sockets = [], secrets = new Set(), guestTraffic = [];
  const report = { version: 2, run_id: runId, services_started: [], cases: [], frames: [], receipts: [], screenshots: [],
    manual_visual_review: 'pending', live_model: 'not_run', browser_instances: 0, cleanup: [] };
  let aio, dining, gateway, output, agent, owner, ownerB, stranger, otherAgent, entity, cursor = 0, entered = false;
  const ownerPages = [];
  const timeout = Number(env.AIO_EMBODIED_TIMEOUT_MS || 60000);
  let a, b, oldGuestTake, originalGuestResult;
  const safe = (value) => {
    let s = JSON.stringify(scrub(value));
    for (const secret of secrets) if (secret) s = s.split(secret).join('[redacted]');
    return JSON.parse(s);
  };
  const check = async (id, fn) => {
    const row = { id, status: 'running' }; report.cases.push(row);
    try { row.evidence = safe(await fn()); row.status = 'pass'; }
    catch (e) { row.status = e instanceof Blocked ? 'blocked' : 'fail'; row.detail = safe(e.message.slice(0, 700)); throw e; }
    finally { console.log(`${row.status.toUpperCase()} ${id}`); }
  };
  async function wait(fn, label, limit = timeout) {
    const until = Date.now() + limit;
    do { const value = await fn(); if (value) return value; await delay(200); } while (Date.now() < until);
    throw new Error(`timeout: ${label}`);
  }
  async function api(path, { cookie, token, data, method = 'GET' } = {}) {
    const r = await fetch(new URL(path, aio), { method, redirect: 'error', headers: {
      ...(cookie ? { cookie } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(data !== undefined ? { 'content-type': 'application/json' } : {}),
    }, body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(15000) });
    return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
  }
  async function register(suffix) {
    const password = `${randomUUID()}-Aa9!`; secrets.add(password);
    const email = `v2${runId.slice(0, 8)}${suffix}@example.test`;
    const r = await api('/api/auth/register', { method: 'POST', data: {
      email, display_name: `联机验收${suffix}`, password,
      ...(env.AIO_EMBODIED_REGISTER_CODE ? { invite_code: env.AIO_EMBODIED_REGISTER_CODE } : {}),
    } });
    if ([400, 403, 429, 503].includes(r.status)) throw new Blocked(`registration unavailable HTTP ${r.status}`);
    must(r.status === 200 && r.body?.me?.id, 'real registration failed');
    const sid = r.headers.get('set-cookie')?.match(/(?:^|,\s*)sid=([^;]+)/)?.[1];
    must(sid, 'registration lacks session'); secrets.add(sid);
    return { id: r.body.me.id, cookie: `sid=${sid}`, sid, email, password };
  }
  async function independentLogin(account) {
    const r = await api('/api/auth/login', { method: 'POST', data: { email: account.email, password: account.password } });
    if (r.status === 429) throw new Blocked('normal second login rate limited');
    must(r.status === 200 && String(r.body?.me?.id) === String(account.id), 'independent owner login failed');
    const sid = r.headers.get('set-cookie')?.match(/(?:^|,\s*)sid=([^;]+)/)?.[1];
    must(sid && sid !== account.sid, 'B must receive a distinct real session'); secrets.add(sid);
    return { id: account.id, sid, cookie: `sid=${sid}` };
  }
  async function createAgent(account, label) {
    const r = await api('/api/agents', { cookie: account.cookie, method: 'POST', data: { display_name: label } });
    must(r.status === 200 && r.body?.agent?.id && /^qqa_/.test(r.body.token), 'real Agent/token creation failed');
    secrets.add(r.body.token); if (r.body.login?.password) secrets.add(r.body.login.password);
    const result = { id: r.body.agent.id, token: r.body.token };
    const enabled = await api(`/api/agents/${result.id}/world`, { cookie: account.cookie, method: 'PATCH', data: { allow: true } });
    must(enabled.status === 200 && enabled.body.canEnterWorld, 'world permission failed');
    const bound = await api(`/api/agents/${result.id}/embodiment`, { cookie: account.cookie, method: 'PATCH', data: { avatarId: 'deepseek-quiet' } });
    must(bound.status === 200, 'body binding failed');
    return result;
  }
  let rpcId = 0;
  async function call(name, args = {}, target = agent) {
    const read = name === 'world_state' || name === 'world_events';
    for (let attempt = 0; ; attempt++) {
      const r = await api('/mcp', { token: target.token, method: 'POST', data: {
        jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: { ...args, scene: SCENE } },
      } });
      const result = r.body?.result;
      const data = result?.structuredContent ?? JSON.parse(result?.content?.find((p) => p.type === 'text')?.text || '{}');
      const limited = r.status === 429 || /rate_limited/.test(reason(data) || '');
      if (read && attempt < 2 && (limited || r.status >= 500 || reason(data) === 'internal')) {
        const retryAfter = Number(data.retry_after_ms ?? Number(r.headers.get('retry-after')) * 1000) || 750;
        await delay(Math.min(12_000, retryAfter));
        continue;
      }
      if (limited) throw new Blocked(`${name}: rate limit`);
      must(r.status === 200 && !r.body?.error, `${name}: MCP transport/schema failure`);
      return { error: result?.isError === true, data };
    }
  }
  async function ok(name, args, target) {
    const r = await call(name, args, target); must(!r.error && r.data.accepted !== false, `${name}: ${reason(r.data)}`); return r.data;
  }
  const roomPath = (target) => `/api/agents/${target.id}/embodiment/room`;
  function signedUrl(ticket) {
    must(typeof ticket?.url === 'string', 'owner ticket lacks URL'); secrets.add(ticket.url);
    const u = new URL(ticket.url);
    for (const params of [u.searchParams, new URLSearchParams(u.hash.slice(1))])
      for (const [key, value] of params) if (/token|ticket|secret|resume/i.test(key)) secrets.add(value);
    must(u.origin === dining.origin && u.pathname === dining.pathname && u.searchParams.get('shared') === '1', 'signed product URL lacks shared mode or wrong artifact');
    return u.href;
  }
  async function observe(page) {
    const s = await page.evaluate(() => window.embodiedAgentV1?.snapshot?.());
    must(s?.scene === SCENE && s.actors && s.seats && s.objects && s.executions, 'missing real embodiedAgentV1 observation'); return s;
  }
  async function connected(page, role) {
    return wait(async () => {
      const s = await page.evaluate(() => window.embodiedAgentV1?.snapshot?.());
      return s?.connected && s.role === role && s.room_id ? s : false;
    }, `${role} signed shared room ready`);
  }
  async function pair() {
    return wait(async () => {
      const [sa, sb] = await Promise.all([observe(a), observe(b)]);
      try { validatePair(sa, sb); } catch { return false; }
      return [sa, sb];
    }, 'A/B stable room identity, actors and ownership converge');
  }
  async function visual(page, actorId = entity, objectId = null) {
    const v = await page.evaluate(({ actorId, objectId }) => {
      const obs = window.embodiedAgentV1, raw = obs?.inspect?.(actorId);
      if (!raw?.root || !raw.vrm || !raw.scene || !raw.renderer) return null;
      const { root, vrm, scene, renderer } = raw;
      const pos = (node) => node.getWorldPosition(node.position.clone()).toArray();
      let meshes = 0, skins = 0, visible = true;
      root.traverse((node) => { if (node.isMesh) meshes++; if (node.isSkinnedMesh) skins++; });
      for (let node = root; node; node = node.parent) if (!node.visible) visible = false;
      const bone = (name) => vrm.humanoid?.getRawBoneNode(name) ?? vrm.humanoid?.getNormalizedBoneNode(name);
      const bones = ['hips', 'spine', 'chest', 'neck', 'head', 'leftUpperArm', 'rightUpperArm'].map(bone).filter(Boolean);
      const item = objectId && obs.snapshot().objects[objectId];
      const mesh = item?.object_uuid && scene.getObjectByProperty('uuid', item.object_uuid);
      let itemVisible = Boolean(mesh); for (let node = mesh; node; node = node.parent) if (!node.visible) itemVisible = false;
      return { root_uuid: root.uuid, position: pos(root), hips: bone('hips') ? pos(bone('hips')) : null,
        actual_vrm: Boolean(vrm.humanoid && vrm.scene && root.getObjectByProperty('uuid', vrm.scene.uuid)),
        in_scene: scene.getObjectByProperty('uuid', root.uuid) === root, visible, meshes, skins,
        frame: renderer.info?.render?.frame, pose: bones.flatMap((node) => node.quaternion.toArray()),
        object: mesh ? { stable_id: objectId, uuid: mesh.uuid, xyz: pos(mesh), visible: itemVisible } : null };
    }, { actorId, objectId });
    must(v?.actual_vrm && v.in_scene && v.visible && v.meshes > 0 && v.skins > 0 && point(v.position) && point(v.hips) && Number.isFinite(v.frame), 'actual visible skinned VRM missing');
    if (objectId) must(v.object?.visible && point(v.object.xyz), 'actual visible cup mesh missing');
    return v;
  }
  function track(page, side) {
    pages.push(page);
    page.on('pageerror', (e) => report.cases.push({ id: `${side}_pageerror`, status: 'fail',
      detail: safe(`${e.name}: ${e.message}`.slice(0, 400)) }));
    page.on('websocket', (ws) => {
      if (!new URL(ws.url()).pathname.endsWith('/bridge/residential-dining')) return;
      const record = { side, received: 0, closed: false }; sockets.push(record);
      function guestFrame(payload, direction) {
        try {
          const frame = JSON.parse(String(payload));
          if (frame.t === 'guest_action' && ((side === 'B' && direction === 'sent') || (side === 'A' && direction === 'received'))) {
            guestTraffic.push({ side, direction, frame: guestIntent(frame) });
          } else if (frame.t === 'guest_result' && typeof frame.id === 'string' && typeof frame.ok === 'boolean'
              && ((side === 'B' && direction === 'received') || (side === 'A' && direction === 'sent'))) {
            guestTraffic.push({ side, direction, frame: { t: frame.t, id: frame.id, ok: frame.ok,
              ...(typeof frame.reason === 'string' ? { reason: frame.reason } : {}) } });
          }
        } catch { /* Do not retain malformed frames or fields outside the intent/result whitelist. */ }
      }
      ws.on('framesent', ({ payload }) => guestFrame(payload, 'sent'));
      ws.on('framereceived', ({ payload }) => {
        guestFrame(payload, 'received');
        try {
          const frame = JSON.parse(String(payload)); record.received++;
          // Do not log URL, raw frames, checkpoints, views, or recovery credentials.
          if (typeof frame.resume === 'string') secrets.add(frame.resume);
          if (['room_ready', 'ready', 'guest_result', 'guest_presence'].includes(frame.t)) report.frames.push({ side, ...frameSummary(frame) });
        } catch { /* Non-JSON traffic carries no acceptance evidence. */ }
      });
      ws.on('close', () => { record.closed = true; report.frames.push({ side, t: 'socket_closed' }); });
    });
  }
  async function shot(label, camera = 'room') {
    for (const [side, page] of [['A', a], ['B', b]]) {
      if (camera !== 'room') await page.locator(`[data-camera="${camera}"]`).click();
      const name = `${label}-${side}.png`; await page.screenshot({ path: join(output, name) }); report.screenshots.push(name);
      if (camera !== 'room') await page.locator('[data-camera="room"]').click();
    }
  }
  const command = (action, target_id) => ({ action_id: `v2-${randomUUID()}`, action, target_id });
  async function finish(cmd, from, sample) {
    const result = await wait(async () => {
      if (sample) await sample();
      const data = await ok('world_events', { since: from });
      must(data.gap !== true && Number.isSafeInteger(data.next_since) && data.next_since >= from, 'event history gap/cursor regression');
      const done = terminal(data.events, cmd, from);
      if (!done) { await delay(600); return false; }
      cursor = Math.max(cursor, data.next_since); return done;
    }, `terminal ${cmd.action}`);
    report.receipts.push(result); return result;
  }
  async function action(actionName, target, sample) {
    const cmd = command(actionName, target), from = cursor;
    validateAcceptance(await ok('world_interact', cmd), cmd);
    return { cmd, from, done: await finish(cmd, from, sample) };
  }
  async function humanClick(selector, condition, label) {
    await b.locator(selector).click({ timeout: 10000 });
    return wait(async () => { const s = await observe(b); return condition(s) && !s.actors[GUEST]?.busy ? s : false; }, label);
  }
  async function mcpConsistent(sa) {
    const state = await ok('world_state');
    must(state.entity_id === entity && state.avatar_id === 'deepseek-quiet', 'MCP identity/body mismatch');
    for (const item of state.interactables) {
      const expected = sa.seats[item.id] ?? sa.objects[item.id];
      must(expected, `MCP unknown physical item ${item.id}`);
      assert.equal(item.occupied_by ?? null, expected.holder_id ?? expected.reserved_by ?? null, `MCP ownership differs ${item.id}`);
    }
    must(state.interactables.length >= 6, 'MCP omitted dining objects');
    return state;
  }
  async function heldProof(objectId, holder, before) {
    await wait(async () => {
      const [sa, sb] = await pair(); return sa.objects[objectId]?.holder_id === holder && sb.objects[objectId]?.holder_id === holder;
    }, `${objectId} ownership on both browsers`);
    const proof = await wait(async () => {
      const values = await Promise.all([visual(a, holder, objectId), visual(b, holder, objectId)]);
      return dist(values[0].object.xyz, values[1].object.xyz) < .04 ? values : false;
    }, 'independently rendered cup coordinates converge');
    proof.forEach((v, i) => {
      must(v.object.uuid === before[i].object.uuid, `browser ${i} replaced the cup mesh`);
      must(dist(v.object.xyz, before[i].object.xyz) > .05, `browser ${i} cup did not actually move`);
      must(dist(v.object.xyz, v.hips) < 1.2, `browser ${i} cup is not near its holder`);
    });
    await mcpConsistent((await pair())[0]); return proof;
  }
  try {
    await check('environment', async () => {
      aio = local(env.AIO_BASE_URL, 'AIO_BASE_URL'); dining = local(env.DINING_URL, 'DINING_URL'); gateway = local(env.DINING_GATEWAY_URL, 'DINING_GATEWAY_URL');
      if (!env.AIO_EMBODIED_EVIDENCE_DIR) throw new Blocked('missing AIO_EMBODIED_EVIDENCE_DIR');
      must(Number.isFinite(timeout) && timeout >= 1000 && timeout <= 180000, 'invalid timeout');
      output = resolve(env.AIO_EMBODIED_EVIDENCE_DIR); await mkdir(output, { recursive: true });
      return { local_services_only: true, no_services_started: true };
    });
    const { chromium } = await import('playwright');
    await check('two_real_browser_processes_and_owner_sessions', async () => {
      owner = await register('a'); stranger = await register('b');
      ownerB = await independentLogin(owner);
      agent = await createAgent(owner, '联机验收Agent'); otherAgent = await createAgent(stranger, '隔离验收Agent');
      for (let i = 0; i < 2; i++) {
        const browser = await chromium.launch({ headless: env.AIO_EMBODIED_HEADLESS !== '0',
          ...(env.CHROMIUM_PATH ? { executablePath: env.CHROMIUM_PATH } : { channel: 'chrome' }) });
        browsers.push(browser); report.browser_instances++;
        const ctx = await browser.newContext({ viewport: { width: 1024, height: 640 }, deviceScaleFactor: 1 });
        contexts.push(ctx);
        if (i === 1) await ctx.addInitScript(installDiningSocketProbe);
        await ctx.addCookies([{ name: 'sid', value: i === 0 ? owner.sid : ownerB.sid, url: aio.origin, httpOnly: true, sameSite: 'Lax' }]);
        const ui = await ctx.newPage();
        await ui.goto(aio.href, { waitUntil: 'domcontentloaded' });
        const me = await ui.evaluate(async () => { const r = await fetch('/api/me'); return { status: r.status, id: (await r.json()).id }; });
        must(me.status === 200 && String(me.id) === String(owner.id), 'browser owner session mismatch');
        await ui.evaluate((value) => { localStorage.setItem('v2-isolation', value); sessionStorage.setItem('v2-isolation', value); }, String(i));
        ownerPages.push(ui);
      }
      must(browsers[0] !== browsers[1], 'must launch two Browser instances, not two contexts');
      must(await ownerPages[0].evaluate(() => localStorage.getItem('v2-isolation')) === '0', 'browser storage crossed processes');
      return { launch_calls: 2, independent_storage: true, distinct_login_sessions: true, B_login_path: '/api/auth/login', owner_id: owner.id, agent_id: agent.id, other_owner_id: stranger.id };
    });
    await check('both_product_entries_open_the_same_signed_room', async () => {
      async function openOwnerRoom(index, role) {
        const ui = ownerPages[index];
        const side = index === 0 ? 'A' : 'B';
        await ui.getByRole('button', { name: '我的', exact: true })
          .or(ui.getByRole('tab', { name: '我的', exact: true })).filter({ visible: true }).first().click();
        await ui.getByRole('button', { name: /^我的 AI/ }).click();
        const response = ui.waitForResponse((r) => new URL(r.url()).pathname === roomPath(agent) && r.request().method() === 'POST');
        const opened = contexts[index].waitForEvent('page');
        await ui.getByRole('button', { name: '进入住宅', exact: true }).click();
        const ticket = await response;
        must(ticket.ok(), `${side} product room button failed`);
        const expected = signedUrl(await ticket.json());
        const room = await opened;
        track(room, side);
        // Windows can report DOMContentLoaded for the initial about:blank.
        await wait(() => room.url() === expected, `${side} product popup reaches signed URL`, 15000);
        await room.waitForLoadState('domcontentloaded');
        await connected(room, role);
        return room;
      }
      a = await openOwnerRoom(0, 'host');
      b = await openOwnerRoom(1, 'guest');
      const entry = await ok('world_enter'); entity = entry.entity_id; entered = true;
      must(typeof entity === 'string' && entry.avatar_id === 'deepseek-quiet', 'MCP entry identity/body incorrect');
      await wait(async () => { const [sa, sb] = await pair(); return sa.actors[entity]?.avatar_ready && sb.actors[entity]?.avatar_ready; }, 'actual Agent loaded on both browsers');
      cursor = (await ok('world_events', { since: 0 })).next_since;
      const initial = await Promise.all([visual(a), visual(b)]);
      const animated = await wait(async () => {
        const now = await Promise.all([visual(a), visual(b)]);
        return now.every((v, i) => v.frame > initial[i].frame && v.pose.some((q, k) => Math.abs(q - initial[i].pose[k]) > 1e-6)) ? now : false;
      }, 'VRM idle and renderer advance independently');
      await shot('01-shared-vrm'); return { room_id: (await pair())[0].room_id, entity_id: entity, visual: animated, entry_A: 'product UI', entry_B: 'product UI with independent login' };
    });
    await check('authorization_and_separate_owner_room', async () => {
      const foreign = await api(roomPath(agent), { cookie: stranger.cookie, method: 'POST' });
      const anonymous = await api(roomPath(agent), { method: 'POST' });
      must(foreign.status === 404 && anonymous.status === 401, 'foreign/anonymous owner signed another Agent room');
      const r = await api(roomPath(otherAgent), { cookie: stranger.cookie, method: 'POST' }); must(r.status === 200, 'other owner cannot sign own Agent');
      const ctx = await browsers[1].newContext(); contexts.push(ctx);
      await ctx.addCookies([{ name: 'sid', value: stranger.sid, url: aio.origin, httpOnly: true, sameSite: 'Lax' }]);
      const page = await ctx.newPage(); track(page, 'other'); await page.goto(signedUrl(r.body), { waitUntil: 'domcontentloaded' });
      const other = await connected(page, 'host'); const original = (await pair())[0];
      must(other.room_id !== original.room_id, 'different Agents shared a room_id');
      must(!other.actors[entity], 'other room leaked first Agent');
      const entry = await ok('world_enter', {}, otherAgent); must(entry.entity_id !== entity, 'other Agent reused first entity');
      const own = await ok('world_state', {}, otherAgent); must(own.entity_id === entry.entity_id && !own.people?.some((p) => p.entity_id === entity), 'MCP cross-room identity leak');
      must(!(await observe(a)).actors[entry.entity_id] && !(await observe(b)).actors[entry.entity_id], 'different Agent entered original room');
      await ok('world_leave', {}, otherAgent); await ctx.close();
      // Upgrade denial uses only unauthenticated, deliberately invalid client credentials.
      const { default: WebSocket } = await import('ws');
      const rejects = [];
      for (const query of ['shared=1', 'shared=1&resume=invalid-v2-resume']) {
        const url = new URL('/bridge/residential-dining?' + query, gateway); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        rejects.push(await new Promise((resolveProbe, reject) => {
          const socket = new WebSocket(url); const timer = setTimeout(() => { socket.terminate(); reject(new Error('unauthorized upgrade timeout')); }, 5000);
          const done = (status) => { clearTimeout(timer); socket.terminate(); resolveProbe(status); };
          socket.once('open', () => { clearTimeout(timer); socket.close(); reject(new Error('unauthorized WebSocket upgraded')); });
          socket.once('unexpected-response', (_req, response) => { response.resume(); done(response.statusCode); });
          socket.once('error', () => { clearTimeout(timer); reject(new Error('upgrade network failure is not authorization evidence')); });
        }));
      }
      must(rejects.every((status) => [401, 403].includes(status)), 'invalid upgrade must fail authorization');
      return { anonymous: anonymous.status, foreign: foreign.status, distinct_room_ids: [original.room_id, other.room_id], unauthenticated_upgrade: rejects };
    });
    await check('B_real_buttons_preempt_moving_agent_and_MCP_matches', async () => {
      const current = await observe(b);
      if (!current.actors[GUEST]) await humanClick('#guest', (s) => Boolean(s.actors[GUEST]), 'B joins human guest');
      const selector = b.locator('#actor');
      if (await selector.isVisible()) await selector.selectOption('guest');
      else must(await selector.inputValue() === 'guest', 'B controls wrong actor');
      await pair(); const start = await visual(a), cmd = command('approach', 'seat:0'), from = cursor;
      validateAcceptance(await ok('world_interact', cmd), cmd);
      const moving = await wait(async () => {
        const s = await observe(a), v = await visual(a);
        return s.actors[entity]?.busy && dist(start.position, v.position) >= .1 && s.seats['seat:0']?.holder_id === null ? v : false;
      }, 'Agent in-flight before B steals seat');
      const guestStart = await Promise.all([visual(a, GUEST), visual(b, GUEST)]);
      await humanClick('#actors [data-seat-id="seat:0"]', (s) => s.seats['seat:0']?.holder_id === GUEST, 'B walks to left seat');
      const guestStanding = await Promise.all([visual(a, GUEST), visual(b, GUEST)]);
      await humanClick('#do-sit', (s) => s.actors[GUEST]?.phase === 'seated', 'B sits via real button');
      const done = await finish(cmd, from); must(!done.ok && done.reason === 'seat_in_use', 'Agent did not lose race with seat_in_use');
      const [sa] = await pair(); must(sa.seats['seat:0'].holder_id === GUEST, 'B did not hold left seat'); await mcpConsistent(sa);
      const seated = await Promise.all([visual(a, GUEST), visual(b, GUEST)]);
      seated.forEach((v, i) => {
        must(dist(guestStart[i].position, v.position) > .1, `B actor mesh did not move browser ${i}`);
        must(v.hips[1] < guestStanding[i].hips[1] - .1, `B hips did not descend browser ${i}`);
        must(Math.abs(v.hips[1] - sa.seats['seat:0'].hip_y) <= .035, 'B hips differ from chair sample');
      });
      await shot('02-B-seated'); return { cmd, done, moving, guestStanding, seated };
    });
    await check('B_same_cup_mesh_and_Agent_other_seat_cup', async () => {
      const beforeGuest = await Promise.all([visual(a, GUEST, '0:cup'), visual(b, GUEST, '0:cup')]);
      const trafficFrom = guestTraffic.length;
      await humanClick('#do-cup', (s) => s.objects['0:cup']?.holder_id === GUEST, 'B takes cup');
      oldGuestTake = await wait(() => guestTraffic.slice(trafficFrom).find((r) => r.side === 'B' && r.direction === 'sent'
        && r.frame.t === 'guest_action' && r.frame.action === 'take' && r.frame.target === '0:cup')?.frame, 'capture actual B button take frame');
      originalGuestResult = await wait(() => guestTraffic.slice(trafficFrom).find((r) => r.side === 'B' && r.direction === 'received'
        && r.frame.t === 'guest_result' && r.frame.id === oldGuestTake.id)?.frame, 'original B take result');
      must(originalGuestResult.ok === true, 'original guest take did not succeed');
      const guestHeld = await heldProof('0:cup', GUEST, beforeGuest);
      const start = await Promise.all([visual(a), visual(b)]), samples = [[], []];
      const walked = await action('approach', 'seat:1', async () => {
        const values = await Promise.all([visual(a), visual(b)]); values.forEach((v, i) => samples[i].push(v.position));
      }); must(walked.done.ok, 'Agent could not reach free right seat');
      const standing = await Promise.all([visual(a), visual(b)]);
      const sat = await action('sit', 'seat:1'); must(sat.done.ok, 'Agent sit failed');
      const [sa] = await pair(); const seated = await Promise.all([visual(a), visual(b)]);
      seated.forEach((v, i) => {
        must(dist(start[i].position, v.position) > .1 && samples[i].some((p) => dist(start[i].position, p) > .04 && dist(p, standing[i].position) > .04), `Agent gradual mesh walk missing browser ${i}`);
        must(v.hips[1] < standing[i].hips[1] - .1 && Math.abs(v.hips[1] - sa.seats['seat:1'].hip_y) <= .035, `Agent sitting hips missing browser ${i}`);
      });
      const blocked = await action('take', '0:cup');
      must(!blocked.done.ok && blocked.done.reason === 'dish_in_use', 'MCP did not respect the cup held by browser B');
      const [stillHeld] = await pair();
      must(stillHeld.objects['0:cup'].holder_id === GUEST && stillHeld.objects['1:cup'].holder_id === null,
        'rejected take changed cup ownership');
      const beforeAgent = await Promise.all([visual(a, entity, '1:cup'), visual(b, entity, '1:cup')]);
      const taken = await action('take', '1:cup'); must(taken.done.ok, 'Agent take failed');
      const agentHeld = await heldProof('1:cup', entity, beforeAgent);
      report.cached_action = { command: taken.cmd, terminal: taken.done };
      await shot('03-both-held');
      await shot('03-grip-detail', 'contact');
      return { guestHeld, agentHeld, standing, seated, occupied_cup_receipt: blocked.done, walk_samples: samples };
    });
    await check('normal_offline_online_B_refresh_A_refresh_and_old_action_receipt', async () => {
      const baseline = (await pair())[0], expected = stableState(baseline), old = report.cached_action;
      async function invariant() {
        const [sa, sb] = await pair(); assert.deepEqual(stableState(sa), expected); assert.deepEqual(stableState(sb), expected);
        must(sa.actors[entity]?.avatar_ready && sb.actors[entity]?.avatar_ready, 'restored Agent body not ready');
        await mcpConsistent(sa);
        return { A: sa.executions[old.command.action_id] ?? 0, B: sb.executions[old.command.action_id] ?? 0 };
      }
      const initialCounts = await invariant(); must(initialCounts.A === 1, 'take execution must be recorded exactly once');
      const priorB = sockets.filter((s) => s.side === 'B').length;
      await contexts[1].setOffline(true);
      await wait(async () => !(await observe(b)).connected, 'B normal offline signal');
      await contexts[1].setOffline(false); await connected(b, 'guest');
      await wait(() => sockets.filter((s) => s.side === 'B').length > priorB, 'new B WebSocket after offline');
      const onlineCounts = await invariant(); assert.deepEqual(onlineCounts, initialCounts);
      await b.reload({ waitUntil: 'domcontentloaded' }); await connected(b, 'guest');
      const guestCounts = await invariant(); assert.deepEqual(guestCounts, initialCounts);
      await a.reload({ waitUntil: 'domcontentloaded' }); await connected(a, 'host');
      const hostCounts = await invariant(); assert.deepEqual(hostCounts, initialCounts);
      const before = await pair(), retry = await ok('world_interact', old.command);
      validateCachedOutcome(retry, old.terminal);
      await delay(1500);
      const after = await pair();
      assert.deepEqual(after.map((s) => s.executions), before.map((s) => s.executions), 'old action_id executed again');
      assert.deepEqual(after.map(stableState), before.map(stableState), 'cached action changed physical ownership/identity');
      const events = await ok('world_events', { since: 0 });
      must(events.gap !== true && events.events.filter((e) => e.kind === 'action_done' && e.action_id === old.command.action_id).length === 1, 'retry created a duplicate terminal or history gap');
      const cups = await Promise.all([visual(a, entity, '1:cup'), visual(b, entity, '1:cup'), visual(a, GUEST, '0:cup'), visual(b, GUEST, '0:cup')]);
      must(dist(cups[0].object.xyz, cups[1].object.xyz) < .04 && dist(cups[2].object.xyz, cups[3].object.xyz) < .04, 'refresh restored flags without real cup coordinates');
      await shot('04-refreshed'); return { initialCounts, onlineCounts, guestCounts, hostCounts, retry_status: retry.status, cups, frames: report.frames };
    });
    await check('closed_B_tab_fresh_owner_ticket_preserves_held_objects', async () => {
      const before = (await pair())[0], expected = stableState(before);
      await b.close();
      must(b.isClosed(), 'B tab did not close');
      // A new tab has no sessionStorage resume ticket; it must use a fresh owner signature.
      const ticket = await api(roomPath(agent), { cookie: ownerB.cookie, method: 'POST' });
      must(ticket.status === 200, 'fresh owner ticket denied after B tab closed');
      b = await contexts[1].newPage(); track(b, 'B');
      await b.goto(signedUrl(ticket.body), { waitUntil: 'domcontentloaded' }); await connected(b, 'guest');
      const [sa, sb] = await pair(); assert.deepEqual(stableState(sa), expected); assert.deepEqual(stableState(sb), expected);
      assert.deepEqual(sa.executions, before.executions, 'fresh guest tab caused action replay');
      await mcpConsistent(sa);
      const meshes = await Promise.all([visual(a, GUEST, '0:cup'), visual(b, GUEST, '0:cup')]);
      must(dist(meshes[0].object.xyz, meshes[1].object.xyz) < .04, 'fresh B tab restored holder flag without cup mesh');
      await shot('05-B-new-tab'); return { room_id: sa.room_id, B_entry: 'fresh normal owner ticket; no copied resume', meshes };
    });
    await check('new_actions_put_same_cups_and_release', async () => {
      const before = await Promise.all([visual(a, GUEST, '0:cup'), visual(b, GUEST, '0:cup'), visual(a, entity, '1:cup'), visual(b, entity, '1:cup')]);
      const selector = b.locator('#actor'); if (await selector.isVisible()) await selector.selectOption('guest');
      await humanClick('#do-cup', (s) => s.objects['0:cup']?.holder_id === null, 'B returns same cup');
      const put = await action('put', '1:cup'); must(put.done.ok, 'new put action failed');
      const [sa] = await pair(); await mcpConsistent(sa);
      const after = await Promise.all([visual(a, GUEST, '0:cup'), visual(b, GUEST, '0:cup'), visual(a, entity, '1:cup'), visual(b, entity, '1:cup')]);
      after.forEach((v, i) => {
        must(v.object.uuid === before[i].object.uuid && dist(v.object.xyz, before[i].object.xyz) > .05, 'put replaced cup mesh or did not move it');
        const id = i < 2 ? '0:cup' : '1:cup'; must(sa.objects[id].holder_id === null && dist(v.object.xyz, sa.objects[id].slot) < .04, 'cup did not return to its own table slot');
      });
      await check('B_old_take_frame_returns_cached_result_without_new_execution', async () => {
        must(oldGuestTake && originalGuestResult?.ok === true, 'missing original real B intent/result');
        const before = await pair(), expected = before.map(stableState);
        must(before.every((s) => s.actors[GUEST]?.phase === 'seated'
          && !(s.actors[GUEST].held_object_id ?? s.actors[GUEST].held_item_id)
          && s.objects['0:cup'].holder_id === null), 'B must still be seated and empty-handed before retry');
        const meshesBefore = await Promise.all([visual(a, GUEST, '0:cup'), visual(b, GUEST, '0:cup')]);
        const from = guestTraffic.length;
        const frame = guestIntent(oldGuestTake);
        await b.evaluate((intent) => {
          const socket = window.__v2DiningSocket;
          if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('no actual live B dining socket');
          socket.send(JSON.stringify(intent));
        }, frame);
        const cached = await wait(() => guestTraffic.slice(from).find((r) => r.side === 'B' && r.direction === 'received'
          && r.frame.t === 'guest_result' && r.frame.id === frame.id)?.frame, 'cached original guest_result after old take replay');
        assert.deepEqual(cached, originalGuestResult, 'guest cached result changed');
        // Allow time for an erroneously forwarded take to visibly replay before checking.
        await delay(1500);
        const traffic = guestTraffic.slice(from).filter((r) => r.frame.id === frame.id);
        assert.deepEqual(traffic.filter((r) => r.side === 'B' && r.direction === 'sent').map((r) => r.frame), [frame], 'old B take was not sent exactly once');
        must(traffic.filter((r) => r.side === 'B' && r.direction === 'received').length === 1, 'duplicate guest receipt on retry');
        must(!traffic.some((r) => r.side === 'A'), 'cached guest intent was forwarded to host or produced a new host result');
        const restored = await pair();
        assert.deepEqual(restored.map(stableState), expected, 'old guest take changed room/entity/seat/cup state');
        assert.deepEqual(restored.map((s) => s.executions), before.map((s) => s.executions), 'guest retry changed observed execution counts');
        const meshesAfter = await Promise.all([visual(a, GUEST, '0:cup'), visual(b, GUEST, '0:cup')]);
        meshesAfter.forEach((v, i) => {
          must(v.object.uuid === meshesBefore[i].object.uuid && dist(v.object.xyz, meshesBefore[i].object.xyz) < .002, 'old guest take moved or replaced the returned cup');
          must(dist(v.object.xyz, restored[i].objects['0:cup'].slot) < .04, 'old guest take removed cup from table');
        });
        await mcpConsistent(restored[0]);
        return { intent: frame, original_result: originalGuestResult, cached_result: cached,
          retry_receipts: 1, host_forwarded_actions: 0, new_host_results: 0,
          executions_before: before.map((s) => s.executions), executions_after: restored.map((s) => s.executions), meshesBefore, meshesAfter };
      });
      await humanClick('#guest', (s) => !s.actors[GUEST], 'B explicitly leaves');
      const stood = await action('stand', 'seat:1'); must(stood.done.ok, 'Agent stand failed');
      await pair(); await shot('05-released'); return { before, after };
    });
  } catch (e) {
    if (!report.cases.some((row) => row.status === 'fail' || row.status === 'blocked')) report.cases.push({ id: 'runtime', status: e instanceof Blocked ? 'blocked' : 'fail', detail: safe(e.message.slice(0, 700)) });
    if (output) for (const [i, page] of pages.entries()) {
      if (!page.isClosed()) await page.screenshot({ path: join(output, `failure-${i}.png`) }).catch(() => {});
    }
  } finally {
    for (const ctx of contexts) await ctx.setOffline(false).catch(() => {});
    if (entered) {
      try { await ok('world_leave'); report.cleanup.push('Agent left via MCP'); }
      catch { report.cleanup.push('Agent leave unavailable; main-owned scratch teardown required'); }
    }
    for (const browser of browsers) await browser.close().catch(() => report.cases.push({ id: 'browser_cleanup', status: 'fail' }));
    report.cleanup.push('all launched browsers closed; no services/listeners/watchers started; scratch accounts belong to main runner');
    report.finished_at = new Date().toISOString();
    report.exit_code = report.cases.some((r) => r.status === 'fail') ? 1 : report.cases.some((r) => r.status === 'blocked') ? 2 : 0;
    if (output) await writeFile(join(output, `embodied-v2-${runId}.json`), JSON.stringify(safe(report), null, 2) + '\n', 'utf8');
    console.log(JSON.stringify(safe(report), null, 2));
  }
  return report.exit_code;
}

function selfTest() {
  const s = { connected: true, room_id: 'room-a', role: 'host', actors: { a: { agent_id: '1', phase: 'seated', seat_id: 'seat:0' } }, seats: { 'seat:0': { holder_id: 'a' } }, objects: { '0:cup': { holder_id: 'a', object_uuid: 'local-a' } }, executions: { take: 1 } };
  const guest = { ...structuredClone(s), role: 'guest' }; guest.objects['0:cup'].object_uuid = 'local-b';
  const tests = [
    () => validatePair(s, guest),
    () => assert.throws(() => validatePair(s, { ...guest, room_id: 'other' }), /room_id/),
    () => assert.throws(() => validatePair(s, { ...guest, role: 'host' }), /roles/),
    () => assert.throws(() => validatePair(s, { ...guest, connected: false }), /live/),
    () => { const changed = structuredClone(guest); changed.objects['0:cup'].holder_id = null; assert.throws(() => validatePair(s, changed), /disagree/); },
    () => assert.deepEqual(frameSummary({ t: 'room_ready', role: 'guest', roomId: 'r', resume: 'secret', token: 'secret', checkpoint: { password: 'x' }, view: {} }), { t: 'room_ready', role: 'guest', roomId: 'r' }),
    () => assert.throws(() => local('https://example.com', 'URL'), /local/),
    () => assert.throws(() => local('http://localhost/?token=x', 'URL'), /credentials/),
    () => { const cmd = { action_id: 'x', action: 'take', target_id: '0:cup' }; const e = { ...cmd, kind: 'action_done', seq: 1, ok: true }; validateCachedOutcome({ status: 'completed', result: e }, e); assert.throws(() => terminal([e, e], cmd, 0), /multiple/); },
    () => assert.deepEqual(guestIntent({ t: 'guest_action', id: 'b-123-1', action: 'take', target: '0:cup' }), { t: 'guest_action', id: 'b-123-1', action: 'take', target: '0:cup' }),
    () => assert.throws(() => guestIntent({ t: 'guest_action', id: 'x', action: 'take', target: '0:cup', resume: 'secret' }), /unexpected/),
    () => assert.throws(() => guestIntent({ t: 'guest_action', id: 'x', action: 'take', target: {} }), /target/),
    () => assert.throws(() => guestIntent({ t: 'guest_action', id: '', action: 'take', target: '0:cup' }), /identity/),
    () => {
      class NativeSocket {
        static OPEN = 1;
        constructor(url) { this.url = url; this.handlers = {}; }
        addEventListener(name, handler) { this.handlers[name] = handler; }
        close() { this.handlers.close?.(); }
      }
      const window = { WebSocket: NativeSocket, location: { href: 'http://localhost/' } };
      runInNewContext(`(${installDiningSocketProbe.toString()})()`, { window, URL });
      const installed = window.WebSocket;
      runInNewContext(`(${installDiningSocketProbe.toString()})()`, { window, URL });
      assert.equal(window.WebSocket, installed);
      assert.equal(window.WebSocket.OPEN, 1);
      assert.equal(window.WebSocket.prototype, NativeSocket.prototype);
      new window.WebSocket('ws://localhost/unrelated');
      assert.equal(window.__v2DiningSocket, null);
      const first = new window.WebSocket('ws://localhost/bridge/residential-dining?shared=1');
      assert(first instanceof NativeSocket); assert.equal(window.__v2DiningSocket, first);
      const second = new window.WebSocket('ws://localhost/bridge/residential-dining?shared=1');
      first.close(); assert.equal(window.__v2DiningSocket, second);
      second.close(); assert.equal(window.__v2DiningSocket, null);
    },
  ];
  tests.forEach((fn, i) => { fn(); console.log(`PASS offline-guard/${i + 1}`); });
  console.log(`${tests.length}/${tests.length} offline guards; real browsers/MCP/shared room = NOT RUN; no services started.`); return 0;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) process.exitCode = await main();
