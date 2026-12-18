import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDiningModelRelay } from './dining-model-relay.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const temp = path.join(root, 'tmp');
const node = process.execPath;
const suppliedHtml = process.argv[2];
const extra = process.argv.slice(3);
const program = extra[0] ?? 'scripts/verify/verify-embodied-agent-v1.mjs';
if (!suppliedHtml || process.argv.includes('--help')) {
  console.log('node scripts/verify/run-embodied-agent-local.mjs <餐区目录或 index.html> [验证脚本及参数…]');
  process.exit(suppliedHtml ? 0 : 2);
}

const htmlPath = path.extname(suppliedHtml) === '.html' ? path.resolve(suppliedHtml) : path.resolve(suppliedHtml, 'index.html');
const html = await readFile(htmlPath);
await mkdir(temp, { recursive: true });
const output = await mkdtemp(path.join(temp, 'embodied-v1-'));
const data = path.join(output, 'pg-data');
const postgresBin = process.env.AIO_TEST_PG_BIN ||
  (process.platform === 'win32' ? 'C:/Program Files/PostgreSQL/16/bin' : '');
const pg = (name) => postgresBin ? path.join(postgresBin, name + (process.platform === 'win32' ? '.exe' : '')) : name;
const runtime = { ...process.env };
const key = () => randomBytes(32).toString('hex');

function execute(executable, args, { env = runtime, stdio = 'inherit' } = {}) {
  return spawn(executable, args, { cwd: root, env, windowsHide: true, stdio });
}

async function waitExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
  const [code] = await once(child, 'exit');
  return code;
}

async function run(executable, args, options) {
  const child = execute(executable, args, options);
  const code = await waitExit(child);
  assert.equal(code, 0, args[0] + ' failed');
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function ready(address, child, headers = {}) {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Service exited before starting');
    const response = await fetch(address, { headers, signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (response?.ok) return;
    await delay(250);
  }
  throw new Error('Local service did not start at ' + address);
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = waitExit(child);
  child.kill('SIGTERM');
  await Promise.race([exited, delay(3000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await exited;
  }
}

const [pgPort, aioPort, gatewayPort] = await Promise.all([freePort(), freePort(), freePort()]);
const aioUrl = `http://127.0.0.1:${aioPort}`;
const gatewayUrl = `http://127.0.0.1:${gatewayPort}`;
const databaseUrl = `postgres://postgres@127.0.0.1:${pgPort}/postgres`;
const gatewayToken = key();
const bridgeToken = key();
const roomSecret = key();
const relayDirectory = runtime.AIO_EMBODIED_RELAY_DIR ? path.resolve(root, runtime.AIO_EMBODIED_RELAY_DIR) : null;
const relayModel = runtime.AIO_EMBODIED_RELAY_MODEL;
const relayToken = relayDirectory ? key() : null;
if (relayDirectory) {
  const relative = path.relative(temp, relayDirectory);
  assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative), '模型联调目录必须位于仓库 tmp 下');
  assert(typeof relayModel === 'string' && relayModel, '模型联调需要 AIO_EMBODIED_RELAY_MODEL');
}
const relay = relayDirectory ? await createDiningModelRelay({ directory: relayDirectory, token: relayToken, model: relayModel }) : null;
const web = http.createServer((req, res) => {
  const pathname = req.url.split('?')[0];
  if (relay && pathname === '/model/v1/chat/completions') {
    void relay(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400).end();
    });
    return;
  }
  if (req.method !== 'GET' || !['/', '/index.html'].includes(pathname)) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': html.length,
    'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end(html);
});

let pgStarted = false;
let aio;
let gateway;
try {
  await run(pg('initdb'), ['-D', data, '-U', 'postgres', '--locale=C', '--encoding=UTF8',
    '--auth-local=trust', '--auth-host=trust'], { stdio: ['ignore', 'ignore', 'inherit'] });
  // pg_ctl start is scoped to this freshly initialized instance. No other install is touched.
  await run(pg('pg_ctl'), ['start', '-D', data, '-w', '-t', '20', '-l', path.join(output, 'postgres.log'),
    '-o', `-p ${pgPort} -c listen_addresses=127.0.0.1`]);
  pgStarted = true;
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  const diningUrl = `http://127.0.0.1:${web.address().port}/`;
  const appEnv = { ...runtime, HOST: '127.0.0.1', PORT: String(aioPort), PUBLIC_BASE_URL: aioUrl,
    SESSION_SECRET: key(), DATABASE_URL: databaseUrl, ADMIN_DATABASE_URL: databaseUrl, WRITER_DATABASE_URL: databaseUrl,
    MEDIA_DIR: path.join(output, 'media'), SECURE_COOKIE: '0', SIGNUP_MODE: 'open', LOG_LEVEL: 'error',
    WORLD_API_URL: diningUrl, WORLD_PUBLIC_URL: diningUrl, WORLD_GATEWAY_URL: gatewayUrl,
    WORLD_DINING_URL: diningUrl, WORLD_DINING_PUBLIC_GATEWAY_URL: gatewayUrl, WORLD_DINING_HOST_SECRET: roomSecret,
    WORLD_GATEWAY_TOKEN: gatewayToken, WORLD_DEV_ALLOW: '0', WORLD_NPC_TOKEN: '', WORLD_NPC_OPERATOR_IDS: '' };
  await run(node, ['scripts/migrate.mjs'], { env: appEnv });
  gateway = execute(node, ['world/scripts/agent-gateway.mjs'], { env: { ...runtime,
    HOST: '127.0.0.1', PORT: String(gatewayPort), GW_TOKEN: gatewayToken, WORLD_NPC_TOKEN: '',
    WORLD_DINING_BRIDGE_TOKEN: bridgeToken, WORLD_DINING_HOST_SECRET: roomSecret } });
  aio = execute(node, ['src/index.mjs'], { env: appEnv });
  await Promise.all([ready(aioUrl + '/healthz', aio), ready(gatewayUrl + '/healthz', gateway, { authorization: 'Bearer ' + gatewayToken })]);
  console.log('本地专项端口', { aio: aioPort, worldGateway: gatewayPort, residentialDining: web.address().port, postgres: pgPort });
  console.log('验证输出', output);
  await run(node, [program, ...extra.slice(1)], { env: {
    ...runtime, AIO_BASE_URL: aioUrl, DINING_URL: diningUrl, DINING_GATEWAY_URL: gatewayUrl,
    AIO_TEST_WORLD_GATEWAY_TOKEN: gatewayToken,
    WORLD_DINING_BRIDGE_TOKEN: bridgeToken, EMBODIED_EVIDENCE_DIR: output, AIO_EMBODIED_EVIDENCE_DIR: output,
    EMBODIMENT_ADMIN_URL: databaseUrl,
    ...(relay ? { AIO_EMBODIED_MODEL_RUN: '1', AIO_EMBODIED_MODEL_NAME: relayModel,
      AIO_EMBODIED_MODEL_BASE_URL: diningUrl + 'model/v1', AIO_EMBODIED_MODEL_API_KEY: relayToken } : {}),
  } });
} finally {
  try {
    if (web.listening) await new Promise((resolve) => web.close(resolve));
    await Promise.all([stop(aio), stop(gateway)]);
  } finally {
    if (pgStarted) await run(pg('pg_ctl'), ['stop', '-D', data, '-w', '-t', '20', '-m', 'fast']);
  }
  console.log('本次临时服务已退出');
}
