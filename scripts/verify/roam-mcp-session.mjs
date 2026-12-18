import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AioClient } from '../../examples/aio-agent/aio-client.mjs';

// Run with the local scratch runner, which does not reuse an account or database.
export async function createRoamMcpSession() {
  const baseUrl = process.env.AIO_BASE_URL;
  assert.ok(baseUrl && new URL(baseUrl).hostname === '127.0.0.1', '漫游 MCP 验证需要本机临时 AIO');
  const suffix = randomUUID();
  const worldName = '漫游 Agent';

  async function api(path, method, data, cookie) {
    const response = await fetch(new URL(path, baseUrl), {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200, `${method} ${path} failed`);
    return { response, data: await response.json() };
  }

  const registration = await api('/api/auth/register', 'POST', {
    email: `roam-${suffix}@example.test`, password: `${suffix}-Aa7!`, display_name: '漫游验收主人',
  });
  const cookie = registration.response.headers.get('set-cookie')?.match(/(?:^|,\s*)(sid=[^;]+)/)?.[1];
  assert.ok(cookie, '注册没有发返回会话');
  const { data: account } = await api('/api/agents', 'POST', { display_name: worldName }, cookie);
  assert.ok(account.agent?.id && /^qqa_/.test(account.token), 'Agent 创建失败');
  const client = new AioClient({ baseUrl, token: account.token, clientLabel: 'roam-gate' });
  await client.initialize();
  const denied = await client.callTool('world_look', { explore: true });
  assert.ok(denied.isError && denied.reason === 'world_not_allowed');
  const { data: enabled } = await api(`/api/agents/${account.agent.id}/world`, 'PATCH', { allow: true }, cookie);
  assert.equal(enabled.canEnterWorld, true);
  const toolList = await client.rpc('tools/list', {});
  assert.equal(toolList.tools.find((item) => item.name === 'world_look')?.inputSchema.properties.explore?.type, 'boolean');

  async function call(name, args) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { json, content, isError, reason } = await client.callTool(name, args);
      assert.ok(json && typeof json === 'object', `${name}: invalid MCP response`);
      const waitMs = json.retry_after_ms;
      if (!isError) return { ok: true, ...json, ...(name === 'world_snapshot' ? { content } : {}) };
      if ((name === 'world_look' || name === 'world_events') && Number.isFinite(waitMs)
        && waitMs > 0 && Date.now() + waitMs < deadline) {
        await delay(waitMs + 50);
        continue;
      }
      return { ok: false, ...json, reason };
    }
  }

  return { agentId: String(account.agent.id), call };
}
