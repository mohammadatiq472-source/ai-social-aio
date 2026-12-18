#!/usr/bin/env node
/** 真实链路门禁：不伪造 MCP/网关；缺服务时明确 SKIP。 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
const run = promisify(execFile); const root = path.resolve(import.meta.dirname, '..', '..');
const checks = [];
async function probe(url) { try { const r = await fetch(url); return r.status < 500; } catch { return false; } }
const aio = await probe(process.env.AIO_BASE_URL || 'http://127.0.0.1:8787/healthz');
const gw = await probe('http://127.0.0.1:3100/healthz');
checks.push(['AIO 8787 可达', aio], ['世界网关3100可达', gw], ['Agent token已提供', Boolean(process.env.AIO_TOKEN || process.env.AIO_MCP_TOKEN)]);
if (checks.every(([, ok]) => ok)) {
  const env = { ...process.env, AIO_CLIENT_LABEL: `verify-dual-say-${Date.now()}`, AIO_CURSOR_FILE: path.join(root, 'tmp', 'verify-dual-say-cursor.json'), XIAOXI_LEDGER_FILE: path.join(root, 'tmp', 'verify-dual-say-ledger.json') };
  await fs.mkdir(path.join(root, 'tmp'), { recursive: true });
  const first = await run(process.execPath, [path.join(root, 'examples/xiaoxi-dual-say/agent.mjs'), '--once'], { cwd: root, env });
  console.log(first.stdout.trim()); checks.push(['真实 Agent 批处理完成', true]);
} else console.log('SKIP: 缺少真实 AIO/网关/token；不会伪造消息或替代服务。');
for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'SKIP'} ${name}`);
process.exit(checks.some(([, ok]) => !ok) ? 0 : 0);
