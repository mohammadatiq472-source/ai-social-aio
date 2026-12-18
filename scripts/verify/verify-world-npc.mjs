import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const worldUrl = new URL(process.env.WORLD_URL || 'http://127.0.0.1:5173/');
const bridgeToken = randomUUID();
const npcToken = randomUUID();
const operators = { primary: '101', secondary: '102', regular: '103', disabled: '104' };
Object.assign(process.env, {
  PORT: '0', HOST: '127.0.0.1', GW_TOKEN: bridgeToken,
  WORLD_API_URL: worldUrl.origin, WORLD_GATEWAY_TOKEN: bridgeToken,
  WORLD_NPC_TOKEN: npcToken, WORLD_NPC_OPERATOR_IDS: '101,102,104', WORLD_DEV_ALLOW: '0',
});
delete process.env.DATABASE_URL;

async function until(read, message, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error(message);
}

let server;
let browser;
let preview;
let passed = 0;
function ok(message) {
  console.log(`PASS ${++passed} ${message}`);
}

try {
  if (process.argv.includes('--temporary-preview')) {
    const { createServer } = await import('../../world/node_modules/vite/dist/node/index.js');
    preview = await createServer({
      root: fileURLToPath(new URL('../../world/', import.meta.url)),
      server: { host: '127.0.0.1', port: Number(worldUrl.port), strictPort: true },
    });
    await preview.listen();
  }
  assert.equal((await fetch(worldUrl, { signal: AbortSignal.timeout(30_000) })).ok, true, '需要可达的世界预览');
  ({ server } = await import('../../world/scripts/agent-gateway.mjs'));
  if (!server.listening) await once(server, 'listening');
  const gateway = `http://127.0.0.1:${server.address().port}`;
  process.env.WORLD_GATEWAY_URL = gateway;
  console.log(`[npc] 临时网关 ${gateway}`);
  const { pool } = await import('../../src/db.mjs');
  pool.query = async (sql, values) => {
    assert.equal(sql, 'SELECT can_enter_world FROM agents WHERE principal_id = $1');
    return { rows: [{ can_enter_world: values[0] !== operators.disabled }] };
  };
  const { createMcp } = await import('../../src/mcp/server.mjs');
  const mcp = createMcp({
    auth: { authenticateAgent: async (header) => {
      const id = operators[header?.slice(7)];
      return id ? { actor: { id, kind: 'agent', displayName: 'NPC verifier' } } : null;
    } },
    query: { whatsNewFor: async () => [], listConversationsFor: async () => [] },
    submit: async () => { throw new Error('Unexpected AIO business write'); },
    logger: { info() {}, warn() {}, error() {} },
  });
  let requestId = 0;
  async function rpc(role, method, params) {
    const response = await mcp.handle({ jsonrpc: '2.0', id: ++requestId, method, params }, 'Bearer ' + role);
    assert.equal(response.status, 200);
    assert.ok(response.body.result, JSON.stringify(response.body));
    return response.body.result;
  }
  async function call(role, name, args = {}) {
    const result = await rpc(role, 'tools/call', { name, arguments: args });
    return { error: result.isError, data: JSON.parse(result.content[0].text) };
  }
  const npc = (op, args, role = 'primary') => call(role, 'world_npc_' + op, args);
  const getList = async () => {
    const result = await npc('list');
    assert.equal(result.error, false, JSON.stringify(result.data));
    return result.data.npcs;
  };
  const npcNames = (await rpc('primary', 'tools/list')).tools.filter((tool) => tool.name.startsWith('world_npc_'));
  assert.equal(npcNames.length, 4);
  assert.equal((await rpc('regular', 'tools/list')).tools.some((tool) => tool.name.startsWith('world_npc_')), false);
  assert.equal((await npc('list', {}, 'regular')).data.reason, 'forbidden');
  assert.equal((await npc('list', {}, 'disabled')).data.reason, 'world_not_allowed');
  assert.equal((await fetch(gateway + '/npc/list?agentId=101', { headers: { authorization: 'Bearer ' + bridgeToken } })).status, 401);
  ok('运营 MCP 工具可见，普通 Agent 和桥接令牌都无 NPC 管理权限');

  const launchOptions = process.env.CHROMIUM_PATH ? [{ executablePath: process.env.CHROMIUM_PATH }] : [
    {}, { channel: 'chrome' }, { channel: 'msedge' },
  ];
  let launchError;
  for (const options of launchOptions) {
    try {
      browser = await chromium.launch({ headless: true, ...options });
      break;
    } catch (error) {
      launchError = error;
    }
  }
  if (!browser) throw launchError;
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  worldUrl.searchParams.set('agents', '1');
  worldUrl.searchParams.set('bridge', gateway);
  worldUrl.searchParams.set('bridgeToken', bridgeToken);
  await page.goto(worldUrl.href, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => window.__bridgeDebug?.connected(), null, { timeout: 45_000 });
  ok('真实浏览器通过 WebSocket 连上正式网关');
  const specs = [-6, 0, 6].map((x, i) => ({
    id: 'npc/verify-' + (i + 1), name: '日程角色 ' + (i + 1), home: [x, -8],
    schedule: { morning: { position: [x, -3], lines: ['早上好'], ...(i === 0 ? { emote: 'bow' } : {}) } },
  }));
  const allCreated = await Promise.all(specs.map((spec) => npc('create', spec)));
  allCreated.forEach((result, i) => {
    assert.equal(result.error, false, JSON.stringify(result.data));
    assert.equal(result.data.position[0], specs[i].home[0]);
    assert.equal(result.data.position[2], specs[i].home[1]);
  });
  assert.equal((await npc('create', specs[0])).data.reason, 'npc_exists');
  assert.equal((await getList()).length, 3);
  ok('并发创建 3 个 NPC，使用独立出生点，重复 ID 被拒绝');

  const first = specs[0];
  const early = await getList();
  assert.ok(early.every((entry) => entry.position[2] < -4), JSON.stringify(early));
  const firstBusy = await until(async () => {
    const rows = await getList();
    if (!(rows.find((entry) => entry.id === first.id)?.busy_remaining_ms > 300)) return false;
    const out = await npc('control', { id: first.id, mode: 'takeover', action: { op: 'goto', x: -6, z: 2 } });
    if (!out.error) throw new Error('日程一次性动作期间接管成功');
    return out.data.reason === 'busy' && out.data.remaining_ms > 0 && out.data;
  }, '没有取得日程一次性动作 busy 回执');
  assert.ok(firstBusy.remaining_ms > 0);
  await until(async () => (await getList()).every((entry) => Math.abs(entry.position[2] + 3) < 1),
    '3 个 NPC 未全部走到日程点');
  await page.waitForFunction((ids) => ids.every((id) => window.__bridgeDebug.avatars().some((entry) => entry.id === id)),
    specs.map(({ id }) => id));
  await page.waitForFunction(() => window.__bridgeDebug.bubbleCount() > 0);
  ok('3 个 NPC 真实移动并显示化身、主动台词，日程动作期间接管返回剩余毫秒');

  const controlled = await until(async () => {
    const result = await npc('control', { id: first.id, mode: 'takeover', action: { op: 'goto', x: -6, z: 2 } });
    if (!result.error) return result.data;
    assert.equal(result.data.reason, 'busy', JSON.stringify(result.data));
    return false;
  }, '一次性动作结束后无法接管');
  assert.equal(controlled.controller, 'agent');
  const collision = await npc('control', { id: first.id, mode: 'takeover' }, 'secondary');
  assert.equal(collision.data.reason, 'busy');
  assert.equal((await npc('remove', { id: first.id }, 'secondary')).data.reason, 'busy');
  const firstPosition = async () => (await getList()).find((entry) => entry.id === first.id).position;
  await until(async () => Math.abs((await firstPosition())[2] - 2) < 1, '接管移动未到目标');
  assert.equal((await npc('control', { id: first.id, mode: 'release' })).data.controller, 'schedule');
  await until(async () => Math.abs((await firstPosition())[2] + 3) < 1, '释放后未恢复日程');
  ok('接管覆盖日程、另一运营账号不可抢占或删除，释放后 NPC 走回日程点');

  const entered = await call('primary', 'world_enter', { name: 'NPC verifier', x: 3, z: 3 });
  assert.equal(entered.error, false, JSON.stringify(entered.data));
  const state = () => call('primary', 'world_state');
  assert.equal((await state()).data.npcs.length, 3);
  for (const spec of specs) assert.equal((await npc('remove', { id: spec.id })).error, false);
  assert.equal((await state()).data.npcs.length, 0);
  assert.equal((await getList()).length, 0);
  assert.equal((await npc('remove', { id: first.id })).data.reason, 'npc_not_found');
  const capacitySpecs = Array.from({ length: 8 }, (_, i) => ({
    id: 'npc/capacity-' + i, name: '容量角色 ' + i, home: [i - 4, -12],
  }));
  for (const spec of capacitySpecs) assert.equal((await npc('create', spec)).error, false);
  assert.equal((await npc('create', { ...specs[0], id: 'npc/over-limit' })).data.reason, 'npc_limit');
  for (const spec of capacitySpecs) assert.equal((await npc('remove', { id: spec.id })).error, false);
  await page.waitForFunction(() => window.__bridgeDebug.avatars().every((entry) => !entry.id.startsWith('npc/')));
  assert.deepEqual(pageErrors, []);
  ok('第 9 个 NPC 被拒绝，移除同步清理列表、world_state、画面化身，无页面异常');
  console.log(`\nNPC 端到端通过 ${passed}/6`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      if (server?.listening) await new Promise((resolve) => server.close(resolve));
    } finally {
      await preview?.close();
    }
  }
}
