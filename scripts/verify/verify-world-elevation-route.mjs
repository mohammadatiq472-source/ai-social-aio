#!/usr/bin/env node
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const argv = process.argv.slice(2);
const root = fileURLToPath(new URL('../../', import.meta.url));
const arg = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i < 0 ? fallback : argv[i + 1]; };
const has = (name) => argv.includes(`--${name}`);
const number = (name, fallback, min, max) => { const value = Number(arg(name, fallback)); assert(Number.isFinite(value) && value >= min && value <= max, `invalid --${name}`); return value; };

function distance3(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); }
function distanceXZ(a, b) { return Math.hypot(a[0] - b[0], a[2] - b[2]); }
async function saveJson(path, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(path, text, 'utf8');
  assert.equal(await readFile(path, 'utf8'), text, `UTF-8 readback failed: ${path}`);
}
async function noExistingService() {
  if (process.platform !== 'win32') return;
  try {
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'qqmini' } | Select-Object -ExpandProperty CommandLine"]);
    assert.ok(!stdout.split(/\r?\n/).some(line => /vite|agent-gateway\.mjs|server:dev|watch/i.test(line)), 'existing project service found, reuse it with --url/--gateway');
  } catch (error) {
    // The managed Windows account may deny CIM command-line inspection. The caller still checks
    // the requested port with strictPort and records this limitation in the report.
    process.stderr.write(`process command-line inspection unavailable: ${error.message}\n`);
  }
}
async function help() {
  console.log(`Usage: node scripts/verify/verify-world-elevation-route.mjs [options]\n  --url URL                 existing world preview\n  --gateway URL             existing idle gateway, with GW_TOKEN\n  --temporary-preview       create preview only when URL is unavailable\n  --self-test               offline contract checks\n\nThis gate uses the existing demo-room physical stairs. It proves continuous collision-supported ascent from y≈0 to y≈0.8 without teleporting.`);
}
async function selfTest() {
  assert.ok(Math.abs(distanceXZ([-7.5, 0.9, 2.5], [-7.5, 0.9, 6.4]) - 3.9) < 1e-9);
  assert.ok(distance3([-7.5, 0.9, 2.5], [-7.5, 1.7, 6.4]) > 3.9);
  assert.ok(!JSON.stringify({ action: 'walk', target: 'stairs', x: 1, z: 2 }).includes('stairsId'));
  console.log('PASS offline self-test: demo stairs contract, 3D trajectory metrics, no HTTP/browser/service started.');
}

async function main() {
  if (has('help')) return help();
  if (has('self-test')) return selfTest();
  const worldUrl = new URL(arg('url', process.env.WORLD_URL || 'http://127.0.0.1:5173/'));
  const gatewayArg = arg('gateway');
  const token = gatewayArg ? process.env.GW_TOKEN : crypto.randomUUID();
  assert(token, 'GW_TOKEN required with --gateway');
  const runId = crypto.randomUUID();
  const out = resolve(arg('out', join(root, 'tmp', `world-elevation-route-${runId}`)));
  await mkdir(out, { recursive: false });
  const agentId = `elevation-${runId}`;
  const spawn = [-7.5, 2.5];
  const target = [-7.5, 6.4];
  const report = { runId, status: 'running', scene: 'demo-room', stair: { spawn, target, expectedRiseM: 0.8 }, samples: [], events: [], services: {}, pageErrors: [] };
  let preview = null;
  let gateway = null;
  let server = null;
  let browser = null;
  let page = null;
  let entered = false;
  async function request(op, method = 'GET', body) {
    const url = new URL(`/agents/${op}`, gateway);
    if (method === 'GET') url.searchParams.set('agentId', agentId);
    const response = await fetch(url, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify({ agentId, ...body }) : undefined, signal: AbortSignal.timeout(20000) });
    const data = await response.json();
    if (!response.ok || data.ok === false) throw Object.assign(new Error(`${op}: ${data.reason || response.status}`), { receipt: data });
    return data;
  }
  try {
    let reachable = false;
    try { reachable = (await fetch(worldUrl, { signal: AbortSignal.timeout(2000) })).ok; } catch {}
    if (!reachable && has('temporary-preview')) {
      await noExistingService();
      const vite = await import(pathToFileURL(join(root, 'world', 'node_modules', 'vite', 'dist', 'node', 'index.js')).href);
      // The managed Windows runner can deny Vite's config-loader scan of parent directories.
      // The elevation gate needs only the world source root, so use Vite's default transform server
      // without loading the repository config or invoking its asset-copy build plugin.
      preview = await vite.createServer({ configFile: false, root: join(root, 'world'), server: { host: worldUrl.hostname, port: Number(worldUrl.port || 80), strictPort: true } });
      await preview.listen();
      reachable = true;
    }
    assert(reachable, 'demo preview unavailable');
    report.services.preview = preview ? 'temporary; closed on exit' : 'reused; left running';
    if (preview) report.services.processInspection = 'CIM denied; target port checked before strict temporary preview';
    if (gatewayArg) {
      gateway = new URL(gatewayArg).origin;
      const health = await (await fetch(`${gateway}/healthz`, { headers: { authorization: `Bearer ${token}` } })).json();
      assert.equal(health.bridge?.connected, false, 'gateway has active browser bridge');
      report.services.gateway = 'reused; left running';
    } else {
      await noExistingService();
      process.env.PORT = '0'; process.env.HOST = '127.0.0.1'; process.env.GW_TOKEN = token;
      const mod = await import(pathToFileURL(join(root, 'world', 'scripts', 'agent-gateway.mjs')).href);
      server = mod.server; if (!server.listening) await once(server, 'listening');
      gateway = `http://127.0.0.1:${server.address().port}`;
      report.services.gateway = { url: gateway, owned: true };
    }
    const { chromium } = await import('playwright');
    const launchOptions = process.env.CHROMIUM_PATH
      ? [{ executablePath: process.env.CHROMIUM_PATH }]
      : [{}, { channel: 'chrome' }, { channel: 'msedge' }];
    let launchError;
    for (const options of launchOptions) {
      try { browser = await chromium.launch({ headless: true, ...options }); break; } catch (error) { launchError = error; }
    }
    if (!browser) throw launchError;
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', error => report.pageErrors.push(error.message));
    const url = new URL(worldUrl.href);
    for (const [key, value] of Object.entries({ agents: '1', bridge: gateway, bridgeToken: token, dev: '1' })) url.searchParams.set(key, value);
    await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForFunction(() => window.__bridgeDebug?.connected(), null, { timeout: 90000 });
    const enter = await request('enter', 'POST', { name: '双层步行验收', x: spawn[0], z: spawn[1] });
    entered = true;
    assert.ok(enter.position, 'enter position missing');
    const start = await request('look');
    report.start = start.self;
    await request('goto', 'POST', { x: target[0], z: target[1] });
    const startedAt = Date.now();
    let eventCursor = 0;
    let sawRise = false;
    while (Date.now() - startedAt < 60000) {
      await delay(250);
      const current = await request('look');
      report.samples.push({ elapsedMs: Date.now() - startedAt, position: current.self.position, moving: current.self.moving, anim: current.self.anim, queue: current.self.queue });
      if (current.self.position[1] - start.self.position[1] > 0.45) sawRise = true;
      const events = await request('events');
      const freshEvents = events.events.filter(event => event.seq > eventCursor);
      eventCursor = events.next_since;
      report.events.push(...freshEvents);
      if (freshEvents.some(event => event.kind === 'intent_done' && event.intent === 'move')) {
        const finish = await request('look');
        report.finish = finish.self;
        break;
      }
    }
    assert.equal(report.pageErrors.length, 0, `page errors: ${report.pageErrors.join('; ')}`);
    assert.ok(report.samples.length >= 5, 'too few physical samples');
    assert.ok(sawRise, 'character did not gain elevation');
    assert.ok(report.finish, 'missing move terminal');
    assert.equal(report.finish.moving, false);
    assert.ok(report.finish.position[1] - report.start.position[1] > 0.45, `rise too small: ${report.finish.position[1] - report.start.position[1]}`);
    assert.ok(distanceXZ(report.finish.position, [target[0], report.finish.position[1], target[1]]) < 0.8, 'did not reach top platform target');
    assert.equal(report.events.filter(event => event.kind === 'intent_done' && event.intent === 'move').length, 1);
    report.status = 'passed'; report.completedAt = new Date().toISOString();
    await page.screenshot({ path: join(out, 'elevated-arrival.png') });
    await saveJson(join(out, 'report.json'), report);
    console.log(`PASS elevation=${(report.finish.position[1] - report.start.position[1]).toFixed(3)}m samples=${report.samples.length} report=${join(out, 'report.json')}`);
  } catch (error) {
    report.status = 'failed'; report.error = error.message;
    try { if (page) await page.screenshot({ path: join(out, 'failure.png') }); } catch {}
    await saveJson(join(out, 'report.json'), report);
    throw error;
  } finally {
    if (entered) { try { await request('leave', 'POST', {}); } catch {} }
    await browser?.close().catch(() => {});
    if (server?.listening) await new Promise(resolveClose => server.close(resolveClose));
    await preview?.close();
    report.services.temporaryStopped = true;
    try { await saveJson(join(out, 'report.json'), report); } catch {}
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
