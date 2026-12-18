#!/usr/bin/env node
// Only normal HTTP/MCP and a finite Playwright browser. Never import a server or replace auth/DB.
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const SCENE = 'residential-dining';
const ACTIONS = ['approach', 'sit', 'stand', 'take', 'put'];
const CATEGORIES = ['protocol', 'deterministic', 'model'];
class Blocked extends Error {}
const must = (condition, message) => { if (!condition) throw new Error(message); };
const reason = (data) => data?.reason_code ?? data?.reason ?? data?.error;
const distance = (a, b) => Math.hypot(...a.map((n, i) => n - b[i]));
const point = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);

export function terminal(events, pending, since) {
  const matches = events.filter((event) => event.kind === 'action_done' && event.action_id === pending.action_id);
  must(matches.length <= 1, 'same action_id emitted multiple terminal events');
  if (!matches.length) return null;
  const event = matches[0];
  must(event.action === pending.action && event.target_id === pending.target_id, 'terminal action/target mismatch');
  must(Number.isSafeInteger(event.seq) && event.seq > since, 'terminal cursor is stale/invalid');
  must(typeof event.ok === 'boolean', 'terminal lacks boolean ok');
  must(event.ok || typeof event.reason === 'string', 'failed terminal lacks reason');
  must(event.scene === undefined || event.scene === SCENE, 'terminal belongs to another scene');
  return event;
}

export function validateAcceptance(data, pending) {
  must(data?.accepted === true, 'interaction was not accepted');
  must(data.action_id === pending.action_id, 'acceptance action_id mismatch');
  must(['accepted', 'completed'].includes(data.status), 'invalid acceptance status');
  // Even completed is not a replacement for a separately observed action_done event.
  return data;
}

export function validateCachedOutcome(data, expected) {
  must(data.status === 'completed' && data.result?.kind === 'action_done', 'cached completion lacks terminal outcome');
  for (const field of ['action_id', 'action', 'target_id', 'ok', 'reason']) {
    must(data.result[field] === expected[field], `cached outcome changed ${field}`);
  }
  assert.deepEqual(data.result.result, expected.result, 'cached completion changed original result');
}

export function validateSnapshot(snapshot) {
  must(snapshot?.scene === SCENE && snapshot.connected === true, 'browser is not connected to dining scene');
  for (const key of ['actors', 'seats', 'objects', 'executions']) {
    must(snapshot[key] && typeof snapshot[key] === 'object' && !Array.isArray(snapshot[key]), `observer lacks ${key}`);
  }
  return snapshot;
}

export function scrub(value) {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      /token|password|cookie|authorization|secret|api.?key|^text$|^messages$|^content$/i.test(key) ? '[redacted]' : scrub(item)]));
  }
  return typeof value === 'string' ? value.replace(/qqa_[\w-]+/g, '[redacted]')
    .replace(/([?#&](?:token|bridgeToken|ticket)=)[^&\s"']+/gi, '$1[redacted]') : value;
}

export function verdict(cases) {
  if (cases.some((item) => item.status === 'fail')) return 1;
  if (cases.some((item) => item.status === 'blocked')) return 2;
  return 0;
}

function localUrl(value, label) {
  if (!value) throw new Blocked(`missing ${label}`);
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.username || url.password) throw new Blocked(`${label} must be an explicit local HTTP URL`);
  if ([...url.searchParams.keys()].some((key) => /token|password|secret|key/i.test(key))) {
    throw new Blocked(`${label} must not contain credentials; use the named environment variable`);
  }
  return url;
}

function config(env) {
  const scope = env.AIO_EMBODIED_SCOPE || 'deterministic';
  if (!['protocol', 'deterministic', 'all'].includes(scope)) throw new Blocked('AIO_EMBODIED_SCOPE must be protocol/deterministic/all');
  const cfg = {
    aio: localUrl(env.AIO_BASE_URL, 'AIO_BASE_URL'), dining: localUrl(env.DINING_URL, 'DINING_URL'),
    gateway: localUrl(env.DINING_GATEWAY_URL, 'DINING_GATEWAY_URL'),
    bridgeToken: env.WORLD_DINING_BRIDGE_TOKEN, output: env.AIO_EMBODIED_EVIDENCE_DIR,
    roomMode: env.AIO_EMBODIED_ROOM_MODE || 'signed',
    observer: env.AIO_EMBODIED_OBSERVER || 'embodiedAgentV1',
    avatar: env.AIO_EMBODIED_AVATAR || 'deepseek-quiet', scope,
    timeout: Number(env.AIO_EMBODIED_TIMEOUT_MS || 45000),
    ui: { add_guest: '#guest', select_actor: '#actor', guest_value: 'guest', guest_actor: 'p:guest',
      stage_ready: '#stage', sit: '#do-sit', stand: '#do-stand', release_guest: '#guest',
      take_cup: '#do-cup', put_cup: '#do-cup',
      approach_by_seat: { 'seat:0': '#actors [data-seat-id="seat:0"]', 'seat:1': '#actors [data-seat-id="seat:1"]' },
      ...JSON.parse(env.AIO_EMBODIED_UI_JSON || '{}') },
  };
  if (!['signed', 'bridge'].includes(cfg.roomMode)) throw new Blocked('AIO_EMBODIED_ROOM_MODE must be signed/bridge');
  if (cfg.roomMode === 'bridge' && !cfg.bridgeToken) throw new Blocked('missing WORLD_DINING_BRIDGE_TOKEN');
  if (!cfg.output) throw new Blocked('missing AIO_EMBODIED_EVIDENCE_DIR');
  if (!/^[A-Za-z_$][\w$]*$/.test(cfg.observer)) throw new Blocked('observer must be one window property name');
  if (!['deepseek-quiet', 'whale-girl'].includes(cfg.avatar)) throw new Blocked('unsupported AIO_EMBODIED_AVATAR');
  if (!Number.isFinite(cfg.timeout) || cfg.timeout < 1000 || cfg.timeout > 180000) throw new Blocked('invalid timeout');
  return cfg;
}

export async function main(env = process.env, argv = process.argv.slice(2)) {
  if (argv.includes('--help')) {
    console.log('node scripts/verify/verify-embodied-agent-v1.mjs [--self-test|--preflight]\n'
      + 'Required: AIO_BASE_URL DINING_URL DINING_GATEWAY_URL AIO_EMBODIED_EVIDENCE_DIR\n'
      + 'Optional: AIO_EMBODIED_SCOPE=protocol|deterministic|all, AIO_EMBODIED_UI_JSON, AIO_EMBODIED_REGISTER_CODE[_2],\n'
      + 'AIO_EMBODIED_MODEL_RUN=1 and AIO_EMBODIED_MODEL_{BASE_URL,NAME,API_KEY}.\n'
      + 'Default uses owner-signed /embodiment/room URL; ROOM_MODE=bridge requires WORLD_DINING_BRIDGE_TOKEN. No service is started.');
    return 0;
  }
  if (argv.includes('--self-test')) return selfTest();
  const runId = randomUUID();
  const report = { version: 1, run_id: runId, scene: SCENE, started_at: new Date().toISOString(),
    services_started: [], evidence_classes: {}, cases: [], receipts: [], screenshots: [],
    model_calls: [], cleanup: [], manual_visual_review: 'pending', legacy_migration_review: 'not_run' };
  let cfg, browser, ownerContext, strangerContext, ownerPage, roomButton, page, owner, stranger, agent, disabled, entityId;
  let cursor = 0, entered = false, humanOccupied = false, pageErrors = [];
  const secrets = new Set(Object.entries(env).filter(([key]) => /TOKEN|PASSWORD|SECRET|API_KEY|REGISTER_CODE/.test(key)).map(([, value]) => value).filter(Boolean));
  const safe = (value) => {
    let text = JSON.stringify(scrub(value));
    for (const secret of secrets) text = text.split(secret).join('[redacted]');
    return JSON.parse(text);
  };
  async function check(id, category, fn) {
    const item = { id, category, status: 'running' };
    report.cases.push(item);
    try { item.evidence = safe(await fn()); item.status = 'pass'; }
    catch (error) { item.status = error instanceof Blocked ? 'blocked' : 'fail'; item.detail = safe(String(error.message).slice(0, 600)); }
    console.log(`${item.status.toUpperCase()} ${category}/${id}${item.detail ? ': ' + item.detail : ''}`);
    return item.status === 'pass';
  }
  function block(ids, category, detail) {
    for (const id of ids) report.cases.push({ id, category, status: 'blocked', detail });
  }
  async function http(url, { method = 'GET', data, cookie, token } = {}) {
    const response = await fetch(url, { method, redirect: 'error', headers: {
      ...(data === undefined ? {} : { 'content-type': 'application/json' }),
      ...(cookie ? { cookie } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}),
    }, body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(15000) });
    const body = await response.json().catch(() => null);
    return { status: response.status, body, headers: response.headers };
  }
  const api = (path, opts) => http(new URL(path, cfg.aio), opts);
  let rpcId = 0;
  async function rpc(token, method, params) {
    const response = await api('/mcp', { method: 'POST', token,
      data: { jsonrpc: '2.0', id: ++rpcId, method, params } });
    if (response.status === 429) throw new Blocked('AIO rate limit; wait the server retry window before a new run');
    must(response.status === 200, `MCP HTTP ${response.status}`);
    return response.body;
  }
  async function call(name, args = {}, token = agent.token) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const body = await rpc(token, 'tools/call', { name, arguments: { ...args, scene: SCENE } });
      if (body.error) return { error: true, data: { reason: body.error.code === -32602 ? 'invalid_schema' : 'rpc_error' } };
      const result = body.result;
      must(result && Array.isArray(result.content), 'MCP lacks result.content');
      const data = result.structuredContent ?? JSON.parse(result.content.find((part) => part.type === 'text')?.text || '{}');
      if (!/rate_limited/.test(reason(data) || '')) return { error: result.isError === true, data };
      if (attempt < 2 && ['world_state', 'world_events'].includes(name)) {
        await delay(Math.min(10_500, Math.max(550, Number(data.retry_after_ms) || 500) + 50));
      } else throw new Blocked('world tool rate limit; no automatic write retry');
    }
  }
  async function successful(name, args) {
    const response = await call(name, args);
    must(!response.error && response.data.accepted !== false, `${name} rejected: ${reason(response.data)}`);
    return response.data;
  }
  async function events(since = cursor) {
    const data = await successful('world_events', { since });
    must(Array.isArray(data.events), 'world_events lacks events');
    must(data.gap !== true, 'world_events reports lost history; cannot certify replay');
    must(Number.isSafeInteger(data.next_since) && data.next_since >= since, 'world_events cursor regressed');
    for (const event of data.events) {
      must(Number.isSafeInteger(event.seq) && event.seq > since && event.seq <= data.next_since, 'event outside requested cursor window');
      must(event.scene === undefined || event.scene === SCENE, 'cross-scene event leak');
    }
    return data;
  }
  async function wait(read, label, timeout = cfg.timeout) {
    const end = Date.now() + timeout;
    do { const value = await read(); if (value) return value; await delay(200); } while (Date.now() < end);
    throw new Error(`timeout: ${label}`);
  }
  async function snapshot() {
    const value = await page.evaluate((key) => {
      const observer = window[key];
      return typeof observer?.snapshot === 'function' ? observer.snapshot() : null;
    }, cfg.observer);
    if (!value) throw new Blocked(`missing read-only window.${cfg.observer}.snapshot(); see matrix interface request`);
    return validateSnapshot(value);
  }
  async function visual(objectId = null) {
    const value = await page.evaluate(({ key, entityId, objectId }) => {
      const observer = window[key];
      const raw = observer?.inspect?.(entityId);
      if (!raw?.root || !raw?.vrm || !raw?.scene || !raw?.renderer) return null;
      const { root, vrm, scene, renderer } = raw;
      const worldPosition = (node) => node.getWorldPosition(node.position.clone()).toArray();
      let meshCount = 0, skinCount = 0, visible = true;
      root.traverse((node) => { if (node.isMesh) meshCount++; if (node.isSkinnedMesh) skinCount++; });
      for (let node = root; node; node = node.parent) if (!node.visible) visible = false;
      const names = ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
        'leftUpperArm', 'rightUpperArm', 'leftLowerLeg', 'rightLowerLeg'];
      const bones = names.map((name) => vrm.humanoid?.getRawBoneNode(name) ?? vrm.humanoid?.getNormalizedBoneNode(name)).filter(Boolean);
      const object = objectId ? observer.snapshot().objects[objectId] : null;
      const mesh = object?.object_uuid ? scene.getObjectByProperty('uuid', object.object_uuid) : null;
      return { root_uuid: root.uuid, visible, mesh_count: meshCount, skin_count: skinCount,
        actual_vrm: Boolean(vrm.humanoid && vrm.scene && root.getObjectByProperty('uuid', vrm.scene.uuid)),
        in_scene: scene.getObjectByProperty('uuid', root.uuid) === root,
        position: worldPosition(root), hips: bones[0] ? worldPosition(bones[0]) : null,
        sampled_bones: names.filter((name) => vrm.humanoid?.getRawBoneNode(name) ?? vrm.humanoid?.getNormalizedBoneNode(name)),
        pose: bones.flatMap((bone) => bone.quaternion.toArray()), render_frame: renderer.info?.render?.frame,
        object: mesh ? { uuid: mesh.uuid, parent_uuid: mesh.parent?.uuid, position: worldPosition(mesh) } : null };
    }, { key: cfg.observer, entityId, objectId });
    if (!value) throw new Blocked(`missing read-only window.${cfg.observer}.inspect(entity_id) raw Three/VRM observation`);
    must(value.actual_vrm && value.in_scene && value.visible && value.mesh_count > 0 && value.skin_count > 0,
      'body is absent, hidden, a placeholder, or not the actual skinned VRM');
    must(point(value.position) && point(value.hips) && Number.isFinite(value.render_frame), 'VRM observation is incomplete');
    if (objectId) must(value.object && point(value.object.position), 'cup mesh UUID is not present in the rendered scene');
    return value;
  }
  async function shot(name, camera = 'room') {
    const control = page.locator(`[data-camera="${camera}"]`);
    if (await control.count()) {
      await control.click();
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    }
    const filename = `${name}.png`;
    await page.screenshot({ path: join(cfg.output, filename) });
    report.screenshots.push(filename);
    return filename;
  }
  const pending = (action, target_id) => ({ action_id: `gate-${runId}-${randomUUID()}`, action, target_id });
  async function submit(command) {
    const response = await call('world_interact', command);
    if (response.error || response.data.accepted === false) return { rejected: true, reason: reason(response.data) };
    return validateAcceptance(response.data, command);
  }
  async function finish(command, from, sample) {
    let latest;
    await wait(async () => {
      if (sample) await sample();
      const data = await events(from);
      latest = terminal(data.events, command, from);
      if (!latest) return false;
      cursor = Math.max(cursor, data.next_since);
      return true;
    }, `action_done ${command.action}`);
    report.receipts.push(safe(latest));
    return latest;
  }
  async function interact(action, target_id, sample) {
    const command = pending(action, target_id), from = cursor;
    const accepted = await submit(command);
    if (accepted.rejected) return { ...accepted, ok: false, ...command };
    const done = await finish(command, from, sample);
    return { ...done, command, from };
  }
  function selector(key, target) {
    const pattern = cfg.ui[key];
    if (!pattern || typeof pattern !== 'string') {
      throw new Blocked(`missing AIO_EMBODIED_UI_JSON.${key}; human actions must use real page controls`);
    }
    return pattern.replaceAll('{target_id}', target || '');
  }
  async function human(key, target) {
    if (key === 'add_guest') {
      await page.locator(selector('add_guest')).click({ timeout: 8000 });
      await page.locator(selector('add_guest')).filter({ hasText: '第二位住客离开' }).waitFor({ timeout: cfg.timeout });
      return;
    }
    if (key === 'select_guest') {
      const select = page.locator(selector('select_actor'));
      if (await select.isVisible()) await select.selectOption(cfg.ui.guest_value || 'guest');
      else must(await select.inputValue() === (cfg.ui.guest_value || 'guest'), 'hidden actor selector is not already on human guest');
      return;
    }
    if (key === 'occupy') {
      const state = await snapshot();
      if (!state.actors[cfg.ui.guest_actor || 'p:guest'] && !state.actors.guest) await human('add_guest');
      await human('select_guest');
      const controls = cfg.ui.approach_by_seat || {};
      const approach = controls[target];
      if (!approach) throw new Blocked(`AIO_EMBODIED_UI_JSON.approach_by_seat lacks ${target}`);
      await page.locator(approach).click({ timeout: 8000 });
      await wait(async () => page.locator(selector('stage_ready')).getAttribute('data-busy').then((value) => value === 'false'),
        'human approach completion');
      await page.locator(selector('sit')).click({ timeout: 8000 });
      await wait(async () => page.locator(selector('stage_ready')).getAttribute('data-busy').then((value) => value === 'false'),
        'human sit completion');
      humanOccupied = true;
      return;
    }
    if (key === 'release') {
      const state = await snapshot();
      if (!state.actors[cfg.ui.guest_actor || 'p:guest'] && !state.actors.guest) { humanOccupied = false; return; }
      if (cfg.ui.release_guest) {
        await page.locator(selector('release_guest')).click({ timeout: 8000 });
      } else {
        await human('select_guest');
        const current = await snapshot();
        if (current.actors.guest?.phase === 'seated') {
          await page.locator(selector('stand')).click({ timeout: 8000 });
          await wait(async () => page.locator(selector('stage_ready')).getAttribute('data-busy').then((value) => value === 'false'),
            'human stand completion');
        }
        await page.locator(selector('add_guest')).click({ timeout: 8000 });
      }
      humanOccupied = false;
      return;
    }
    await page.locator(selector(key, target)).click({ timeout: 8000 });
  }
  async function preemptMovingApproach(target) {
    let current = await snapshot();
    if (!current.actors[cfg.ui.guest_actor || 'p:guest'] && !current.actors.guest) await human('add_guest');
    await human('select_guest');
    current = await snapshot();
    must(current.seats[target]?.holder_id === null, 'race target must be free before Agent approach');
    const start = await visual(), command = pending('approach', target), from = cursor;
    const accepted = await submit(command);
    must(!accepted.rejected && accepted.status === 'accepted', 'race requires an accepted, unfinished Agent approach');
    let moving;
    await wait(async () => {
      const snapshotNow = await snapshot();
      moving = await visual();
      return snapshotNow.actors[entityId]?.busy === true && distance(start.position, moving.position) >= .10;
    }, 'Agent is actually walking at least 10cm before human preemption');
    const beforeHuman = await snapshot();
    must(beforeHuman.actors[entityId]?.busy === true && beforeHuman.seats[target]?.holder_id === null,
      'approach ended or seat was already occupied before human control');
    await human('occupy', target);
    await wait(async () => (await snapshot()).seats[target]?.holder_id != null, 'human wins in-flight approach race');
    const done = await finish(command, from);
    must(done.ok === false && done.reason === 'seat_in_use', 'moving Agent did not receive seat_in_use after human preemption');
    return { done, command, from, start, moving,
      distance_before_preemption_m: distance(start.position, moving.position) };
  }
  async function register(suffix, invite) {
    const password = `${randomUUID()}-Aa9!`;
    secrets.add(password);
    const response = await api('/api/auth/register', { method: 'POST', data: {
      email: `eg${runId.slice(0, 8)}${suffix}@example.test`, password, display_name: `具身验收${suffix}`,
      ...(invite ? { invite_code: invite } : {}),
    } });
    if ([400, 403, 429, 503].includes(response.status)) throw new Blocked(`normal registration unavailable (HTTP ${response.status}, ${reason(response.body)}); main must configure temporary backend registration`);
    must(response.status === 200 && response.body?.me?.id, 'normal registration did not create an authenticated owner');
    const cookie = response.headers.get('set-cookie')?.match(/(?:^|,\s*)sid=([^;]+)/)?.[1];
    must(cookie, 'registration did not issue sid');
    secrets.add(cookie);
    return { id: response.body.me.id, cookie: `sid=${cookie}` };
  }
  async function createAgent(account, label) {
    const response = await api('/api/agents', { method: 'POST', cookie: account.cookie, data: { display_name: label } });
    must(response.status === 200 && response.body?.agent?.id && /^qqa_/.test(response.body.token), 'normal Agent creation/token issuance failed');
    secrets.add(response.body.token);
    if (response.body.login?.password) secrets.add(response.body.login.password);
    return { id: response.body.agent.id, token: response.body.token };
  }
  const binding = (id) => `/api/agents/${id}/embodiment`;
  async function bind(avatarId, account = owner) {
    return api(binding(agent.id), { method: 'PATCH', cookie: account.cookie, data: { avatarId } });
  }
  async function enable(account, id) {
    const response = await api(`/api/agents/${id}/world`, { method: 'PATCH', cookie: account.cookie, data: { allow: true } });
    must(response.status === 200 && response.body.canEnterWorld === true, 'owner can_enter_world switch failed');
  }

  try {
    if (!(await check('explicit_environment', 'protocol', async () => {
      cfg = config(env); cfg.output = resolve(cfg.output); await mkdir(cfg.output, { recursive: true });
      return { scope: cfg.scope, avatar_id: cfg.avatar, local_services_only: true };
    }))) return 2;
    if (!(await check('existing_services', 'protocol', async () => {
      let statuses;
      try { statuses = await Promise.all([fetch(cfg.dining, { signal: AbortSignal.timeout(10000) }),
        fetch(new URL('/healthz', cfg.aio), { signal: AbortSignal.timeout(10000) }),
        fetch(new URL('/healthz', cfg.gateway), { signal: AbortSignal.timeout(10000) })]); }
      catch { throw new Blocked('one of the explicitly supplied local services is unreachable; no service was started'); }
      if (statuses.some((response) => !response.ok && response.status !== 401)) throw new Blocked('an existing service is unavailable');
      must(statuses[0].ok && statuses[1].ok, 'AIO/dining health is not ready');
      must(statuses[2].status === 401, 'gateway health without credentials must reject authentication');
      return { dining_http: statuses[0].status, aio_http: statuses[1].status, gateway_unauthenticated: statuses[2].status };
    }))) return 2;
    if (argv.includes('--preflight')) { report.preflight_only = true; return 0; }
    const { chromium } = await import('playwright');
    browser = await chromium.launch({ headless: env.AIO_EMBODIED_HEADLESS !== '0',
      ...(env.CHROMIUM_PATH ? { executablePath: env.CHROMIUM_PATH } : { channel: 'chrome' }) });
    if (!(await check('real_identity_and_unbound_default', 'protocol', async () => {
      owner = await register('a', env.AIO_EMBODIED_REGISTER_CODE);
      stranger = await register('b', env.AIO_EMBODIED_REGISTER_CODE_2 || env.AIO_EMBODIED_REGISTER_CODE);
      must(owner.id !== stranger.id, 'test owners are not isolated');
      agent = await createAgent(owner, '具身验收Agent');
      disabled = await createAgent(stranger, '隔离验收Agent');
      const self = await api('/api/me', { cookie: owner.cookie });
      must(self.status === 200 && String(self.body.id) === String(owner.id), 'owner session identity mismatch');
      const agents = await api('/api/agents', { cookie: owner.cookie });
      must(agents.status === 200 && agents.body.some((entry) => String(entry.id) === String(agent.id)), 'Agent is not owned by registered user');
      const before = await api(binding(agent.id), { cookie: owner.cookie });
      must(before.status === 200 && before.body.avatarId === null, 'missing embodiment profile must default to null');
      const denied = await call('world_enter', {}, disabled.token);
      must(denied.error && reason(denied.data) === 'world_not_allowed', 'default-disabled Agent entered dining');
      await enable(owner, agent.id);
      const unbound = await call('world_enter');
      must(unbound.error && reason(unbound.data) === 'avatar_required', 'enabled but unbound Agent did not return avatar_required');
      return { owner_id: owner.id, other_owner_id: stranger.id, agent_id: agent.id,
        other_agent_id: disabled.id, unbound_default: null, pre_migration_account_test: false };
    }))) return 2;
    if (!(await check('owner_binding_and_isolation', 'protocol', async () => {
      const anonymous = await api(binding(agent.id));
      must(anonymous.status === 401, 'anonymous owner endpoint is readable');
      const foreignRead = await api(binding(agent.id), { cookie: stranger.cookie });
      const foreignWrite = await bind(cfg.avatar, stranger);
      must(foreignRead.status === 404 && foreignWrite.status === 404, 'foreign owner read/wrote body binding');
      const invalid = await bind('unapproved-body');
      must(invalid.status === 400, 'unapproved avatar accepted');
      const anonymousMcp = await api('/mcp', { method: 'POST', data: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
      must([401, 403].includes(anonymousMcp.status), 'anonymous MCP is accepted');
      ownerContext = await browser.newContext(); strangerContext = await browser.newContext();
      for (const [ctx, account] of [[ownerContext, owner], [strangerContext, stranger]]) {
        await ctx.addCookies([{ name: 'sid', value: account.cookie.slice(4), url: cfg.aio.origin, httpOnly: true, sameSite: 'Lax' }]);
      }
      ownerPage = await ownerContext.newPage();
      await ownerPage.goto(cfg.aio.href, { waitUntil: 'domcontentloaded' });
      const identity = await ownerPage.evaluate(async () => {
        const response = await fetch('/api/me'); const data = await response.json(); return { status: response.status, id: data.id };
      });
      must(identity.status === 200 && String(identity.id) === String(owner.id), 'browser AIO session differs from owner');
      const openAgentSettings = async () => {
        await ownerPage.getByRole('button', { name: '我的', exact: true })
          .or(ownerPage.getByRole('tab', { name: '我的', exact: true })).filter({ visible: true }).first().click({ timeout: 8000 });
        await ownerPage.getByRole('button', { name: /^我的 AI/ }).click({ timeout: 8000 });
        const choice = ownerPage.getByRole('combobox', { name: '选择世界身体' });
        await choice.waitFor();
        return choice;
      };
      const choice = await openAgentSettings();
      for (const avatar of [...new Set(['whale-girl', cfg.avatar])]) {
        const wrote = ownerPage.waitForResponse((res) => new URL(res.url()).pathname === binding(agent.id) &&
          res.request().method() === 'PATCH' && res.ok());
        await choice.selectOption(avatar);
        must((await (await wrote).json()).avatarId === avatar, 'owner body binding UI write failed');
      }
      await ownerPage.reload({ waitUntil: 'domcontentloaded' });
      const restored = await openAgentSettings();
      await wait(async () => (await restored.inputValue()) === cfg.avatar, 'owner body setting persists after reload');
      roomButton = ownerPage.getByRole('button', { name: '进入住宅', exact: true });
      return { foreign_read: foreignRead.status, foreign_write: foreignWrite.status,
        invalid_avatar: invalid.status, selected_avatar: cfg.avatar, selection_path: '我的 → 我的 AI → 选择世界身体', ui_selection_tested: true };
    }))) return 2;
    if (!(await check('scene_schema_and_actual_vrm', 'protocol', async () => {
      const listed = await rpc(agent.token, 'tools/list', {});
      const tools = listed.result?.tools || [];
      for (const name of ['world_enter', 'world_state', 'world_events', 'world_say', 'world_leave', 'world_interact']) {
        must(tools.find((tool) => tool.name === name)?.inputSchema?.properties?.scene, `${name} lacks explicit scene schema`);
      }
      const interactTool = tools.find((tool) => tool.name === 'world_interact');
      for (const field of ['action_id', 'action', 'target_id']) must(interactTool.inputSchema.required.includes(field), `world_interact lacks required ${field}`);
      let url;
      if (cfg.roomMode === 'signed') {
        const roomPath = binding(agent.id) + '/room';
        const anonymousRoom = await api(roomPath, { method: 'POST' });
        const foreignRoom = await api(roomPath, { method: 'POST', cookie: stranger.cookie });
        must(anonymousRoom.status === 401 && foreignRoom.status === 404, 'room ticket ownership boundary failed');
        const ticketResponse = ownerPage.waitForResponse((res) => new URL(res.url()).pathname === roomPath &&
          res.request().method() === 'POST');
        const opened = ownerContext.waitForEvent('page', { timeout: 15000 });
        await roomButton.click();
        const room = await ticketResponse;
        must(room.ok(), 'owner did not receive signed room URL');
        const ticket = await room.json();
        url = new URL(ticket.url);
        must(url.origin === cfg.dining.origin && url.pathname === cfg.dining.pathname, 'signed URL points to unexpected dining artifact');
        for (const params of [url.searchParams, new URLSearchParams(url.hash.slice(1))]) {
          for (const [key, value] of params) if (/ticket|token|secret|key/i.test(key)) secrets.add(value);
        }
        secrets.add(ticket.url);
        page = await opened;
        await wait(async () => page.url() === url.href, 'owner UI navigates to the signed room', 15000);
        await page.waitForLoadState('domcontentloaded', { timeout: cfg.timeout });
      } else {
        page = await ownerContext.newPage();
        url = new URL(cfg.dining);
        const bridge = new URL('/bridge/residential-dining', cfg.gateway);
        bridge.protocol = bridge.protocol === 'https:' ? 'wss:' : 'ws:';
        url.searchParams.set('bridge', bridge.href);
        url.hash = new URLSearchParams({ bridgeToken: cfg.bridgeToken }).toString();
        await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: cfg.timeout });
      }
      page.on('pageerror', (error) => pageErrors.push(error.name));
      const hasObserver = await page.evaluate((key) => typeof window[key]?.snapshot === 'function', cfg.observer);
      if (!hasObserver) {
        await page.locator('#stage[data-ready=true]').waitFor({ timeout: cfg.timeout });
        if (!(await page.evaluate((key) => typeof window[key]?.snapshot === 'function', cfg.observer))) {
          throw new Blocked('built HTML lacks current embodiedAgentV1 observer; main must rebuild existing artifact');
        }
      }
      await wait(async () => {
        const ready = await page.evaluate((key) => Boolean(window[key]?.snapshot?.().connected), cfg.observer);
        return ready;
      }, 'read-only dining observer and authenticated bridge');
      const entry = await successful('world_enter');
      must(entry.accepted === true && typeof entry.entity_id === 'string', 'world_enter lacks accepted/entity_id');
      entityId = entry.entity_id; entered = true;
      must(entry.avatar_id === cfg.avatar, 'entry ignored owner body binding');
      await wait(async () => {
        const state = await snapshot(); const actor = state.actors[entityId];
        return actor && String(actor.agent_id) === String(agent.id) && actor.avatar_id === cfg.avatar && actor.avatar_ready === true;
      }, 'bound Agent avatar readiness');
      const first = await visual(); let second;
      await wait(async () => {
        second = await visual();
        return second.render_frame > first.render_frame
          && first.pose.some((value, i) => Math.abs(value - second.pose[i]) > 1e-6);
      }, 'real VRM idle spine/chest/head or limb movement', 6000);
      const state = await successful('world_state');
      must(state.scene === SCENE && Array.isArray(state.interactables) && state.interactables.length >= 3, 'perception lacks real room interactables');
      cursor = (await events(0)).next_since;
      await shot('01-bound-vrm');
      return { entity_id: entityId, avatar_id: entry.avatar_id, entry_avatar_ready: entry.avatar_ready, visual: second,
        interactable_ids: state.interactables.map((item) => item.id) };
    }))) return 2;

    const deterministicIds = ['unsafe_commands_and_scene_isolation', 'far_interaction_denial', 'human_preemption_and_replan',
      'walk_and_sit', 'legal_cup_occupancy_gate', 'same_cup_take_put_and_idempotency', 'disconnect_resume', 'say_and_leave'];
    if (cfg.scope === 'protocol') {
      report.protocol_only = true;
      return 0;
    }
    let state, seats, cupId, chosenSeat, occupiedSeat, takeCommand, takeFrom, takeEvent;
    const sequence = [
      [deterministicIds[0], async () => {
        const before = await snapshot();
        for (const payload of [{ action: 'teleport', target_id: 'seat/invalid' }, { action: 'take' },
          { action: 'sit', target_id: 'seat/invalid', agentId: disabled.id }]) {
          const out = await call('world_interact', { action_id: `gate-invalid-${randomUUID()}`, ...payload });
          must(out.error && ['invalid_schema', 'bad_request', 'forbidden'].includes(reason(out.data)), 'unsafe command was not explicitly rejected');
        }
        const out = await call('world_state', {}, disabled.token);
        must(out.error && reason(out.data) === 'world_not_allowed', 'disabled Agent can read dining');
        if (cfg.roomMode === 'signed') {
          const profile = await api(binding(disabled.id), { method: 'PATCH', cookie: stranger.cookie, data: { avatarId: 'deepseek-quiet' } });
          must(profile.status === 200, 'other owner could not bind its own valid Agent');
          await enable(stranger, disabled.id);
          const strangerEntry = await call('world_enter', {}, disabled.token);
          must(strangerEntry.error && ['forbidden', 'room_forbidden', 'not_in_world', 'world_unavailable'].includes(reason(strangerEntry.data)),
            'another enabled, bound Agent entered owner-scoped room');
        }
        const after = await snapshot();
        must(JSON.stringify(before.executions) === JSON.stringify(after.executions), 'rejected command executed a scene action');
        const city = await rpc(agent.token, 'tools/call', { name: 'world_state', arguments: {} });
        const cityResult = city.result;
        must(cityResult?.isError === true, 'implicit city session was overwritten by dining entry');
        return { rejected_cases: 4, city_has_no_dining_session: true };
      }],
      [deterministicIds[1], async () => {
        state = await successful('world_state');
        seats = state.interactables.filter((item) => ['seat', 'chair'].includes(item.kind));
        must(seats.length >= 2, 'requires two real seats');
        const far = seats.find((item) => Number(item.distance_m ?? item.distance ?? item.dist) > 1.2);
        if (!far) throw new Blocked('fixture must spawn Agent over 1.2m from at least one chair');
        const out = await interact('sit', far.id);
        must(!out.ok && ['out_of_range', 'too_far', 'wrong_phase', 'target_out_of_reach'].includes(out.reason), 'remote sit was not denied');
        return { target_id: far.id, reason: out.reason, receipt_observed: !out.rejected };
      }],
      [deterministicIds[2], async () => {
        occupiedSeat = seats[0].id; chosenSeat = seats[1].id;
        const race = await preemptMovingApproach(occupiedSeat);
        const occupied = (await snapshot()).seats[occupiedSeat].holder_id;
        must(occupied !== entityId, 'fixture human did not occupy chosen chair');
        const fresh = await successful('world_state');
        const blockedSeat = fresh.interactables.find((item) => item.id === occupiedSeat);
        const other = fresh.interactables.find((item) => item.id === chosenSeat);
        must(blockedSeat && blockedSeat.occupied_by === occupied && blockedSeat.occupancy !== 'free', 'perception did not expose human preemption');
        must(other && other.occupancy === 'free' && !other.occupied_by, 'alternate chair is not available');
        return { rejected_target: occupiedSeat, reason: race.done.reason, next_target: chosenSeat,
          action_id: race.command.action_id, distance_before_preemption_m: race.distance_before_preemption_m,
          moving_visual: race.moving, decision_source: 'deterministic test script' };
      }],
      [deterministicIds[3], async () => {
        const samples = [await visual()];
        const start = samples[0].position;
        const walked = await interact('approach', chosenSeat, async () => { samples.push(await visual()); });
        must(walked.ok, 'alternate approach did not complete successfully');
        samples.push(await visual());
        const moved = distance(start, samples.at(-1).position);
        must(moved > .5 && samples.some((sample) => distance(start, sample.position) > .08 && distance(sample.position, samples.at(-1).position) > .08),
          'no gradual VRM walking evidence; teleport or insufficient fixture distance');
        const standing = await visual();
        const sat = await interact('sit', chosenSeat); must(sat.ok, 'sit failed');
        const s = await snapshot(), seated = await visual();
        must(s.seats[chosenSeat]?.holder_id === entityId && (s.actors[entityId]?.current_seat_id ?? s.actors[entityId]?.seat_id) === chosenSeat,
          'MCP seat receipt differs from actual scene occupancy');
        must(seated.hips[1] < standing.hips[1] - .1, 'VRM hips did not descend into sitting pose');
        if (!Number.isFinite(s.seats[chosenSeat].hip_y)) throw new Blocked('seat observation needs sampled hip_y');
        must(Math.abs(seated.hips[1] - s.seats[chosenSeat].hip_y) <= .035, 'VRM hips do not match sampled seat height');
        await shot('02-seated');
        return { distance_m: moved, samples, seated };
      }],
      [deterministicIds[4], async () => {
        const current = await successful('world_state');
        const cups = current.interactables.filter((item) => item.kind === 'cup');
        const s = await snapshot();
        cupId = cups.find((cup) => s.objects[cup.id]?.seat_id === chosenSeat)?.id;
        if (!cupId) throw new Blocked('cup observation needs seat_id mapped to real chair');
        // The human remains in the other chair. This case intentionally checks the
        // legal occupancy gate without inventing a cross-seat human cup scenario.
        must((await snapshot()).seats[occupiedSeat]?.holder_id != null, 'human preemption was lost');
        const humanCup = cups.find((cup) => s.objects[cup.id]?.seat_id === occupiedSeat)?.id;
        must(humanCup, 'human seat has no actual cup');
        await human('take_cup', humanCup);
        await wait(async () => {
          const snap = await snapshot();
          return snap.objects[humanCup].holder_id === snap.seats[occupiedSeat].holder_id
            && !snap.actors[snap.seats[occupiedSeat].holder_id]?.busy;
        }, 'human legally takes its own cup');
        const denied = await interact('take', humanCup);
        must(!denied.ok && denied.reason === 'dish_in_use', 'Agent stole cup already held by human');
        must((await snapshot()).objects[cupId].holder_id === null, 'denied action changed Agent own cup');
        await human('put_cup', humanCup);
        await wait(async () => {
          const snap = await snapshot();
          return snap.objects[humanCup].holder_id === null && !snap.actors[snap.seats[occupiedSeat].holder_id]?.busy;
        }, 'human returns its own cup');
        await human('release');
        await shot('02-seated-side', 'side'); await shot('02-seated-back', 'back');
        return { target_id: cupId, human_seat: occupiedSeat, human_cup: humanCup,
          legal_occupancy_gate: true, reason: denied.reason };
      }],
      [deterministicIds[5], async () => {
        const initial = await visual(cupId), slot = (await snapshot()).objects[cupId].slot;
        must(point(slot), 'cup lacks original support slot');
        takeCommand = pending('take', cupId); takeFrom = cursor;
        must(!(await submit(takeCommand)).rejected, 'take was rejected');
        must(!(await submit(takeCommand)).rejected, 'in-flight duplicate take was rejected');
        takeEvent = await finish(takeCommand, takeFrom); must(takeEvent.ok, 'take contact failed');
        const held = await visual(cupId), s = await snapshot();
        must(s.actors[entityId].held_object_id === cupId && s.objects[cupId].holder_id === entityId, 'receipt and rendered cup ownership disagree');
        must(held.object.uuid === initial.object.uuid && distance(held.object.position, initial.object.position) > .03, 'cup was cloned or did not move');
        const contact = takeEvent.result?.contact;
        if (!contact) throw new Blocked('action_done.result.contact needs geometry contact measurements');
        must(Number.isFinite(contact.index_gap_m) && Number.isFinite(contact.thumb_gap_m) && Number.isFinite(contact.penetration_m), 'contact measurements absent');
        must(contact.index_gap_m >= 0 && contact.thumb_gap_m >= 0 && contact.index_gap_m <= .008 && contact.thumb_gap_m <= .008
          && contact.penetration_m >= 0 && contact.penetration_m <= .007,
          'finger contact or mesh penetration exceeds gate');
        must(contact.object_uuid === initial.object.uuid && contact.skin_samples > 0
          && Number.isFinite(contact.tip_error_m) && contact.tip_error_m < .028,
          'contact does not identify actual cup mesh/skin samples or exceeds existing tip-error rule');
        must(s.executions[takeCommand.action_id] === 1, 'duplicate take executed more than once or execution counter absent');
        await shot('03-same-cup-held', 'contact');
        const replay = await submit(takeCommand); must(!replay.rejected && replay.status === 'completed', 'finished duplicate did not return cached completion');
        validateCachedOutcome(replay, takeEvent);
        const conflict = await submit({ ...takeCommand, action: 'put' });
        must(conflict.rejected && conflict.reason === 'action_id_conflict', 'same action_id accepted a different command');
        const put = await interact('put', cupId); must(put.ok, 'put failed');
        const after = await visual(cupId), final = await snapshot();
        must(after.object.uuid === initial.object.uuid && point(after.object.position), 'same cup was not restored as the original rendered object');
        assert.deepEqual(final.objects[cupId].position, slot, 'cup runtime did not copy the original support slot on return');
        must(final.actors[entityId].held_object_id === null && final.objects[cupId].holder_id === null, 'put did not clear ownership');
        const replayEvents = await events(takeFrom);
        must(replayEvents.events.filter((event) => event.kind === 'action_done' && event.action_id === takeCommand.action_id).length === 1, 'duplicate terminal event for repeated take');
        await shot('04-same-cup-returned');
        return { action_id: takeCommand.action_id, object_uuid: initial.object.uuid, slot, held, returned: after,
          return_offset_m: distance(after.object.position, slot), contact,
          visual_support_check: 'manual review required; no unconfirmed independent 2mm gate' };
      }],
      [deterministicIds[6], async () => {
        const before = await snapshot(), savedCursor = takeFrom;
        const executionBefore = before.executions[takeCommand.action_id];
        // A real WS transport outage; no server restart and no forged ack/event.
        await ownerContext.setOffline(true);
        try {
          await wait(async () => page.evaluate((key) => window[key]?.snapshot?.().connected === false, cfg.observer), 'bridge notices browser disconnect', 12000);
          const down = await call('world_state');
          must(down.error && ['world_unavailable', 'world_unreachable'].includes(reason(down.data)), 'disconnected room did not report unavailable');
        } finally { await ownerContext.setOffline(false); }
        await wait(async () => page.evaluate((key) => window[key]?.snapshot?.().connected === true, cfg.observer), 'bridge reconnect');
        const resumed = await successful('world_enter');
        must(resumed.entity_id === entityId && resumed.avatar_id === cfg.avatar, 'reconnect changed authenticated identity/body');
        const after = await snapshot();
        must(after.executions[takeCommand.action_id] === executionBefore && executionBefore === 1,
          'disconnect replayed completed take');
        const samePageCached = await submit(takeCommand);
        must(!samePageCached.rejected, 'post-reconnect same action_id lost cached identity');
        validateCachedOutcome(samePageCached, takeEvent);
        const replay = await events(savedCursor);
        const replayedTerminal = replay.events.filter((event) => event.kind === 'action_done' && event.action_id === takeCommand.action_id);
        must(replayedTerminal.length === 1 && replayedTerminal[0].ok === takeEvent.ok && replayedTerminal[0].target_id === takeEvent.target_id,
          'post-reconnect receipt is missing or differs');
        // Also exercises a fresh browser runtime and the gateway durable session/cache.
        await page.reload({ waitUntil: 'domcontentloaded' });
        await wait(async () => page.evaluate((key) => Boolean(window[key]?.snapshot?.().connected), cfg.observer), 'page reload bridge');
        const reloaded = await successful('world_enter');
        must(reloaded.entity_id === entityId && reloaded.avatar_id === cfg.avatar, 'page reload lost body/session identity');
        const freshRuntime = await snapshot();
        must(freshRuntime.objects[cupId].holder_id === null, 'reload restored stale holding before cached action replay');
        const freshCount = freshRuntime.executions[takeCommand.action_id] ?? 0;
        const cached = await submit(takeCommand);
        must(!cached.rejected && cached.status === 'completed', 'page reload lost completed action receipt');
        validateCachedOutcome(cached, takeEvent);
        const restored = await snapshot();
        const reloadExecutionCount = restored.runtime_executions
          ? restored.runtime_executions[takeCommand.action_id] ?? 0
          : (restored.executions[takeCommand.action_id] ?? 0) - freshCount;
        must(reloadExecutionCount === 0 && restored.objects[cupId].holder_id === null,
          'page reload re-executed completed take or restored stale cup holding');
        await visual(cupId); await shot('05-resumed');
        return { entity_id: entityId, next_since: replay.next_since, same_page_execution_count: 1,
          reload_execution_count: reloadExecutionCount,
          reload_counter_mode: restored.runtime_executions ? 'page runtime counter' : 'fresh page baseline delta',
          ws_outage: true, page_reload: true };
      }],
      [deterministicIds[7], async () => {
        const speech = `gate-${runId}`;
        await successful('world_say', { text: speech });
        await page.getByText(speech, { exact: true }).first().waitFor({ timeout: 10000 });
        const s = await snapshot();
        const seat = s.actors[entityId]?.current_seat_id ?? s.actors[entityId]?.seat_id;
        if (seat) must((await interact('stand', seat)).ok, 'stand failed');
        await human('release', occupiedSeat);
        const out = await successful('world_leave'); must(out.accepted === true, 'leave failed'); entered = false;
        await wait(async () => !(await snapshot()).actors[entityId], 'visual actor removal');
        const unseen = await call('world_state');
        must(unseen.error && ['not_in_world', 'world_not_entered'].includes(reason(unseen.data)), 'left actor can still perceive dining');
        must(pageErrors.length === 0, 'browser raised page exceptions');
        return { removed: true, page_error_count: 0 };
      }],
    ];
    for (let i = 0; i < sequence.length; i++) {
      if (!(await check(sequence[i][0], 'deterministic', sequence[i][1]))) {
        block(sequence.slice(i + 1).map(([id]) => id), 'deterministic', 'previous fixture step failed; no unsafe continuation');
        break;
      }
    }
    if (cfg.scope === 'all' || env.AIO_EMBODIED_MODEL_RUN === '1') {
      await check('live_model_replan', 'model', async () => {
        if (env.AIO_EMBODIED_MODEL_RUN !== '1') throw new Blocked('optional model run is not enabled; deterministic success is not autonomous decision evidence');
        if (report.cases.some((item) => item.category === 'deterministic' && item.status !== 'pass')) throw new Blocked('deterministic fixture did not finish cleanly');
        const base = env.AIO_EMBODIED_MODEL_BASE_URL, name = env.AIO_EMBODIED_MODEL_NAME, apiKey = env.AIO_EMBODIED_MODEL_API_KEY;
        if (!base || !name || !apiKey) throw new Blocked('missing AIO_EMBODIED_MODEL_BASE_URL/NAME/API_KEY');
        const endpoint = new URL(base); endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/chat/completions';
        must(['http:', 'https:'].includes(endpoint.protocol) && !endpoint.username && !endpoint.password, 'invalid model endpoint');
        const entry = await successful('world_enter'); entityId = entry.entity_id; entered = true;
        cursor = (await events(0)).next_since;
        let preempted = null, lastReceipt = null, modelConflict = false;
        for (let step = 0; step < 10; step++) {
          const perception = await successful('world_state');
          const response = await fetch(endpoint, { method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: name, temperature: 0, response_format: { type: 'json_object' }, messages: [
              { role: 'system', content: 'You control a dining-room Agent. Choose exactly one next action from approach/sit using a real target_id from perception, or done:true once seated. Respond JSON only: {action,target_id,done}. Use the latest failed receipt to choose another chair. Never choose an occupied chair.' },
              { role: 'user', content: JSON.stringify({ perception, last_receipt: lastReceipt }) },
            ] }), signal: AbortSignal.timeout(45000) });
          must(response.ok, `model HTTP ${response.status}`);
          const body = await response.json(), content = body.choices?.[0]?.message?.content;
          must(typeof content === 'string', 'model response has no decision');
          const decision = JSON.parse(content);
          report.model_calls.push({ provider_request_id: response.headers.get('x-request-id') || body.id || null,
            model: body.model || name, decision_sha256: createHash('sha256').update(content).digest('hex'), usage: body.usage ?? null,
            action: decision.action ?? null, target_id: decision.target_id ?? null });
          const s = await snapshot();
          const modelSeat = s.actors[entityId]?.current_seat_id ?? s.actors[entityId]?.seat_id;
          if (decision.done === true) {
            must(modelConflict && modelSeat && modelSeat !== preempted && report.model_calls.length >= 2,
              'model claimed done without real failed-chair feedback and alternate seating');
            await visual(); await shot('06-model-replanned');
            await human('release', preempted);
            return { model_call_count: report.model_calls.length, preempted_target: preempted, final_seat: modelSeat,
              decision_source: 'live user-side model HTTP responses', human_model_review: 'pending' };
          }
          must(['approach', 'sit'].includes(decision.action) && typeof decision.target_id === 'string', 'model chose invalid action; no scripted fallback');
          must(perception.interactables.some((item) => item.id === decision.target_id && ['seat', 'chair'].includes(item.kind)), 'model invented a target');
          if (!preempted && decision.action === 'approach') {
            preempted = decision.target_id;
            const race = await preemptMovingApproach(preempted);
            lastReceipt = race.done;
            modelConflict = true;
            continue;
          }
          lastReceipt = await interact(decision.action, decision.target_id);
          if (!lastReceipt.ok && ['seat_in_use', 'occupied', 'busy'].includes(lastReceipt.reason)) modelConflict = true;
        }
        throw new Error('live model exceeded bounded decision steps');
      });
    } else report.cases.push({ id: 'live_model_replan', category: 'model', status: 'not_run', detail: 'optional model mode disabled; not included in deterministic verdict' });
  } catch (error) {
    report.cases.push({ id: 'runtime', category: 'protocol', status: error instanceof Blocked ? 'blocked' : 'fail', detail: safe(String(error.message).slice(0, 600)) });
  } finally {
    if (ownerContext) await ownerContext.setOffline(false).catch(() => {});
    if (humanOccupied && page && cfg?.ui.add_guest) {
      try { await human('release'); report.cleanup.push('human fixture released'); }
      catch { report.cases.push({ id: 'human_cleanup', category: 'protocol', status: 'fail', detail: 'human fixture release failed' }); }
    }
    if (entered && agent) {
      try { const out = await call('world_leave'); must(!out.error && out.data.accepted === true, 'leave rejected'); report.cleanup.push('test Agent left dining'); }
      catch { report.cases.push({ id: 'agent_cleanup', category: 'protocol', status: 'fail', detail: 'test Agent leave failed' }); }
    }
    await browser?.close().catch(() => { report.cases.push({ id: 'browser_cleanup', category: 'protocol', status: 'fail', detail: 'browser close failed' }); });
    report.cleanup.push('no service/listener/watcher started; temporary accounts retained in main-owned scratch DB');
    for (const category of CATEGORIES) {
      const cases = report.cases.filter((item) => item.category === category);
      report.evidence_classes[category] = { pass: cases.filter((item) => item.status === 'pass').length,
        fail: cases.filter((item) => item.status === 'fail').length, blocked: cases.filter((item) => item.status === 'blocked').length,
        not_run: cases.filter((item) => item.status === 'not_run').length };
    }
    report.finished_at = new Date().toISOString(); report.exit_code = verdict(report.cases);
    if (cfg?.output) {
      try { await writeFile(join(cfg.output, `embodied-v1-${runId}.json`), JSON.stringify(safe(report), null, 2) + '\n', 'utf8'); }
      catch { report.exit_code = 1; console.error('FAIL evidence report write'); }
    }
    console.log(JSON.stringify(safe(report), null, 2));
    process.exitCode = report.exit_code;
  }
  return report.exit_code;
}

function selfTest() {
  // Guard tests only: adversarial receipts, stale cursors, redaction, fail-closed reporting.
  // These checks deliberately do not count as protocol/browser/model acceptance.
  const command = { action_id: 'a1', action: 'take', target_id: 'cup/left' };
  const valid = { kind: 'action_done', seq: 4, ...command, ok: true };
  const checks = [
    () => assert.equal(terminal([{ ...valid, kind: 'heard' }], command, 3), null),
    () => assert.equal(terminal([{ ...valid, action_id: 'other' }], command, 3), null),
    () => assert.deepEqual(terminal([valid], command, 3), valid),
    () => assert.throws(() => terminal([valid, valid], command, 3), /multiple/),
    () => assert.throws(() => terminal([{ ...valid, target_id: 'cup/wrong' }], command, 3), /mismatch/),
    () => assert.throws(() => terminal([valid], command, 4), /stale/),
    () => assert.throws(() => terminal([{ ...valid, scene: 'futian' }], command, 3), /another scene/),
    () => assert.throws(() => terminal([{ ...valid, ok: false }], command, 3), /reason/),
    () => assert.throws(() => validateAcceptance({ accepted: true, action_id: 'wrong', status: 'accepted' }, command), /mismatch/),
    () => assert.throws(() => validateAcceptance({ accepted: true, action_id: 'a1', status: 'done' }, command), /status/),
    () => assert.equal(terminal([], command, 3), null),
    () => validateCachedOutcome({ status: 'completed', result: valid }, valid),
    () => assert.throws(() => validateCachedOutcome({ status: 'completed', result: { ...valid, ok: false } }, valid), /changed ok/),
    () => assert.throws(() => validateSnapshot({ scene: 'futian', connected: true }), /dining/),
    () => assert.throws(() => validateSnapshot({ scene: SCENE, connected: true, actors: {}, seats: {}, objects: {} }), /executions/),
    () => assert.equal(verdict([{ status: 'pass' }, { status: 'blocked' }]), 2),
    () => assert.equal(verdict([{ status: 'blocked' }, { status: 'fail' }]), 1),
    () => assert.equal(verdict([{ status: 'pass' }, { status: 'not_run' }]), 0),
    () => assert.equal(JSON.stringify(scrub({ authorization: 'secret', nested: { password: 'pw', text: 'private' } })).includes('private'), false),
    () => assert.equal(scrub('http://localhost/?bridgeToken=abc&q=1'), 'http://localhost/?bridgeToken=[redacted]&q=1'),
    () => assert.equal(scrub('http://localhost/#bridgeToken=abc'), 'http://localhost/#bridgeToken=[redacted]'),
    () => assert.throws(() => localUrl('https://example.com', 'URL'), /local/),
    () => assert.throws(() => localUrl('http://localhost/?token=abc', 'URL'), /credentials/),
    () => assert.throws(() => config({}), /missing/),
  ];
  checks.forEach((fn, i) => { fn(); console.log(`PASS guard/${i + 1}`); });
  console.log(`Guard self-test ${checks.length}/${checks.length}; protocol=not_run deterministic=not_run model=not_run; no network/browser/services.`);
  return 0;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const code = await main();
  process.exitCode = process.exitCode || code;
}
