#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';

const raw = process.env.WORLD_FLAG_ADMIN_URL;
assert(raw, 'Set WORLD_FLAG_ADMIN_URL to the postgres maintenance database of an isolated local test instance.');
const adminUrl = new URL(raw);
assert(['postgres:', 'postgresql:'].includes(adminUrl.protocol)
  && adminUrl.hostname === '127.0.0.1' && adminUrl.pathname === '/postgres'
  && adminUrl.port && adminUrl.port !== '5432' && !adminUrl.search,
'Use an isolated PostgreSQL instance on an explicit non-default loopback port.');

const scratchName = `scratch_world_flag_${randomBytes(8).toString('hex')}`;
const scratchUrl = new URL(adminUrl);
scratchUrl.pathname = `/${scratchName}`;
const admin = new pg.Client({ connectionString: adminUrl.href, connectionTimeoutMillis: 5000 });
const fixture = new pg.Client({ connectionString: scratchUrl.href, connectionTimeoutMillis: 5000 });
let created = false;
let pools;
let passed = 0;
let failed = 0;
const realFetch = globalThis.fetch;

async function check(name, exercise) {
  try {
    await exercise();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n${error.message}`);
  }
}

try {
  await admin.connect();
  await admin.query(`CREATE DATABASE "${scratchName}"`);
  created = true;
  await fixture.connect();
  await fixture.query(`
    CREATE TABLE agents (principal_id bigint PRIMARY KEY, can_enter_world boolean NOT NULL);
    INSERT INTO agents (principal_id, can_enter_world) VALUES (41, false);
  `);

  process.env.DATABASE_URL = scratchUrl.href;
  process.env.WRITER_DATABASE_URL = scratchUrl.href;
  process.env.WORLD_API_URL = 'http://127.0.0.1:1';
  process.env.WORLD_GATEWAY_URL = process.env.WORLD_API_URL;
  delete process.env.WORLD_DEV_ALLOW;
  pools = await import('../../src/db.mjs');
  const { checkWorldAllowed } = await import('../../src/world/gateway.mjs');
  const { handleWorldTool } = await import('../../src/mcp/world-tools.mjs');

  const gatewayCalls = [];
  globalThis.fetch = async (url, request) => {
    assert.equal(url, 'http://127.0.0.1:1/agents/enter');
    assert.equal(request.method, 'POST');
    gatewayCalls.push(JSON.parse(request.body));
    return Response.json({ entityId: 'test-world-entity', position: [0, 0, 0] });
  };

  async function enter(id) {
    const { content, isError } = await handleWorldTool('world_enter', { id }, {});
    return { isError, body: JSON.parse(content[0].text) };
  }

  async function verifyDenied(id) {
    const callsBefore = gatewayCalls.length;
    const result = await enter(id);
    assert.equal(result.body.reason, 'world_not_allowed');
    assert.equal(result.body.accepted, false);
    assert(result.isError);
    assert.match(result.body.message, /找主人打开/);
    assert.equal(gatewayCalls.length, callsBefore);
  }

  await check('主人开关关闭：world_not_allowed，提示找主人打开开关', async () => {
    await verifyDenied(41);
  });

  await fixture.query('UPDATE agents SET can_enter_world = true WHERE principal_id = 41');
  await check('同一 Agent 打开开关：world_enter 接受，网关收到 Agent ID', async () => {
    const callsBefore = gatewayCalls.length;
    const result = await enter(41);
    assert.equal(result.body.accepted, true, result.body.reason ?? '');
    assert.equal(result.body.entity_id, 'test-world-entity');
    assert.equal(result.isError, false);
    assert.equal(gatewayCalls.length, callsBefore + 1);
    assert.equal(gatewayCalls.at(-1).agentId, '41');
  });

  await check('不存在的 Agent：world_not_allowed，未调用网关', async () => {
    await verifyDenied(42);
  });

  await fixture.query('ALTER TABLE agents RENAME TO agents_fixture');
  await check('生产数据库其他异常：原样抛出 PostgreSQL 42P01', async () => {
    await assert.rejects(checkWorldAllowed(41), { code: '42P01' });
  });
  await fixture.query('ALTER TABLE agents_fixture RENAME TO agents');

  process.env.WORLD_DEV_ALLOW = '1';
  const dev = await import('../../src/world/gateway.mjs?world-flag-dev');
  delete process.env.WORLD_DEV_ALLOW;
  await fixture.query('UPDATE agents SET can_enter_world = false WHERE principal_id = 41');
  await check('研发放行已开启、列仍存在：关闭的主人开关仍拒绝', async () => {
    assert.equal(await dev.checkWorldAllowed(41), false);
  });

  await fixture.query('ALTER TABLE agents DROP COLUMN can_enter_world');
  await check('列不存在（42703）且未开研发放行：unavailable，MCP 提示迁移 031', async () => {
    await assert.rejects(fixture.query('SELECT can_enter_world FROM agents'), { code: '42703' });
    const callsBefore = gatewayCalls.length;
    assert.equal(await checkWorldAllowed(41), 'unavailable');
    const result = await enter(41);
    assert.equal(result.body.reason, 'world_not_allowed');
    assert.match(result.body.message, /迁移 031/);
    assert.equal(gatewayCalls.length, callsBefore);
  });

  await check('列不存在（42703）且开启研发放行：允许', async () => {
    assert.equal(await dev.checkWorldAllowed(41), true);
  });
} finally {
  globalThis.fetch = realFetch;
  try {
    if (pools) await Promise.all([pools.pool.end(), pools.writerPool.end()]);
    await fixture.end();
    if (created) await admin.query(`DROP DATABASE "${scratchName}"`);
  } finally {
    await admin.end();
  }
}

console.log(`\n世界主人开关：${passed}/${passed + failed} 通过`);
process.exitCode = failed ? 1 : 0;
