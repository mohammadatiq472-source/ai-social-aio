#!/usr/bin/env node
// 验证：Agent 世界身体绑定（AIO 身份与身体设置）。
//
// 两种模式：
//   1) 离线结构检查（默认，无需数据库）：模块导出、迁移 SQL、REST 路由、前端接线、与餐桌网关字面量对齐。
//   2) 真实数据库集成（给 EMBODIMENT_ADMIN_URL 时）：在隔离 scratch 库上真跑迁移 033 与 readEmbodimentProfile，
//      覆盖：未绑定默认、upsert 切换、解绑、CHECK 拒绝非法化身、FK 拒绝未知 Agent、所有者隔离、级联删除、表缺失降级。
//
// 用法（集成）：
//   EMBODIMENT_ADMIN_URL='postgres://postgres@127.0.0.1:5433/postgres' \
//     node scripts/verify/verify-embodiment-profile.mjs
//   要求：隔离实例、显式非默认 loopback 端口（不许 5432）、库名 /postgres，避免误连生产。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
let failed = 0;
async function check(name, exercise) {
  try {
    await exercise();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n  ${error.message}`);
  }
}

// ───────────────────────────── 离线结构检查 ─────────────────────────────
const migrationSql = read('sql/migrations/033_world_embodiment_profile.sql');
const moduleSrc = read('src/world/embodiment-profile.mjs');
const routesSrc = read('src/http/routes.mjs');
const apiSrc = read('web/src/api.ts');
const agentsViewSrc = read('web/src/components/AgentsView.tsx');
const componentSrc = read('web/src/components/agents/EmbodimentSettings.tsx');
const diningGatewaySrc = read('world/scripts/dining-agent-gateway.mjs');
const diningRoomTicketPath = path.join(ROOT, 'src/world/dining-room-ticket.mjs');
const diningRoomTicketSrc = fs.existsSync(diningRoomTicketPath)
  ? fs.readFileSync(diningRoomTicketPath, 'utf8')
  : null;

await check('迁移建表 world_embodiment_profiles，主键是 agent 的 principal_id', () => {
  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS world_embodiment_profiles/);
  assert.match(migrationSql, /agent_principal_id\s+BIGINT PRIMARY KEY REFERENCES agents\(principal_id\) ON DELETE CASCADE/);
});

await check('迁移 CHECK 只认两种已验收化身字面量，且允许 NULL（未绑定）', () => {
  assert.match(migrationSql, /avatar_id IN \('deepseek-quiet', 'whale-girl'\)/);
  assert.match(migrationSql, /avatar_id IS NULL OR/);
});

await check('模块导出 readEmbodimentProfile / EMBODIMENT_AVATAR_IDS / isValidAvatarId', () => {
  assert.match(moduleSrc, /export async function readEmbodimentProfile/);
  assert.match(moduleSrc, /export const EMBODIMENT_AVATAR_IDS = Object\.freeze\(\['deepseek-quiet', 'whale-girl'\]\)/);
  assert.match(moduleSrc, /export function isValidAvatarId/);
  assert.match(moduleSrc, /return \{ avatar_id: value == null \|\| value === '' \? null : String\(value\) \}/);
});

await check('模块对 42P01（表缺失）降级为未绑定，不抛异常', () => {
  assert.match(moduleSrc, /err\?\.code === '42P01'/);
  assert.match(moduleSrc, /return \{ avatar_id: null \}/);
});

await check('REST：GET/PATCH /api/agents/:id/embodiment，含所有者守卫与迁移缺失 503', () => {
  assert.match(routesSrc, /fastify\.get\('\/api\/agents\/:id\/embodiment'/);
  assert.match(routesSrc, /fastify\.patch\('\/api\/agents\/:id\/embodiment'/);
  assert.match(routesSrc, /SELECT 1 FROM agents WHERE principal_id = \$1 AND owner_user_id = \$2/);
  assert.match(routesSrc, /迁移 033_world_embodiment_profile\.sql 未执行/);
  assert.match(routesSrc, /error: 'invalid_avatar'/);
});

await check('前端 api 暴露 agentEmbodiment / setAgentEmbodiment', () => {
  assert.match(apiSrc, /async agentEmbodiment\(agentId: number\)/);
  assert.match(apiSrc, /async setAgentEmbodiment\(agentId: number, avatarId: string \| null\)/);
});

await check('「我的 AI」AgentsView 已挂载 EmbodimentSettings，且组件调用 api.setAgentEmbodiment', () => {
  assert.match(agentsViewSrc, /import \{ EmbodimentSettings \} from '\.\/agents\/EmbodimentSettings'/);
  assert.match(agentsViewSrc, /<EmbodimentSettings agentId=\{agent\.id\}/);
  assert.match(componentSrc, /api\.setAgentEmbodiment/);
  assert.match(componentSrc, /api\.agentEmbodiment/);
});

await check('与餐桌网关契约对齐：dining gateway 校验的化身字面量与本模块一致', () => {
  // 下游 gate 只认这两个字面量，否则 avatar_required；本模块的白名单必须逐字相同。
  for (const literal of ['deepseek-quiet', 'whale-girl']) {
    assert.ok(diningGatewaySrc.includes(`'${literal}'`), `dining gateway 缺少 ${literal}`);
    assert.ok(moduleSrc.includes(`'${literal}'`), `embodiment 模块缺少 ${literal}`);
  }
});

// ── 第二版：主人从「我的 AI」打开自己 Agent 的真实住宅 ──
await check('REST：POST /api/agents/:id/embodiment/room 存在且只做门控转发', () => {
  assert.match(routesSrc, /fastify\.post\('\/api\/agents\/:id\/embodiment\/room'/);
  assert.match(routesSrc, /SELECT can_enter_world FROM agents WHERE principal_id = \$1 AND owner_user_id = \$2/);
  // 三个前置条件都要显式判定
  assert.match(routesSrc, /error: 'world_not_allowed'/);
  assert.match(routesSrc, /error: 'avatar_required'/);
  assert.match(routesSrc, /error: 'world_disabled'/);
  // 票据由主代理模块提供，路由只调用、不持密钥
  assert.match(routesSrc, /mod\.diningRoomUrl\(agentId\)/);
  assert.match(routesSrc, /mod\.diningRoomEnabled\(\)/);
});

await check('REST：房间票据模块用动态 import 容错，缺失时不打挂整站', () => {
  assert.match(routesSrc, /import\('\.\.\/world\/dining-room-ticket\.mjs'\)/);
  assert.match(routesSrc, /ERR_MODULE_NOT_FOUND/);
});

await check('GET /api/agents/:id/embodiment 返回 roomEnabled（前端据此显隐按钮）', () => {
  assert.match(routesSrc, /avatars: EMBODIMENT_AVATAR_IDS, roomEnabled/);
});

await check('前端 api 暴露 agentRoom，组件用 roomEnabled 显隐并新标签打开（noopener,noreferrer）', () => {
  assert.match(apiSrc, /async agentRoom\(agentId: number\)/);
  assert.match(componentSrc, /api\.agentRoom\(agentId\)/);
  assert.match(componentSrc, /window\.open\(url, '_blank', 'noopener,noreferrer'\)/);
  assert.match(componentSrc, /roomEnabled \? \(/);
  assert.match(componentSrc, /进入住宅/);
});

await check('types：AgentEmbodiment.roomEnabled 存在', () => {
  assert.match(read('web/src/types.ts'), /roomEnabled: boolean/);
});

await check('主代理票据模块契约（存在时才校验；未落地则跳过并提示）', () => {
  if (!diningRoomTicketSrc) {
    console.log('  · src/world/dining-room-ticket.mjs 尚未落地（主代理负责），跳过导出签名断言；路由已按动态 import 容错');
    return;
  }
  // 同步导出 + 两个函数名
  assert.match(diningRoomTicketSrc, /export function diningRoomUrl|export const diningRoomUrl/);
  assert.match(diningRoomTicketSrc, /export function diningRoomEnabled|export const diningRoomEnabled/);
  assert.doesNotMatch(diningRoomTicketSrc, /export async function diningRoomUrl/);
});

// ───────────────────────────── 真实数据库集成（可选） ─────────────────────────────
const rawAdminUrl = process.env.EMBODIMENT_ADMIN_URL;
if (rawAdminUrl) {
  const adminUrl = new URL(rawAdminUrl);
  assert(['postgres:', 'postgresql:'].includes(adminUrl.protocol)
    && adminUrl.hostname === '127.0.0.1' && adminUrl.pathname === '/postgres'
    && adminUrl.port && adminUrl.port !== '5432' && !adminUrl.search,
  'EMBODIMENT_ADMIN_URL 必须是隔离 loopback 实例、非 5432、维护库 /postgres');

  const scratchName = `scratch_embodiment_${randomBytes(6).toString('hex')}`;
  const scratchUrl = new URL(adminUrl);
  scratchUrl.pathname = `/${scratchName}`;
  const admin = new pg.Client({ connectionString: adminUrl.href, connectionTimeoutMillis: 5000 });
  const fixture = new pg.Client({ connectionString: scratchUrl.href, connectionTimeoutMillis: 5000 });
  let created = false;
  let pools;

  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratchName}"`);
    created = true;
    await fixture.connect();
    // 最小真实骨架：principals + agents（迁移 033 的 FK 目标）。owner_user_id 也引用 principals。
    await fixture.query(`
      CREATE TABLE principals (id bigint PRIMARY KEY);
      CREATE TABLE agents (
        principal_id bigint PRIMARY KEY REFERENCES principals(id) ON DELETE CASCADE,
        owner_user_id bigint NOT NULL REFERENCES principals(id) ON DELETE CASCADE
      );
      INSERT INTO principals (id) VALUES (1), (2), (100), (101);
      INSERT INTO agents (principal_id, owner_user_id) VALUES (100, 1), (101, 2);
    `);
    // 真跑迁移文件（两遍，确认可重放：IF NOT EXISTS）
    await fixture.query(migrationSql);
    await fixture.query(migrationSql);

    process.env.DATABASE_URL = scratchUrl.href;
    process.env.WRITER_DATABASE_URL = scratchUrl.href;
    const { readEmbodimentProfile } = await import('../../src/world/embodiment-profile.mjs');
    pools = await import('../../src/db.mjs');

    const upsert = (agentId, avatarId) => fixture.query(
      `INSERT INTO world_embodiment_profiles (agent_principal_id, avatar_id, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (agent_principal_id)
       DO UPDATE SET avatar_id = EXCLUDED.avatar_id, updated_at = now()`,
      [agentId, avatarId],
    );
    const ownerCan = async (agentId, ownerId) => (await fixture.query(
      'SELECT 1 FROM agents WHERE principal_id = $1 AND owner_user_id = $2', [agentId, ownerId],
    )).rowCount === 1;

    await check('[DB] 迁移建出 world_embodiment_profiles 且含 CHECK 约束', async () => {
      const { rows } = await fixture.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = 'world_embodiment_profiles' ORDER BY ordinal_position`);
      assert.deepEqual(rows.map((r) => r.column_name), ['agent_principal_id', 'avatar_id', 'updated_at']);
      const chk = await fixture.query(
        `SELECT 1 FROM information_schema.table_constraints
          WHERE table_name = 'world_embodiment_profiles' AND constraint_type = 'CHECK'`);
      assert.ok(chk.rowCount >= 1);
    });

    await check('[DB] 未绑定默认：无行 = { avatar_id: null }', async () => {
      assert.deepEqual(await readEmbodimentProfile(100), { avatar_id: null });
    });

    await check('[DB] upsert 绑定 deepseek-quiet → 读到同一字面量', async () => {
      await upsert(100, 'deepseek-quiet');
      assert.deepEqual(await readEmbodimentProfile(100), { avatar_id: 'deepseek-quiet' });
    });

    await check('[DB] 改绑 whale-girl → 同一 Agent 行覆盖，不新增行', async () => {
      await upsert(100, 'whale-girl');
      assert.deepEqual(await readEmbodimentProfile(100), { avatar_id: 'whale-girl' });
      const cnt = await fixture.query(
        'SELECT count(*)::int AS n FROM world_embodiment_profiles WHERE agent_principal_id = 100');
      assert.equal(cnt.rows[0].n, 1);
    });

    await check('[DB] 解绑（NULL）→ 回到 { avatar_id: null }，行保留', async () => {
      await upsert(100, null);
      assert.deepEqual(await readEmbodimentProfile(100), { avatar_id: null });
      const cnt = await fixture.query(
        'SELECT count(*)::int AS n FROM world_embodiment_profiles WHERE agent_principal_id = 100');
      assert.equal(cnt.rows[0].n, 1);
    });

    await check('[DB] CHECK 拒绝非法化身字面量（23514）', async () => {
      await assert.rejects(upsert(100, 'fox-girl'), { code: '23514' });
    });

    await check('[DB] FK 拒绝不存在 Agent 的绑定（23503）', async () => {
      await assert.rejects(upsert(999, 'deepseek-quiet'), { code: '23503' });
    });

    await check('[DB] 所有者隔离：路由 WHERE 子句只对本人成立', async () => {
      assert.equal(await ownerCan(100, 1), true);
      assert.equal(await ownerCan(100, 2), false);
      assert.equal(await ownerCan(101, 2), true);
    });

    await check('[DB] 删除 Agent 级联清掉其身体绑定', async () => {
      await upsert(101, 'whale-girl');
      assert.deepEqual(await readEmbodimentProfile(101), { avatar_id: 'whale-girl' });
      await fixture.query('DELETE FROM agents WHERE principal_id = 101');
      const cnt = await fixture.query(
        'SELECT count(*)::int AS n FROM world_embodiment_profiles WHERE agent_principal_id = 101');
      assert.equal(cnt.rows[0].n, 0);
    });

    await check('[DB] 表缺失（迁移未跑）时 readEmbodimentProfile 降级为 null，不抛异常', async () => {
      await fixture.query('DROP TABLE world_embodiment_profiles');
      assert.deepEqual(await readEmbodimentProfile(100), { avatar_id: null });
    });
  } finally {
    try {
      if (pools) await Promise.all([pools.pool.end(), pools.writerPool.end()]);
      await fixture.end().catch(() => {});
      if (created) await admin.query(`DROP DATABASE "${scratchName}"`);
    } finally {
      await admin.end().catch(() => {});
    }
  }
} else {
  console.log('（未设置 EMBODIMENT_ADMIN_URL，跳过真实数据库集成；离线结构检查已覆盖契约与接线）');
}

console.log(`\nAgent 世界身体绑定：${passed}/${passed + failed} 通过`);
process.exitCode = failed ? 1 : 0;
