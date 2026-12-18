/**
 * Finite live Futian HTTP verification. No model is called by this program.
 * Run --help for the external decision-file contract. --self-test starts nothing.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const argv = process.argv.slice(2);
function arg(key, fallback) {
  const i = argv.indexOf('--' + key);
  return i < 0 ? fallback : argv[i + 1];
}
function number(key, fallback, min, max) {
  const n = Number(arg(key, fallback));
  assert.ok(Number.isFinite(n) && n >= min && n <= max, `invalid --${key}`);
  return n;
}
const fixture = argv.includes('--fixture');
const root = fileURLToPath(new URL('../../', import.meta.url));
const flatDistance = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]);

function validateDecision(value, observation) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), 'decision must be an object');
  assert.ok(Object.keys(value).every(k => ['requestId', 'landmarkId', 'reason'].includes(k)), 'decision: unknown field (coordinates forbidden)');
  // A unique per-run directory + numbered filename bind the two-field format to its request.
  if (value.requestId !== undefined) assert.equal(value.requestId, observation.requestId, 'stale requestId');
  assert.ok(observation.candidates.some(c => c.landmarkId === value.landmarkId), 'landmarkId not in this observation');
  assert.ok(typeof value.reason === 'string' && value.reason.trim().length > 0 && value.reason.length <= 2000, 'reason required (1..2000 characters)');
  return value;
}

function candidatesFrom(state, look, min, max, city = {}) {
  const items = new Map();
  const places = (look.places || []).flatMap(row => {
    if (typeof row !== 'string') return [row];
    // Resolve a name-only live place against the very asset fetched by this browser.
    const nav = (city.navLandmarks || []).filter(l => l.name === row);
    if (nav.length) return nav;
    return (city.buildings || []).filter(b => b.name === row).map(b => {
      const ring = b.rings?.[0] || [];
      return { id: b.id, name: b.name, x: ring.reduce((n, p) => n + p[0], 0) / ring.length,
        z: ring.reduce((n, p) => n + p[1], 0) / ring.length };
    });
  });
  for (const [source, rows] of [['world_state.nearbyBuildings', state.nearbyBuildings || []], ['world_look.places', places]]) {
    for (const row of rows) {
      const landmarkId = row.id;
      if (typeof landmarkId !== 'string' || !landmarkId) continue;
      const position = row.position;
      const dist = Number.isFinite(row.dist) ? row.dist
        : Array.isArray(position) && position.length === 3 ? flatDistance(state.position, position)
        : Number.isFinite(row.x) && Number.isFinite(row.z) ? flatDistance(state.position, [row.x, 0, row.z]) : NaN;
      if (!Number.isFinite(dist) || dist < min || dist > max) continue;
      const previous = items.get(landmarkId);
      items.set(landmarkId, { landmarkId, name: row.name || landmarkId, distanceM: Math.round(dist * 10) / 10,
        distanceBasis: source.endsWith('nearbyBuildings') ? 'building perimeter' : 'landmark point',
        sources: [...(previous?.sources || []), source] });
    }
  }
  return [...items.values()].sort((a, b) => a.distanceM - b.distanceM);
}

function metrics(samples, target) {
  const first = samples[0].position, last = samples.at(-1).position;
  const dx = target[0] - first[0], dz = target[2] - first[2];
  const baseline = Math.hypot(dx, dz);
  let distanceM = 0, distance3dM = 0, ascentM = 0, descentM = 0, maxSampleStepM = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1].position, b = samples[i].position;
    const step = flatDistance(a, b), dy = b[1] - a[1];
    distanceM += step; distance3dM += Math.hypot(step, dy);
    ascentM += Math.max(0, dy); descentM += Math.max(0, -dy);
    maxSampleStepM = Math.max(maxSampleStepM, step);
  }
  const ys = samples.map(s => s.position[1]);
  return { samples: samples.length, distanceM, distance3dM, straightDistanceM: baseline,
    maxDeviationFromStraightM: Math.max(...samples.map(s => baseline ? Math.abs(dx * (s.position[2] - first[2]) - dz * (s.position[0] - first[0])) / baseline : 0)),
    excessDistanceM: distanceM - baseline, heightRangeM: Math.max(...ys) - Math.min(...ys),
    heightDeltaM: last[1] - first[1], ascentM, descentM, maxSampleStepM, finalDistanceM: flatDistance(last, target) };
}

async function selfTest() {
  const observation = { requestId: 'r1', candidates: [{ landmarkId: 'live-id' }] };
  assert.equal(validateDecision({ landmarkId: 'live-id', reason: 'test' }, observation).landmarkId, 'live-id');
  assert.throws(() => validateDecision({ requestId: 'old', landmarkId: 'live-id', reason: 'test' }, observation));
  assert.throws(() => validateDecision({ landmarkId: 'other', reason: 'test' }, observation));
  assert.throws(() => validateDecision({ landmarkId: 'live-id', reason: 'test', x: 1 }, observation));
  assert.throws(() => validateDecision({ landmarkId: 'live-id', reason: '' }, observation));
  const candidates = candidatesFrom({ position: [1, 0, 1], nearbyBuildings: [{ id: 'b', name: '楼', dist: 25 }] },
    { places: [{ id: 'p', name: '店', position: [31, 0, 1] }, { id: 'too-far', dist: 500 }] }, 20, 95);
  assert.equal(candidates.length, 2);
  assert.ok(!/position|"x"|"z"/.test(JSON.stringify(candidates)));
  const names = candidatesFrom({ position: [0, 0, 0], nearbyBuildings: [] }, { places: ['商场', '无对应数据'] }, 20, 95,
    { navLandmarks: [{ id: 'actual-mall', name: '商场', x: 30, z: 40 }] });
  assert.deepEqual(names, [{ landmarkId: 'actual-mall', name: '商场', distanceM: 50,
    distanceBasis: 'landmark point', sources: ['world_look.places'] }]);
  const m = metrics([{ position: [0, 0, 0] }, { position: [0, 1, 3] }, { position: [4, 0, 3] }], [4, 0, 3]);
  assert.equal(m.distanceM, 7); assert.equal(m.straightDistanceM, 5);
  assert.equal(m.maxDeviationFromStraightM, 2.4); assert.equal(m.heightRangeM, 1);
  assert.equal(m.finalDistanceM, 0);
  console.log('PASS offline self-test: decision binding/rejection, coordinate redaction, candidate union/filter, trajectory geometry. No HTTP, services or browser started.');
}

async function main() {
  if (argv.includes('--help')) {
    console.log(`Usage: node scripts/verify/verify-world-complex-route.mjs [options]
  --url URL                 existing world preview (WORLD_URL or http://127.0.0.1:5173/)
  --temporary-preview       create preview ONLY if no project preview exists; always close it
  --gateway URL             existing idle gateway (GW_TOKEN required); otherwise isolated real gateway
  --out DIR                 NEW output directory (default tmp/world-complex-route-<uuid>)
  --fixture                 program baseline, never labelled model-driven
  --landmark ID             fixed regression target; requires --fixture
  --min-distance 0 --max-distance 150   filter observed candidates in metres (e.g. 20/95)
  --decisions 3             external decisions, 1..3; no automatic fallback
  --decision-timeout-ms 120000 --walk-timeout-ms 180000
  --sample-ms 650 --arrival-m 2 --min-waypoints 3
  --dynamic-obstacle        insert a physical barrier in-flight and verify detour plus blocked goal
  --spawn-x X --spawn-z Z     optional explicit initial placement (both required)
  --self-test               offline contract + metric checks; starts nothing

Output: observation-01.json + snapshot-01.svg/png + scene-01.png are saved BEFORE waiting.
Write decision-01.json atomically beside observation-01.json:
  {"requestId":"<copy from observation>","landmarkId":"<observed ID>","reason":"..."}
requestId is recommended; the two-field {landmarkId,reason} format is also accepted
only in this fresh per-run directory and numbered round. Old files are rejected.
When goto is rejected, next observation includes previous failure; write decision-02.json.
No model is called here. External-file mode records decisionSource=external_file,
modelUse=unverified; fixture records modelUse=not_run. report.json and trajectory-*.json
are verifier evidence with coordinates; do NOT pass them to the deciding model.
Default task: walk to 平安金融中心; if rejected, choose a nearby commercial place.
PASS requires actual sampled motion, multi-segment A*, exactly one route move terminal,
an idle/empty queue, final distance, and no pageerror. Acks alone never pass.`);
    return;
  }
  if (argv.includes('--self-test')) return selfTest();
  const dynamicObstacle = argv.includes('--dynamic-obstacle');
  assert.ok(!dynamicObstacle || fixture, '--dynamic-obstacle requires --fixture');
  assert.ok(!arg('landmark') || fixture, '--landmark is fixture-only; external decisions must remain free');
  const rounds = number('decisions', 3, 1, 3);
  assert.equal(rounds, Math.floor(rounds));
  const min = number('min-distance', 0, 0, 10000), max = number('max-distance', 150, min, 10000);
  const sampleMs = number('sample-ms', 650, 600, 5000); // look <=20/10s, events <=30/10s
  const decisionTimeout = number('decision-timeout-ms', 120000, 100, 600000);
  const walkTimeout = number('walk-timeout-ms', 180000, 1000, 600000);
  const arrival = number('arrival-m', 2, 0.1, 10), minWaypoints = number('min-waypoints', 3, 1, 100);
  const runId = randomUUID(), out = resolve(arg('out', join(root, 'tmp', 'world-complex-route-' + runId)));
  await mkdir(out, { recursive: false });
  async function save(name, value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
    await writeFile(join(out, name), text, 'utf8');
    assert.equal(await readFile(join(out, name), 'utf8'), text, 'UTF-8 readback failed: ' + name);
  }
  const worldUrl = new URL(arg('url', process.env.WORLD_URL || 'http://127.0.0.1:5173/'));
  let browser, page, server, preview, gateway, entered = false;
  const token = arg('gateway') ? process.env.GW_TOKEN : randomUUID();
  assert.ok(token, 'GW_TOKEN required for --gateway');
  const agentId = 'complex-' + runId;
  const report = { runId, status: 'running', decisionSource: fixture ? 'fixture' : 'external_file',
    modelUse: fixture ? 'not_run' : 'unverified', out, attempts: [], pageErrors: [], services: {} };
  let request;
  try {
    let reachable = false;
    try { reachable = (await fetch(worldUrl, { signal: AbortSignal.timeout(2000) })).ok; } catch { /* absent */ }
    if (!reachable && argv.includes('--temporary-preview')) {
      // Port strictness alone cannot detect a duplicate Vite on another port.
      const { stdout } = await promisify(execFile)(process.platform === 'win32' ? 'powershell.exe' : 'ps',
        process.platform === 'win32' ? ['-NoProfile', '-Command', "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(node|npm|cmd).*' -and $_.CommandLine -match '(vite|server:dev|watch)' } | Select-Object -ExpandProperty CommandLine"] : ['-eo', 'args']);
      assert.ok(!stdout.split(/\r?\n/).some(line => /qqmini/i.test(line) && /vite|server:dev|watch/i.test(line)), 'Existing project preview/watcher detected; supply --url to reuse it');
      const { createServer } = await import('../../world/node_modules/vite/dist/node/index.js');
      preview = await createServer({ root: join(root, 'world'), server: { host: worldUrl.hostname, port: Number(worldUrl.port || 80), strictPort: true } });
      await preview.listen();
    } else assert.ok(reachable, 'World preview unavailable; main operator must provide --url or --temporary-preview');
    report.services.preview = preview ? 'temporary; closed on exit' : 'reused; left running';
    if (arg('gateway')) {
      gateway = new URL(arg('gateway')).origin;
      const response = await fetch(gateway + '/healthz', { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(3000) });
      assert.equal(response.ok, true, 'Gateway health authentication failed');
      const health = await response.json();
      assert.equal(health.bridge?.connected, false, 'Refuse to replace an active browser bridge; use an isolated gateway');
    } else {
      Object.assign(process.env, { PORT: '0', HOST: '127.0.0.1', GW_TOKEN: token });
      ({ server } = await import('../../world/scripts/agent-gateway.mjs'));
      if (!server.listening) await once(server, 'listening');
      gateway = `http://127.0.0.1:${server.address().port}`;
    }
    report.services.gateway = { url: gateway, owned: Boolean(server) };
    request = async (op, body, query = {}) => {
      const url = new URL('/agents/' + op, gateway);
      if (!body) for (const [key, value] of Object.entries({ agentId, ...query })) url.searchParams.set(key, value);
      const response = await fetch(url, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + token,
        ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify({ agentId, ...body }) } : {}), signal: AbortSignal.timeout(20000) });
      const data = await response.json();
      if (!response.ok || data.ok === false) throw Object.assign(new Error(`${op}: ${data.reason || response.status}`), { receipt: data });
      return data;
    };
    const { chromium } = await import('playwright');
    let launchError;
    for (const options of process.env.CHROMIUM_PATH ? [{ executablePath: process.env.CHROMIUM_PATH }] : [{}, { channel: 'chrome' }, { channel: 'msedge' }]) {
      try { browser = await chromium.launch({ headless: true, ...options }); break; } catch (error) { launchError = error; }
    }
    if (!browser) throw launchError;
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', error => report.pageErrors.push(error.message));
    let cityAssetPromise;
    page.on('response', response => {
      if (/\/assets\/city\/futian\.json(?:\?|$)/.test(response.url()) && response.ok()) {
        cityAssetPromise = response.json();
        cityAssetPromise.catch(() => {});
      }
    });
    for (const [key, value] of Object.entries({ scene: 'futian', tiles: '0', agents: '1', bridge: gateway, bridgeToken: token })) worldUrl.searchParams.set(key, value);
    if (dynamicObstacle) worldUrl.searchParams.set('routeObstacles', '1');
    await page.goto(worldUrl.href, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForFunction(() => window.__bridgeDebug?.connected(), null, { timeout: 90000 });
    const spawn = {};
    if (arg('spawn-x') !== undefined || arg('spawn-z') !== undefined) {
      spawn.x = number('spawn-x', NaN, -10000, 10000);
      spawn.z = number('spawn-z', NaN, -10000, 10000);
    }
    await request('enter', { name: '有限路线验收', ...spawn }); entered = true;
    const city = cityAssetPromise ? await cityAssetPromise : {};

    async function placeBarrier(barrier) {
      await page.evaluate((input) => {
        if (!window.__bridgeDebug?.placeWalkObstacle) throw new Error('Dev walk obstacle fixture unavailable');
        window.__bridgeDebug.placeWalkObstacle(input);
      }, barrier);
      await delay(150);
      const ray = await page.evaluate(({x, y, z, height}) => window.__worldDebug?.raycast(
        [x, y + height + 1, z], [x, y + height / 2, z]), barrier);
      assert.ok(typeof ray === 'number' && Math.abs(ray - 1) < 0.15, 'Rapier did not hit the barrier top');
      return ray;
    }

    async function removeBarrier(id) {
      assert.equal(await page.evaluate((key) => window.__bridgeDebug.removeWalkObstacle(key), id), true);
    }

    async function verifySealedGoal(target, currentPosition, since) {
      const before = await request('goto', { x: target[0], z: target[2] });
      await delay(sampleMs * 2);
      const inFlight = await request('look');
      assert.equal(inFlight.self.move_id, before.move_id);
      assert.ok(flatDistance(inFlight.self.position, currentPosition) > 1, 'reciprocal route did not start');
      const barrier = { id: 'sealed-goal', x: target[0], y: target[1] - 0.9, z: target[2], width: 4, height: 2, depth: 4 };
      const rayHitM = await placeBarrier(barrier);
      await delay(1250);
      const after = await request('look');
      const events = (await request('events', null, { since })).events.filter(e => e.move_id === before.move_id);
      assert.equal(events.length, 1);
      assert.deepEqual([events[0].kind, events[0].ok, events[0].reason], ['intent_done', false, 'blocked']);
      assert.equal(after.self.moving, false);
      assert.equal(after.self.busy, false);
      assert.equal(after.self.queue?.pending, 0);
      assert.ok(flatDistance(after.self.position, target) > 8, 'blocked route falsely arrived');
      await removeBarrier(barrier.id);
      const reopened = await request('goto', { x: target[0], z: target[2] });
      assert.ok(reopened.move_id !== before.move_id);
      await request('stop', { move_id: reopened.move_id });
      return { barrier, rayHitM, events, stoppedPosition: after.self.position, reopened: true };
    }

    let previousFailure = null;
    for (let round = 1; round <= rounds; round++) {
      const suffix = String(round).padStart(2, '0');
      const state = await request('state'), look = await request('look');
      assert.equal(state.zone, 'futian', 'Must be live Futian');
      const candidates = candidatesFrom(state, look, min, max, city);
      assert.ok(candidates.length, 'No observed candidate in distance filter; widen filter (no invented targets)');
      const snapshot = await request('snapshot');
      assert.ok(typeof snapshot.svg === 'string', 'snapshot.svg missing');
      await save(`snapshot-${suffix}.svg`, snapshot.svg);
      const { default: sharp } = await import('sharp');
      await sharp(Buffer.from(snapshot.svg)).png().toFile(join(out, `snapshot-${suffix}.png`));
      await page.screenshot({ path: join(out, `scene-${suffix}.png`) });
      const issuedAtMs = Date.now();
      const observation = { requestId: `${runId}:${round}`, round, issuedAt: new Date(issuedAtMs).toISOString(), task: '步行去平安金融中心，若世界拒绝则从观察选能靠近的商业场所。',
        zone: state.zone, time: state.time, weather: state.weather, candidates,
        observedPlaceNames: (look.places || []).map(p => typeof p === 'string' ? p : p.name).filter(Boolean),
        previousFailure, images: { map: join(out, `snapshot-${suffix}.png`), scene: join(out, `scene-${suffix}.png`) },
        decisionPath: join(out, `decision-${suffix}.json`), decisionSchema: { requestId: `${runId}:${round}`, landmarkId: 'choose an observed ID', reason: 'explain choice' },
        constraints: '只选候选 ID；禁止坐标、路线、waypoint。距离为现场点/轮廓距离，不保证可达。未调用模型；外部决策来源另行核验。' };
      await save(`observation-${suffix}.json`, observation);
      console.log('OBSERVATION ' + join(out, `observation-${suffix}.json`));
      let decision;
      if (fixture) {
        const fixed = arg('landmark');
        const chosen = fixed ? candidates.find(c => c.landmarkId === fixed) : candidates[(round - 1) % candidates.length];
        assert.ok(chosen, '--landmark must appear in live candidates and distance filter');
        decision = { requestId: observation.requestId, landmarkId: chosen.landmarkId, reason: 'Explicit program fixture; model not run' };
        await save(`decision-${suffix}.json`, decision);
      } else {
        const deadline = Date.now() + decisionTimeout;
        while (Date.now() < deadline) {
          try {
            const info = await stat(observation.decisionPath);
            assert.ok(info.mtimeMs >= issuedAtMs - 1000, 'stale decision file');
            decision = validateDecision(JSON.parse(await readFile(observation.decisionPath, 'utf8')), observation);
            break;
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
          await delay(250);
        }
        assert.ok(decision, `decision_timeout: ${observation.decisionPath}`);
      }
      validateDecision(decision, observation);
      const attempt = { round, decision, samples: [], events: [] }; report.attempts.push(attempt);
      let since = (await request('events')).next_since;
      const start = await request('look');
      attempt.samples.push({ elapsedMs: 0, position: start.self.position });
      try { attempt.ack = await request('goto', { landmarkId: decision.landmarkId }); }
      catch (error) {
        if (!error.receipt) throw error;
        // Raw receipts belong in private evidence; messages may contain geometric details.
        previousFailure = { landmarkId: decision.landmarkId, ok: false, reason: error.receipt.reason };
        attempt.failureReceipt = error.receipt;
        attempt.failure = previousFailure;
        await save('report.json', report);
        continue; // the next round asks again; never silently switches target
      }
      const ack = attempt.ack;
      const started = Date.now(); let arrived = false; let walkingShot = false;
      while (Date.now() - started < walkTimeout) {
        await delay(sampleMs);
        const current = await request('look'), events = await request('events', null, { since });
        since = events.next_since;
        attempt.samples.push({ elapsedMs: Date.now() - started, position: current.self.position,
          moving: current.self.moving, busy: current.self.busy, queue: current.self.queue });
        attempt.events.push(...events.events);
        if (!walkingShot && current.self.moving && current.self.anim === 'walk' &&
            flatDistance(start.self.position, current.self.position) >= 2) {
          await page.screenshot({ path: join(out, `walking-${suffix}.png`), timeout: 5000 });
          walkingShot = true;
        }
        if (dynamicObstacle && walkingShot && !attempt.obstacle) {
          const position = current.self.position;
          const travelled = flatDistance(start.self.position, position);
          const dx = (position[0] - start.self.position[0]) / travelled;
          const dz = (position[2] - start.self.position[2]) / travelled;
          const barrier = { id: 'route-barrier', x: position[0] + dx * 11, y: position[1] - 0.9, z: position[2] + dz * 11,
            width: 3.6, height: 2, depth: 3.6 };
          attempt.obstacle = { barrier, sampleIndex: attempt.samples.length - 1, rayHitM: await placeBarrier(barrier) };
          await page.screenshot({ path: join(out, `roadblock-${suffix}.png`) });
        }
        const moves = attempt.events.filter(e => e.kind === 'intent_done' && e.intent === 'move');
        assert.ok(!moves.some(e => !e.ok), 'intent_done failure: ' + JSON.stringify(moves.filter(e => !e.ok)));
        assert.ok(moves.length <= 1, 'Duplicate route move terminal events');
        if (moves.length === 1) {
          // A fresh look AFTER receiving the terminal avoids a race with the pre-event sample.
          const terminal = await request('look');
          attempt.samples.push({ elapsedMs: Date.now() - started, position: terminal.self.position,
            moving: terminal.self.moving, busy: terminal.self.busy, queue: terminal.self.queue });
          assert.equal(terminal.self.busy, false, 'First route success arrived before idle');
          assert.equal(terminal.self.queue?.pending, 0, 'First route success arrived before empty queue');
          assert.ok(flatDistance(terminal.self.position, ack.target) <= arrival, 'First route success arrived before final target');
          assert.equal(terminal.self.moving, false, 'Route success while still moving');
          // Observe a short tail so duplicate/leftover terminal events cannot pass unnoticed.
          await delay(sampleMs * 2);
          const tail = await request('events', null, { since });
          since = tail.next_since; attempt.events.push(...tail.events);
          assert.equal(attempt.events.filter(e => e.kind === 'intent_done' && e.intent === 'move').length, 1, 'Route must emit exactly one move terminal');
          arrived = true; break;
        }
      }
      attempt.metrics = metrics(attempt.samples, ack.target);
      await save(`trajectory-${suffix}.json`, attempt);
      await page.screenshot({ path: join(out, `arrival-${suffix}.png`) });
      assert.ok(arrived, `walk_timeout: ${attempt.metrics.finalDistanceM.toFixed(2)}m remaining; see trajectory`);
      assert.equal(ack.path, 'astar');
      assert.equal(ack.rejected || 0, 0, 'partial route accepted');
      assert.ok(ack.waypoints >= minWaypoints, `Not a multi-turn route: ${ack.waypoints} segments; require ${minWaypoints}`);
      assert.ok(attempt.metrics.samples >= 4 && attempt.metrics.distanceM > 3, 'Insufficient sampled walking');
      assert.ok(attempt.metrics.maxDeviationFromStraightM > 0.5, 'No measured deviation from straight line');
      assert.ok(attempt.metrics.maxSampleStepM < 15, 'Possible teleport or sampling gap >15m');
      if (dynamicObstacle) {
        assert.ok(attempt.obstacle, 'barrier fixture was never inserted');
        const replans = attempt.events.filter(e => e.kind === 'route_replanned');
        assert.ok(replans.length === 1 && replans[0].move_id === ack.move_id, 'the original move did not replan exactly once');
        assert.equal(attempt.events.find(e => e.kind === 'intent_done')?.move_id, ack.move_id);
        const { barrier, sampleIndex } = attempt.obstacle;
        const distanceToBarrier = ([x, , z]) => Math.hypot(
          Math.max(Math.abs(x - barrier.x) - barrier.width / 2, 0), Math.max(Math.abs(z - barrier.z) - barrier.depth / 2, 0));
        const traversed = attempt.samples.slice(sampleIndex);
        const clearance = Math.min(...traversed.flatMap((sample, index) => {
          const next = traversed[index + 1]?.position ?? sample.position;
          return Array.from({ length: 11 }, (_, step) => {
            const t = step / 10;
            return distanceToBarrier(sample.position.map((v, axis) => v + (next[axis] - v) * t));
          });
        }));
        assert.ok(clearance > 0.25, `sampled path crossed the barrier: ${clearance.toFixed(3)}m clearance`);
        attempt.obstacle.minimumClearanceM = clearance;
        await removeBarrier(barrier.id);
        report.sealedGoal = await verifySealedGoal(start.self.position, attempt.samples.at(-1).position, since);
        await save(`trajectory-${suffix}.json`, attempt);
      }
      assert.deepEqual(report.pageErrors, []);
      report.status = 'passed';
      console.log('PASS ' + JSON.stringify({ landmarkId: decision.landmarkId, waypoints: ack.waypoints, ...attempt.metrics }));
      return;
    }
    throw new Error('decision_attempts_exhausted: every selected target was rejected');
  } catch (error) {
    report.status = 'failed'; report.error = error.message;
    if (page) await page.screenshot({ path: join(out, 'failure.png') }).catch(() => {});
    throw error;
  } finally {
    for (const attempt of report.attempts) {
      if (attempt.ack?.target && attempt.samples.length) {
        attempt.metrics = metrics(attempt.samples, attempt.ack.target);
        await save(`trajectory-${String(attempt.round).padStart(2, '0')}.json`, attempt);
      }
    }
    try { if (entered) await request('leave', {}); } catch (error) { report.cleanupError = error.message; }
    await browser?.close().catch(() => {});
    if (server?.listening) {
      server.closeAllConnections?.();
      await new Promise(done => server.close(done));
    }
    await preview?.close();
    report.services.temporaryStopped = true;
    await save('report.json', report);
    console.log('REPORT ' + join(out, 'report.json'));
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
