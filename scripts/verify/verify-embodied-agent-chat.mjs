import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { AioClient } from '../../examples/aio-agent/aio-client.mjs';
import {
  createEmbodiedController, createFixtureTaskDecider, createOpenAiCompatibleDecider, receiveAioTriggerTask,
} from '../../examples/world-agent/embodied-controller.mjs';

const scene = 'residential-dining';
const aio = new URL(process.env.AIO_BASE_URL ?? '');
const dining = new URL(process.env.DINING_URL ?? '');
for (const url of [aio, dining]) {
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), '仅在隔离本机测试服务注册账号');
}
const evidenceDir = process.env.AIO_EMBODIED_EVIDENCE_DIR;
assert(evidenceDir, '缺少 AIO_EMBODIED_EVIDENCE_DIR');
const fixture = process.argv.includes('--fixture');
const model = process.env.AIO_EMBODIED_MODEL_NAME;
const providerIds = [];
const calls = [];

async function request(endpoint, data, { method = 'POST', cookie } = {}) {
  const response = await fetch(new URL(endpoint, aio), {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...(data ? { 'content-type': 'application/json' } : {}) },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  assert(response.ok, `${method} ${endpoint} 返回 ${response.status}`);
  return { data: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

async function until(read, message, timeout = 12_000) {
  const end = Date.now() + timeout;
  do {
    if (await read()) return;
    await delay(35);
  } while (Date.now() < end);
  throw new Error(message);
}

const owner = await request('/api/auth/register', {
  email: randomUUID() + '@example.test', password: randomUUID(), display_name: '餐区测试主人',
});
const ownerId = owner.data.me.id;
const cookie = owner.cookie;
const { data: registered } = await request('/api/agents', { display_name: 'DeepSeek quiet' }, { cookie });
const agentId = registered.agent.id;
const client = new AioClient({ baseUrl: aio.href, token: registered.token, clientLabel: 'embodied-chat-v1' });
await client.initialize();
await request(`/api/agents/${agentId}/world`, { allow: true }, { method: 'PATCH', cookie });
await request(`/api/agents/${agentId}/embodiment`, { avatarId: 'deepseek-quiet' }, { method: 'PATCH', cookie });
const { data: ticket } = await request(`/api/agents/${agentId}/embodiment/room`, null, { cookie });
assert.equal(new URL(ticket.url).origin, dining.origin);
const { data: group } = await request('/api/conversations', { title: '住宅餐区联调', member_ids: [agentId] }, { cookie });
const conversationId = group.conversation.id;

const browsers = process.env.CHROMIUM_PATH ? [{ executablePath: process.env.CHROMIUM_PATH }] : [{}, { channel: 'chrome' }, { channel: 'msedge' }];
let browser;
let launchError;
for (const options of browsers) {
  try { browser = await chromium.launch({ headless: true, ...options }); break; } catch (error) { launchError = error; }
}
if (!browser) throw launchError;
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const unexpected = [];
  page.on('pageerror', (error) => unexpected.push(error.name));
  await page.goto(ticket.url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForFunction(() => window.embodiedAgentV1?.snapshot().connected === true, null, { timeout: 45_000 });
  await page.locator('#guest[aria-pressed=false]').click();
  const state = () => page.evaluate(() => window.embodiedAgentV1.snapshot());
  await until(async () => Boolean((await state()).actors['p:guest']), '真人操控角色未加载');
  const { data: message } = await request(`/api/conversations/${conversationId}/messages`, {
    body: '到餐桌旁找个空位坐，我等会儿过来。', client_msg_id: randomUUID(), mentions: [agentId],
  }, { cookie });
  assert(message.accepted, 'AIO 真人群消息未持久化');
  const selected = await receiveAioTriggerTask({ client, conversationId, senderId: ownerId, agentId, cursor: 0, maxPolls: 3 });
  if (!selected.task) console.log('触发事件被过滤', JSON.stringify(selected.ignored));
  assert.equal(selected.task?.kind, 'seat', 'Agent 未通过 MCP whats_new 收到群聊就座任务');
  console.log('PASS AIO 真人发群消息并 @ Agent，用户侧收到具身任务');

  const entityId = 'a:aio:' + agentId;
  let preempted;
  const instrumentedClient = {
    async callTool(name, args) {
      const race = name === 'world_interact' && args.action === 'approach' && !preempted;
      const before = race ? (await state()).actors[entityId]?.position : null;
      const data = await client.callTool(name, args);
      if (race && data.json?.accepted) {
        preempted = args.target_id;
        assert(before, '已绑定演员未进入场景');
        await until(async () => {
          const actor = (await state()).actors[entityId];
          return actor?.busy && Math.hypot(actor.position[0] - before[0], actor.position[2] - before[2]) > .10;
        }, '未观察到 Agent 沿途行走');
        assert.equal((await state()).seats[preempted].holder_id, null, 'Agent 预留了尚未到达的椅子');
        await page.locator(`#actors [data-seat-id="${preempted}"]`).click({ timeout: 4000 });
        await until(async () => (await state()).seats[preempted].holder_id === 'p:guest', '真人未抢到该座位');
        console.log('PASS 真人在 Agent 行走时占用目标椅子');
      }
      return data;
    },
  };
  const adapter = fixture ? createFixtureTaskDecider(selected.task) : createOpenAiCompatibleDecider({
    baseUrl: process.env.AIO_EMBODIED_MODEL_BASE_URL, apiKey: process.env.AIO_EMBODIED_MODEL_API_KEY,
    model, timeoutMs: 45_000,
    async fetchImpl(url, init) {
      const res = await fetch(url, init);
      const meta = await res.clone().json();
      providerIds.push({ id: res.headers.get('x-request-id') ?? meta.id ?? null, model: meta.model ?? model });
      return res;
    },
  });
  const decide = async (perception, memory, context) => {
    const decision = await adapter(perception, memory, context);
    const action = decision.action ?? decision.actions?.[0];
    calls.push({ previous_reason: memory.last_receipt?.reason ?? null, action: action?.action, target_id: action?.target_id });
    return decision;
  };
  const controller = createEmbodiedController({ client: instrumentedClient, decide, receiptTimeoutMs: 15_000 });
  const result = await controller.runTask(selected.task);
  assert.equal(result.status, 'done');
  assert(result.receipts.some((receipt) => receipt.action === 'approach' && receipt.target_id === preempted &&
    !receipt.ok && receipt.reason === 'seat_in_use'), 'Agent 未收到途中占用产生的失败终态');
  await until(async () => (await state()).actors[entityId]?.phase === 'seated', 'Agent 没有在另一把椅子上坐稳');
  const final = (await state()).actors[entityId];
  assert.equal(final.phase, 'seated');
  assert.notEqual(final.seat_id, preempted);
  assert(calls.some((entry) => entry.previous_reason === 'seat_in_use' && entry.target_id === final.seat_id),
    '缺少模型基于失败回执选择另一席的决策');
  assert.deepEqual(unexpected, []);
  if (!fixture) assert(providerIds.length >= 3 && providerIds.every((entry) => entry.id && entry.model === model));
  const screenshot = 'group-trigger-replanned.png';
  await page.screenshot({ path: path.join(evidenceDir, screenshot) });
  const shared = await client.callTool('world_say', { scene, text: '刚才那把有人坐了，我换了一个空位。' });
  assert.equal(shared.json?.accepted, true);
  await controller.leaveWorld();
  await writeFile(path.join(evidenceDir, 'group-trigger-proof.json'), JSON.stringify({
    decision_source: fixture ? 'deterministic fixture' : 'live user-side model',
    trigger_event_id: selected.task.source_event_id, conversation_id: conversationId, avatar_id: final.avatar_id,
    preempted, final_seat: final.seat_id, decisions: calls, model_requests: providerIds, screenshot,
  }, null, 2) + '\n', 'utf8');
  console.log('PASS 群聊触发后，Agent 因真实失败回执改坐另一把椅子');
} finally {
  await browser.close();
}
