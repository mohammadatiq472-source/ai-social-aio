#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as roam from '../../examples/world-agent/roam.mjs';
const { normalizeExplore, runRoam } = roam;

const argv = process.argv.slice(2);
const root = fileURLToPath(new URL('../../', import.meta.url));
const executable = 'scripts/verify/verify-world-roam.mjs';

function arg(key, fallback) {
  const index = argv.indexOf(`--${key}`);
  return index < 0 ? fallback : argv[index + 1];
}

function boolean(key) {
  return argv.includes(`--${key}`);
}

function number(key, fallback, min, max) {
  const value = Number(arg(key, fallback));
  assert.ok(Number.isFinite(value) && value >= min && value <= max, `invalid --${key}`);
  return value;
}

function flatDistance(a, b) {
  return Math.hypot(a[0] - b[0], a[2] - b[2]);
}

function hasCoordinateKeys(value) {
  if (Array.isArray(value)) return value.some(hasCoordinateKeys);
  if (!value || typeof value !== 'object') return false;
  return Object.keys(value).some((key) => ['x', 'y', 'z', 'position', 'coordinates', 'coordinate', 'target', 'waypoints']
    .includes(key.toLowerCase()))
    || Object.values(value).some(hasCoordinateKeys);
}

function trajectoryMetrics(samples) {
  const first = samples[0].position;
  const last = samples.at(-1).position;
  let distance = 0;
  let maxStep = 0;
  for (let index = 1; index < samples.length; index += 1) {
    const step = flatDistance(samples[index - 1].position, samples[index].position);
    distance += step;
    maxStep = Math.max(maxStep, step);
  }
  return {
    samples: samples.length,
    sampledDistanceM: Number(distance.toFixed(3)),
    straightDistanceM: Number(flatDistance(first, last).toFixed(3)),
    maxSampleStepM: Number(maxStep.toFixed(3)),
  };
}

function validateDecision(value, observation) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), 'decision must be an object');
  assert.ok(!hasCoordinateKeys(value), 'decision contains coordinate data');
  const allowed = value.action === 'walk' ? ['requestId', 'action', 'id', 'reason'] : ['requestId', 'action', 'reason'];
  assert.ok(Object.keys(value).every((key) => allowed.includes(key)), 'decision has unknown fields');
  assert.equal(value.requestId, observation.requestId, 'decision requestId is stale');
  assert.ok(value.action === 'walk' || value.action === 'stop', 'decision action must be walk or stop');
  assert.ok(typeof value.reason === 'string' && value.reason.trim().length > 0
    && value.reason.length <= 2000, 'decision reason must be 1..2000 characters');
  if (value.action === 'walk') {
    assert.ok(typeof value.id === 'string' && value.id.length > 0, 'walk decision requires id');
    assert.ok(observation.options.some((option) => option.id === value.id), 'decision id is not visible');
  }
  return value;
}

function assertMoveTerminal(event, moveId) {
  assert.equal(event.kind, 'intent_done');
  assert.equal(event.intent, 'move');
  assert.equal(event.move_id, moveId, 'move terminal move_id mismatch');
  if (event.ok === true) assert.equal(event.reason, undefined, 'successful move has failure reason');
  if (event.ok === false) assert.ok(typeof event.reason === 'string' && event.reason.length > 0, 'failed move lacks reason');
  return event;
}

async function selfTest() {
  const observation = {
    requestId: 'request-1',
    options: [{ id: 'explore:live:1', direction: '南', distance_m: 12.5, turns: 1 }],
  };
  assert.equal(validateDecision({
    requestId: 'request-1', action: 'walk', id: 'explore:live:1', reason: '走南边',
  }, observation).id, 'explore:live:1');
  assert.equal(validateDecision({
    requestId: 'request-1', action: 'walk', id: 'explore:live:1', reason: '走南边',
  }, observation).action, 'walk');
  assert.throws(() => validateDecision({
    requestId: 'old', action: 'walk', id: 'explore:live:1', reason: '旧请求',
  }, observation));
  assert.throws(() => validateDecision({
    requestId: 'request-1', action: 'walk', id: 'other', reason: '不可见',
  }, observation));
  assert.throws(() => validateDecision({
    requestId: 'request-1', action: 'walk', id: 'explore:live:1', reason: '混合坐标', x: 1,
  }, observation));
  assert.throws(() => validateDecision({
    requestId: 'request-1', action: 'stop', reason: '',
  }, observation));
  assertMoveTerminal({ kind: 'intent_done', intent: 'move', ok: true, move_id: 'explore:live:1' }, 'explore:live:1');
  assert.equal(assertMoveTerminal({ kind: 'intent_done', intent: 'move', ok: true, move_id: 'explore:live:1' }, 'explore:live:1').ok, true);
  assert.throws(() => assertMoveTerminal({
    kind: 'intent_done', intent: 'move', ok: true, move_id: 'other',
  }, 'explore:live:1'));
  const metrics = trajectoryMetrics([
    { position: [0, 0, 0] }, { position: [3, 0, 0] }, { position: [3, 0, 4] },
  ]);
  assert.equal(metrics.sampledDistanceM, 7);
  assert.equal(metrics.straightDistanceM, 5);
  assert.equal(metrics.maxSampleStepM, 4);
  assert.ok(!hasCoordinateKeys({ options: [{ id: 'a', direction: '南', distance_m: 1, turns: 0 }] }));
  assert.ok(hasCoordinateKeys({ self: { position: [1, 0, 2] } }));
  console.log('PASS offline self-test: decision binding, coordinate redaction, move_id binding, trajectory geometry. No HTTP, browser or service started.');
}

async function saveJson(path, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(path, text, { encoding: 'utf8' });
  assert.equal(await readFile(path, { encoding: 'utf8' }), text, `UTF-8 readback failed: ${path}`);
}

async function assertNoProjectService(kind) {
  if (process.platform !== 'win32') return;
  const command = 'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match \'qqmini\' } | Select-Object -ExpandProperty CommandLine';
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', command]);
  const patterns = kind === 'preview' ? /(?:\bvite\b|server:dev|\bwatch\b)/i : /agent-gateway\.mjs/i;
  assert.ok(!stdout.split(/\r?\n/).some((line) => patterns.test(line)), `existing qqmini ${kind} process detected; reuse it explicitly`);
}

async function help() {
  console.log(`Usage: node ${executable} [options]

Live external-file Futian roam verification. --help and --self-test start no service.

  --url URL                 existing world preview (default WORLD_URL or http://127.0.0.1:5173/)
  --temporary-preview       create a temporary preview only when --url is unavailable; always close it
  --gateway URL             reuse an idle HTTP gateway; GW_TOKEN is required
  --mcp                     use the local scratch AIO MCP account and runner gateway
  --out DIR                 new output directory (default tmp/world-roam-run-<uuid>)
  --fixture                 deterministic live baseline; does not wait for external files and is never model-driven
  --quiet-avatar            require the local DeepSeek quiet VRM for the walking actor
  --observation-view VIEW   scene (spectator), map, or agent_eye (world gateway)
  --inject-stale            make one real first-file submission use a superseded explore candidate
  --interrupt-route         walk onto a multi-leg landmark route, stop it, then roam in place of it
  --min-segments 3          successful matched-move segments required before the model may stop
  --max-steps 8             runRoam step ceiling
  --decision-timeout-ms 180000
  --receipt-timeout-ms 90000
  --poll-ms 650
  --min-segment-distance-m 3
  --spawn-x -314.77 --spawn-z 372.08   verified Futian birthpoint default
  --self-test               offline contract checks only

External decision file:
  {"requestId":"<copy from observation>","action":"walk","id":"<visible explore id>","reason":"..."}
  {"requestId":"<copy from observation>","action":"stop","reason":"..."}
observation-NN.json and scene-NN.png are the only files intended for the deciding model.
They contain no coordinates. trajectory/report/isolation files are private acceptance evidence.

PASS requires Futian, real Chromium movement, at least 3 successful segments, each accepted
explore goto returning move_id and producing exactly one matching intent_done move terminal,
an explicit stop followed by two seconds idle, rejected submissions producing no move terminal,
and candidate identity/stale/explore-plus-coordinate isolation.
Temporary preview/gateway services are stopped in finally.`);
}

async function main() {
  if (argv.includes('--help')) return help();
  if (argv.includes('--self-test')) return selfTest();

  const fixture = boolean('fixture');
  const injectStale = boolean('inject-stale');
  const interruptRoute = boolean('interrupt-route');
  const minSegments = number('min-segments', 3, 1, 20);
  const maxSteps = number('max-steps', Math.max(minSegments + 2, 5), minSegments, 20);
  const decisionTimeoutMs = number('decision-timeout-ms', 180000, 1000, 600000);
  const receiptTimeoutMs = number('receipt-timeout-ms', 90000, 5000, 300000);
  const pollMs = number('poll-ms', 650, 300, 2000);
  const minSegmentDistanceM = number('min-segment-distance-m', 3, 0.5, 50);
  const quietAvatar = boolean('quiet-avatar');
  const observationView = arg('observation-view', 'scene');
  assert.ok(['scene', 'map', 'agent_eye'].includes(observationView), 'invalid --observation-view');
  const explicitSpawnX = arg('spawn-x');
  const explicitSpawnZ = arg('spawn-z');
  assert.ok((explicitSpawnX === undefined) === (explicitSpawnZ === undefined), '--spawn-x and --spawn-z must be used together');
  const spawn = {
    x: explicitSpawnX === undefined ? -314.77 : number('spawn-x', NaN, -10000, 10000),
    z: explicitSpawnZ === undefined ? 372.08 : number('spawn-z', NaN, -10000, 10000),
  };
  const runId = randomUUID();
  const out = resolve(arg('out', join(root, 'tmp', `world-roam-run-${runId}`)));
  await mkdir(out, { recursive: false });

  async function save(name, value) {
    const path = join(out, name);
    await saveJson(path, value);
    return path;
  }

  const worldUrl = new URL(arg('url', process.env.WORLD_URL || 'http://127.0.0.1:5173/'));
  const useMcp = boolean('mcp');
  const gatewayArg = useMcp ? process.env.DINING_GATEWAY_URL : arg('gateway');
  assert.ok(!useMcp || gatewayArg, '--mcp requires the local scratch AIO runner');
  const token = useMcp ? process.env.AIO_TEST_WORLD_GATEWAY_TOKEN : gatewayArg ? process.env.GW_TOKEN : randomUUID();
  assert.ok(token, '--gateway requires GW_TOKEN');
  assert.ok(!fixture || !process.env.ROAM_MODEL_API_KEY, 'fixture must not inherit a model API key');

  let browser;
  let page;
  let preview;
  let temporaryGateway;
  let gateway;
  let observationNumber = 0;
  let pendingObservation = null;
  let pendingSegment = null;
  let pendingMoveId = null;
  let eventCursor = 0;
  let successfulSegments = 0;
  let visibleOptions = [];
  let primaryAgentId = `roam-verify-${runId}`;
  let mcpCall;
  const secondaryAgentId = `roam-isolation-${runId}`;
  const enteredAgentIds = new Set();
  const segments = [];
  const eyeFrames = [];
  const rejectedSubmissions = [];
  const isolationChecks = [];
  const report = {
    runId,
    status: 'running',
    startedAt: new Date().toISOString(),
    decisionSource: fixture ? 'fixture' : 'external_file',
    transport: useMcp ? 'aio-mcp' : 'world-http',
    modelUse: fixture ? 'not_run' : 'unverified',
    observationView,
    injectStale,
    spawn,
    minSegments,
    out,
    services: {},
    segments,
    rejectedSubmissions,
    isolationChecks,
    pageErrors: [],
    decisions: [],
    ...(observationView === 'agent_eye' ? { eyeFrames } : {}),
  };

  async function gatewayRequest(method, pathname, { agentId, query = {}, body, allowHttpError = false } = {}) {
    const url = new URL(pathname, gateway);
    if (agentId) url.searchParams.set('agentId', agentId);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    const response = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify({ agentId, ...body }) } : {}),
      signal: AbortSignal.timeout(20000),
    });
    const data = await response.json();
    if (!allowHttpError && (!response.ok || data.ok === false)) {
      throw new Error(`${method} ${pathname}: ${data.reason || response.status}`);
    }
    return data;
  }

  async function lookPrivate(agentId = primaryAgentId) {
    const look = await gatewayRequest('GET', '/agents/look', { agentId });
    assert.ok(look.self && Array.isArray(look.self.position), 'private look response lacks self.position');
    return look;
  }

  async function screenshot(name) {
    const path = join(out, name);
    await page.screenshot({ path, timeout: 10000 });
    const file = await stat(path);
    assert.ok(file.size > 100, `screenshot is empty: ${name}`);
    return path;
  }

  async function captureEye() {
    const probe = await page.evaluateHandle(() => {
      const renderer = window.__cityThreeRenderer;
      const player = window.__cityThreeCamera;
      if (!renderer || !player) throw new Error('a development world preview is required for the camera check');
      const original = renderer.render;
      const captures = [];
      function readCamera() {
        return [player.position.toArray(), player.quaternion.toArray(), player.projectionMatrix.toArray()];
      }
      renderer.render = function (scene, camera) {
        if (camera === player || !renderer.getRenderTarget()) return original.call(this, scene, camera);
        const before = readCamera();
        try {
          return original.call(this, scene, camera);
        } finally {
          captures.push({ before, after: readCamera() });
        }
      };
      return { finish() {
        renderer.render = original;
        return { captures, targetRestored: renderer.getRenderTarget() === null && window.__cityThreeCamera === player };
      } };
    });
    let result;
    let state;
    try {
      result = await gatewayRequest('GET', '/agents/snapshot', {
        agentId: primaryAgentId, query: { view: 'agent_eye' },
      });
    } finally {
      state = await probe.evaluate((value) => value.finish());
      await probe.dispose();
    }
    assert.equal(state.targetRestored, true, 'eye capture changed the player camera or render target');
    assert.equal(state.captures.length, 1, 'expected one offscreen observation render');
    for (const { before, after } of state.captures) assert.deepEqual(after, before, 'eye render changed the player camera');
    return result;
  }

  async function beginObservation(input) {
    observationNumber += 1;
    const suffix = String(observationNumber).padStart(2, '0');
    const scenePath = join(out, `scene-${suffix}.png`);
    let facing;
    if (observationView === 'scene') {
      const { self } = await lookPrivate();
      await page.evaluate(async (position) => {
        if (window.__cityTeleport?.(position[0] + 4, position[2] + 3)) {
          window.__worldDebug?.setYaw?.(0.8);
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }
      }, self.position);
      await screenshot(`scene-${suffix}.png`);
    } else {
      const result = observationView === 'agent_eye'
        ? await captureEye()
        : mcpCall
          ? await mcpCall('world_snapshot', { view: 'map' })
          : await gatewayRequest('GET', '/agents/snapshot', { agentId: primaryAgentId, query: { view: 'map' } });
      const image = result.content?.find((part) => part.type === 'image');
      let bytes;
      if (observationView === 'map' && !mcpCall) {
        assert.equal(typeof result.svg, 'string', 'world map did not return SVG');
        const { default: sharp } = await import('sharp');
        bytes = await sharp(Buffer.from(result.svg)).png().toBuffer();
      } else {
        bytes = Buffer.from(image?.data ?? result.image ?? '', 'base64');
      }
      assert.ok(bytes.length > 100 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
        `${observationView} did not return a PNG`);
      await writeFile(scenePath, bytes);
      if (observationView === 'agent_eye') {
        assert.deepEqual(Object.keys(result).sort(), ['facing', 'height', 'image', 'mime', 'ok', 'tick', 'width']);
        assert.ok(['南', '东南', '东', '东北', '北', '西北', '西', '西南'].includes(result.facing));
        facing = result.facing;
        assert.equal(result.mime, 'image/png');
        assert.equal(bytes.readUInt32BE(16), result.width);
        assert.equal(bytes.readUInt32BE(20), result.height);
        const digest = createHash('sha256').update(bytes).digest('hex');
        assert.ok(!eyeFrames.length || result.tick > eyeFrames.at(-1).tick, 'eye snapshot tick did not advance');
        const { default: sharp } = await import('sharp');
        const stats = await sharp(bytes).removeAlpha().stats();
        assert.ok(stats.channels.some((channel) => channel.stdev > 12), 'eye snapshot is visually uniform');
        eyeFrames.push({ tick: result.tick, width: result.width, height: result.height, digest, facing, playerCameraPreserved: true });
      }
    }
    const observation = {
      requestId: `${runId}:observation-${suffix}`,
      observation: suffix,
      observation_view: observationView,
      ...(facing ? { facing } : {}),
      issuedAt: new Date().toISOString(),
      task: input.task,
      options: normalizeExploreOptionsPublic(input.options),
      trail: input.trail.map((item) => ({
        ...normalizeExploreOptionsPublic([item])[0],
        ok: item.ok === true,
        reason: typeof item.reason === 'string' ? item.reason : null,
      })),
      last_result: cleanLastResult(input.last_result),
      images: { scene: scenePath },
      decisionPath: join(out, `decision-${suffix}-01.json`),
      decisionSchema: ['requestId', 'action', 'id', 'reason'],
      constraints: '只选当前 options 的 id；禁止坐标、路线、waypoint；读 scene 图后决定。',
    };
    assert.ok(!hasCoordinateKeys(observation), 'observation leaked coordinates');
    await save(`observation-${suffix}.json`, observation);
    console.log(`OBSERVATION ${join(out, `observation-${suffix}.json`)}`);
    console.log(`SCENE ${scenePath}`);
    return observation;
  }

  function normalizeExploreOptionsPublic(options) {
    const rows = Array.isArray(options) ? options : [];
    return rows.map((row) => ({
      id: String(row.id),
      direction: String(row.direction),
      distance_m: Number(row.distance_m),
      turns: Number(row.turns),
    }));
  }

  function cleanLastResult(value) {
    if (!value) return null;
    return {
      ok: value.ok === true,
      id: value.id == null ? null : String(value.id),
      reason: value.reason == null ? null : String(value.reason),
      ...(typeof value.direction === 'string' ? { direction: value.direction } : {}),
    };
  }

  async function fixtureDecision(input, observation) {
    if (successfulSegments >= minSegments) {
      return { requestId: observation.requestId, action: 'stop', reason: '程序基准已满足最小段数。' };
    }
    const rejectedIds = new Set((input.last_result && !input.last_result.ok && input.last_result.id) ? [String(input.last_result.id)] : []);
    const selected = observation.options.find((option) => !rejectedIds.has(option.id))
      || observation.options[0];
    assert.ok(selected, 'fixture has no visible explore option');
    return {
      requestId: observation.requestId,
      action: 'walk',
      id: selected.id,
      reason: '确定性程序基准；模型未运行。',
    };
  }

  async function waitExternalDecision(observation) {
    const issuedAtMs = Date.now();
    const deadline = issuedAtMs + decisionTimeoutMs;
    console.log(`WAIT DECISION ${observation.decisionPath}`);
    while (Date.now() < deadline) {
      try {
        const info = await stat(observation.decisionPath);
        assert.ok(info.mtimeMs >= issuedAtMs - 1000, 'decision file predates this observation');
        const text = await readFile(observation.decisionPath, { encoding: 'utf8' });
        return validateDecision(JSON.parse(text), observation);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await delay(250);
    }
    throw new Error(`decision timeout: ${observation.decisionPath}`);
  }

  async function makeDecision(input) {
    if (report.interruption && observationNumber === 0) {
      assert.equal(input.last_result?.reason, 'cancelled', 'first roam observation lacks the cancellation');
      assert.equal(input.last_result?.id, report.interruption.moveId, 'first roam observation refers to a different move');
    }
    const observation = await beginObservation(input);
    pendingObservation = observation;
    const decision = fixture
      ? await fixtureDecision(input, observation)
      : await waitExternalDecision(observation);
    assert.ok(!hasCoordinateKeys(decision), 'decision leaked coordinates');
    if (fixture) await save(`decision-${observation.observation}-01.json`, decision);
    report.decisions.push({ observation: observation.observation, decision });
    return decision.action === 'walk'
      ? { action: decision.action, id: decision.id, reason: decision.reason }
      : { action: decision.action, reason: decision.reason };
  }

  async function sampleSegment() {
    const look = await lookPrivate();
    const sample = {
      elapsedMs: Date.now() - pendingSegment.startedAtMs,
      position: look.self.position,
      moving: look.self.moving === true,
      anim: look.self.anim,
      busy: look.self.busy === true,
      queue: look.self.queue,
    };
    pendingSegment.samples.push(sample);
    if (!pendingSegment.walkingShot && sample.moving
      && flatDistance(pendingSegment.samples[0].position, sample.position) >= 1) {
      pendingSegment.walkingShot = await screenshot(`walking-${String(pendingSegment.index).padStart(2, '0')}.png`);
    }
    return sample;
  }

  async function recordRejection(optionId, receipt, reason) {
    const before = await lookPrivate();
    const beforeEvents = await gatewayRequest('GET', '/agents/events', {
      agentId: primaryAgentId, query: { since: eventCursor },
    });
    assert.equal(beforeEvents.events.filter((event) => event.kind === 'intent_done' && event.intent === 'move').length, 0);
    const waitedMs = 500;
    await delay(waitedMs);
    const after = await lookPrivate();
    const afterEvents = await gatewayRequest('GET', '/agents/events', {
      agentId: primaryAgentId, query: { since: beforeEvents.next_since },
    });
    const moves = afterEvents.events.filter((event) => event.kind === 'intent_done' && event.intent === 'move');
    assert.equal(moves.length, 0, 'rejected submission emitted a move terminal');
    assert.ok(flatDistance(before.self.position, after.self.position) < 0.5, 'rejected submission moved the actor');
    const record = {
      optionId,
      reason,
      receipt,
      waitedMs,
      positionBefore: before.self.position,
      positionAfter: after.self.position,
      moveTerminals: 0,
    };
    rejectedSubmissions.push(record);
    return record;
  }

  function makeRoamCall() {
    return async function call(name, args = {}) {
      if (name === 'world_look') {
        assert.deepEqual(args, { explore: true });
        const response = mcpCall ? await mcpCall(name, args) : await gatewayRequest('GET', '/agents/look', {
          agentId: primaryAgentId,
          query: { explore: 'true' },
        });
        assert.equal(response.self, undefined, 'explore look leaked private self state');
        const normalized = normalizeExplore(response);
        assert.ok(normalized.options.length > 0, 'world returned no explore options');
        assert.ok(normalized.options.every((option) => option.id.startsWith('explore:')), 'non-explore candidate leaked');
        visibleOptions = normalized.options;
        return response;
      }

      if (name === 'world_goto') {
        assert.equal(typeof args.landmarkId, 'string');
        const startLook = await lookPrivate();
        const inject = injectStale && !report.injectedRejection;
        if (inject) {
          const fresh = await gatewayRequest('GET', '/agents/look', {
            agentId: primaryAgentId, query: { explore: 'true' },
          });
          assert.ok(!normalizeExplore(fresh).options.some((item) => item.id === args.landmarkId));
        }
        const startedAtMs = Date.now();
        const response = mcpCall ? await mcpCall(name, args) : await gatewayRequest('POST', '/agents/goto', {
          agentId: primaryAgentId,
          body: { landmarkId: args.landmarkId },
          allowHttpError: true,
        });
        if (inject) {
          assert.equal(response.reason, 'explore_option_stale', 'fresh observation did not invalidate selected candidate');
          report.injectedRejection = args.landmarkId;
        }
        if (response.accepted !== true && response.ok !== true) {
          const rejection = await recordRejection(args.landmarkId, response, response.reason || 'goto_rejected');
          rejection.observation = pendingObservation?.observation || null;
          return response;
        }
        assert.equal(response.ok, true, 'accepted explore goto lacks ok');
        assert.equal(typeof response.move_id, 'string', 'accepted explore goto lacks move_id');
        assert.equal(response.move_id, args.landmarkId, 'explore move_id mismatch');
        assert.ok(Number.isInteger(response.waypoints) && response.waypoints >= 1, 'invalid waypoint count');
        assert.equal(response.path, 'astar', 'explore route did not use astar');
        assert.equal(response.target, undefined, 'explore goto unexpectedly returned target coordinates');
        if (report.interruption && segments.length === 0) {
          assert.ok(flatDistance(startLook.self.position, report.interruption.restingPosition) <= 0.35,
            'the first roam segment did not start at the stopped position');
          const lateStop = await transitionCall('world_stop', { move_id: report.interruption.moveId });
          assert.equal(lateStop.reason, 'move_mismatch', 'late stop could affect a newer move');
          report.interruption.lateStop = lateStop;
        }
        pendingMoveId = response.move_id;
        pendingSegment = {
          index: segments.length + 1,
          moveId: response.move_id,
          option: visibleOptions.find((option) => option.id === args.landmarkId),
          goto: response,
          startedAtMs,
          startPosition: startLook.self.position,
          samples: [{ elapsedMs: 0, position: startLook.self.position, moving: false }],
          events: [],
          walkingShot: null,
          arrivalShot: null,
          receipt: null,
        };
        segments.push(pendingSegment);
        return response;
      }

      if (name === 'world_events') {
        assert.equal(Number(args.since), eventCursor, 'controller event cursor diverged');
        const response = mcpCall ? await mcpCall(name, args) : await gatewayRequest('GET', '/agents/events', {
          agentId: primaryAgentId,
          query: { since: eventCursor },
        });
        assert.equal(typeof response.next_since, 'number', 'invalid events cursor');
        eventCursor = response.next_since;
        const terminals = Array.isArray(response.events)
          ? response.events.filter((event) => event.kind === 'intent_done' && event.intent === 'move')
          : [];
        if (pendingSegment) {
          assert.ok(terminals.length <= 1, `expected at most one move terminal, got ${terminals.length}`);
          if (terminals.length === 0) {
            await sampleSegment();
          } else {
            finishPendingSegment(terminals[0]);
            const finalLook = await lookPrivate();
            pendingSegment.samples.push({
              elapsedMs: Date.now() - pendingSegment.startedAtMs,
              position: finalLook.self.position,
              moving: finalLook.self.moving === true,
              anim: finalLook.self.anim,
              busy: finalLook.self.busy === true,
              queue: finalLook.self.queue,
            });
            pendingSegment.arrivalShot = await screenshot(`arrival-${String(pendingSegment.index).padStart(2, '0')}.png`);
            pendingSegment = null;
            pendingMoveId = null;
          }
        }
        return response;
      }
      throw new Error(`unexpected roam call: ${name}`);
    };
  }

  function finishPendingSegment(event) {
    assertMoveTerminal(event, pendingMoveId);
    const terminals = pendingSegment.events.filter((candidate) => candidate.kind === 'intent_done' && candidate.intent === 'move');
    assert.equal(terminals.length, 0, 'duplicate move terminal for segment');
    pendingSegment.events.push(event);
    pendingSegment.receipt = { ok: event.ok === true, moveId: event.move_id, reason: event.reason || null };
    if (event.ok === true) successfulSegments += 1;
  }

  async function launchPreviewIfRequested() {
    let reachable = false;
    try {
      reachable = (await fetch(worldUrl, { signal: AbortSignal.timeout(2000) })).ok;
    } catch {
      reachable = false;
    }
    if (reachable) {
      report.services.preview = { url: worldUrl.href, owned: false };
      return;
    }
    assert.ok(boolean('temporary-preview'), 'world preview unavailable; provide --url or --temporary-preview');
    await assertNoProjectService('preview');
    const viteModule = await import(pathToFileURL(join(root, 'world', 'node_modules', 'vite', 'dist', 'node', 'index.js')).href);
    preview = await viteModule.createServer({
      root: join(root, 'world'),
      server: {
        host: worldUrl.hostname,
        hmr: false,
        port: Number(worldUrl.port || 80),
        strictPort: true,
      },
    });
    await preview.listen();
    report.services.preview = { url: worldUrl.href, owned: true };
  }

  async function connectGateway() {
    if (gatewayArg) {
      gateway = new URL(gatewayArg).origin;
      const response = await gatewayRequest('GET', '/healthz');
      assert.equal(response.bridge?.connected, false, 'gateway already has an active browser bridge');
      report.services.gateway = { url: gateway, owned: false };
      return;
    }
    await assertNoProjectService('gateway');
    Object.assign(process.env, { PORT: '0', HOST: '127.0.0.1', GW_TOKEN: token });
    const module = await import(pathToFileURL(join(root, 'world', 'scripts', 'agent-gateway.mjs')).href);
    temporaryGateway = module.server;
    if (!temporaryGateway.listening) await once(temporaryGateway, 'listening');
    gateway = `http://127.0.0.1:${temporaryGateway.address().port}`;
    report.services.gateway = { url: gateway, owned: true };
  }

  async function launchBrowser() {
    const { chromium } = await import('playwright');
    const launchOptionsList = process.env.CHROMIUM_PATH
      ? [{ executablePath: process.env.CHROMIUM_PATH }]
      : [{}, { channel: 'chrome' }, { channel: 'msedge' }];
    let launchError;
    for (const options of launchOptionsList) {
      try {
        browser = await chromium.launch({ headless: true, ...options });
        return;
      } catch (error) {
        launchError = error;
      }
    }
    throw launchError;
  }

  async function enterPrimary() {
    const name = quietAvatar ? '小汐' : '无地标漫游验收';
    const entered = mcpCall ? await mcpCall('world_enter', { ...spawn, name }) : await gatewayRequest('POST', '/agents/enter', {
      agentId: primaryAgentId,
      body: { name, ...spawn },
    });
    assert.equal(entered.ok, true, entered.reason || 'enter failed');
    report.entityId = entered.entity_id ?? entered.entityId;
    enteredAgentIds.add(primaryAgentId);
    const state = await gatewayRequest('GET', '/agents/state', { agentId: primaryAgentId });
    assert.equal(state.zone, 'futian', 'live world is not Futian');
  }

  function transitionCall(name, args = {}) {
    if (mcpCall) return mcpCall(name, args);
    const op = name.slice('world_'.length);
    const read = op === 'look' || op === 'events';
    return gatewayRequest(read ? 'GET' : 'POST', '/agents/' + op, {
      agentId: primaryAgentId, query: read ? args : {}, body: read ? undefined : args, allowHttpError: true,
    });
  }

  async function interruptLiveRoute() {
    const start = (await lookPrivate()).self.position;
    const initial = await transitionCall('world_goto', { landmarkId: 'globfp:2265:92597:0' });
    assert.equal(initial.ok, true, initial.reason || 'landmark route rejected');
    assert.ok(initial.move_id && initial.waypoints >= 3 && Array.isArray(initial.target), 'expected a long city route with 3+ legs');
    const samples = [{ position: start }];
    let beforeStop;
    const deadline = Date.now() + 20_000;
    while (!beforeStop && Date.now() < deadline) {
      await delay(pollMs);
      const { self } = await lookPrivate();
      samples.push({ position: self.position, anim: self.anim });
      assert.equal(self.move_id, initial.move_id, 'original route ended before the stop test');
      if (self.moving && ['walk', 'run'].includes(self.anim) && flatDistance(start, self.position) >= 4) {
        beforeStop = self.position;
      }
    }
    assert.ok(beforeStop && flatDistance(beforeStop, initial.target) > 10, 'not actually walking well short of the old destination');
    await screenshot('interrupt-walking.png');
    let atCommand;
    const transition = await roam.interruptCityRoute({ call: async (name, args) => {
      if (name === 'world_stop') atCommand = (await lookPrivate()).self.position;
      return transitionCall(name, args);
    } });
    assert.ok(atCommand, 'controller never submitted the stop action');
    const idle = (await lookPrivate()).self;
    assert.equal(idle.id, report.entityId, 'route handoff changed the actor');
    assert.equal(idle.moving, false);
    assert.equal(idle.busy, false);
    assert.equal(idle.queue?.pending, 0);
    assert.equal(idle.move_id, undefined);
    const brakingDistanceM = flatDistance(atCommand, idle.position);
    assert.ok(brakingDistanceM <= 1.5, `stop moved ${brakingDistanceM.toFixed(3)}m after stop request`);
    assert.ok(flatDistance(idle.position, initial.target) > 10, 'actor continued to its old destination');
    const duplicate = await transitionCall('world_stop', { move_id: initial.move_id });
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.stopped, false);
    await delay(2000);
    const resting = (await lookPrivate()).self;
    assert.equal(resting.moving, false);
    assert.ok(flatDistance(idle.position, resting.position) <= 0.15, 'the cancelled route resumed');
    const originalReceipts = (await transitionCall('world_events', { since: 0 })).events
      .filter((event) => event.move_id === initial.move_id);
    assert.equal(originalReceipts.length, 1);
    assert.match(originalReceipts[0].move_id, /^move:/);
    assert.equal(originalReceipts[0].ok, false);
    assert.equal(originalReceipts[0].reason, 'cancelled');
    await screenshot('interrupt-idle.png');
    report.interruption = { moveId: initial.move_id, originalTarget: initial.target, originalLegs: initial.waypoints,
      samples, atCommand, restingPosition: resting.position, brakingDistanceM, duplicate, originalReceipts, transition };
    await save('interrupt.json', report.interruption);
    console.log(`INTERRUPTED at ${flatDistance(start, atCommand).toFixed(2)}m; braking ${brakingDistanceM.toFixed(3)}m`);
    return transition;
  }

  async function assertRejectedAsAgent(agentId, optionId, body, label) {
    const before = await lookPrivate(agentId);
    const events = await gatewayRequest('GET', '/agents/events', { agentId, query: { since: 0 } });
    const since = events.next_since;
    const response = await gatewayRequest('POST', '/agents/goto', {
      agentId,
      body,
      allowHttpError: true,
    });
    assert.equal(response.ok, false, `${label} unexpectedly accepted`);
    await delay(500);
    const after = await lookPrivate(agentId);
    const tail = await gatewayRequest('GET', '/agents/events', { agentId, query: { since } });
    const moves = tail.events.filter((event) => event.kind === 'intent_done' && event.intent === 'move');
    assert.equal(moves.length, 0, `${label} emitted a move terminal`);
    assert.ok(flatDistance(before.self.position, after.self.position) < 0.5, `${label} moved actor`);
    const record = {
      label,
      agentId,
      optionId: optionId || null,
      reason: response.reason,
      moveTerminals: 0,
    };
    isolationChecks.push(record);
    console.log(`ISOLATION ${label}: ${response.reason}`);
    return record;
  }

  async function runIsolationMatrix() {
    const primaryLook = await gatewayRequest('GET', '/agents/look', {
      agentId: primaryAgentId,
      query: { explore: 'true' },
    });
    const primaryOptions = normalizeExplore(primaryLook).options;
    assert.ok(primaryOptions.length > 0, 'no primary candidate for isolation');
    await gatewayRequest('POST', '/agents/enter', {
      agentId: secondaryAgentId,
      body: { name: '隔离验收', ...spawn },
    });
    enteredAgentIds.add(secondaryAgentId);
    const secondaryLook = await gatewayRequest('GET', '/agents/look', {
      agentId: secondaryAgentId,
      query: { explore: 'true' },
    });
    const secondaryOptions = normalizeExplore(secondaryLook).options;
    assert.ok(secondaryOptions.length > 0, 'no secondary candidate for isolation');
    assert.equal(secondaryOptions.some((option) => primaryOptions.some((primary) => primary.id === option.id)), false, 'cross-actor explore IDs collided');
    await assertRejectedAsAgent(primaryAgentId, secondaryOptions[0].id, { landmarkId: secondaryOptions[0].id }, 'cross-actor-candidate');
    await assertRejectedAsAgent(secondaryAgentId, primaryOptions[0].id, { landmarkId: primaryOptions[0].id }, 'cross-actor-candidate-reverse');
    await assertRejectedAsAgent(primaryAgentId, primaryOptions[0].id, {
      landmarkId: primaryOptions[0].id, x: spawn.x, z: spawn.z,
    }, 'explore-plus-coordinate');
    await assertRejectedAsAgent(primaryAgentId, 'explore:acceptance-stale:1', { landmarkId: 'explore:acceptance-stale:1' }, 'unknown-explore-candidate');
  }

  async function assertPostStopIdle(roamResult) {
    const stopDecision = report.decisions.at(-1)?.decision;
    assert.equal(stopDecision?.action, 'stop', 'terminal decision was not stop');
    const before = await lookPrivate();
    const beforeEvents = await gatewayRequest('GET', '/agents/events', {
      agentId: primaryAgentId, query: { since: eventCursor },
    });
    eventCursor = beforeEvents.next_since;
    await delay(2000);
    const after = await lookPrivate();
    const afterEvents = await gatewayRequest('GET', '/agents/events', {
      agentId: primaryAgentId, query: { since: eventCursor },
    });
    eventCursor = afterEvents.next_since;
    const moves = afterEvents.events.filter((event) => event.kind === 'intent_done' && event.intent === 'move');
    assert.equal(moves.length, 0, 'actor continued after model stop');
    assert.equal(after.self.moving, false, 'actor still moving after stop');
    assert.equal(after.self.busy, false, 'actor busy after stop');
    assert.equal(after.self.queue?.pending, 0, 'actor queue not empty after stop');
    assert.ok(flatDistance(before.self.position, after.self.position) < 0.5, 'actor drifted during post-stop idle');
    const postStop = {
      waitMs: 2000,
      roamStatus: roamResult.status,
      stopReason: stopDecision.reason,
      positionBefore: before.self.position,
      positionAfter: after.self.position,
      moveTerminals: 0,
    };
    postStop.screenshot = await screenshot('post-stop.png');
    await save('post-stop.json', postStop);
    report.postStop = postStop;
  }

  try {
    await launchPreviewIfRequested();
    await connectGateway();
    if (useMcp) {
      const { createRoamMcpSession } = await import('./roam-mcp-session.mjs');
      ({ agentId: primaryAgentId, call: mcpCall } = await createRoamMcpSession());
    }
    await launchBrowser();
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', (error) => report.pageErrors.push(error.message));
    const pageUrl = new URL(worldUrl.href);
    for (const [key, value] of Object.entries({
      scene: 'futian', tiles: '0', agents: '1', bridge: gateway, bridgeToken: token,
    })) pageUrl.searchParams.set(key, value);
    if (quietAvatar) {
      pageUrl.searchParams.set('agentAvatar', 'xiaoxi');
      pageUrl.searchParams.set('agentAvatarName', '小汐');
    }
    await page.goto(pageUrl.href, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForFunction(() => window.__bridgeDebug?.connected(), null, { timeout: 90000 });
    await enterPrimary();
    if (quietAvatar) {
      const expectedHash = '33b617582003953fdcee53d5c2abff5f82af9c47fabc7f7072ca8ea27063505b';
      const file = join(root, 'world', 'public', 'characters', 'xiaoxi', 'quiet-model.vrm');
      assert.equal(createHash('sha256').update(await readFile(file)).digest('hex'), expectedHash);
      await page.waitForFunction((id) => {
        const root = window.__worldDebug?.scene()?.getObjectByName('avatar:' + id);
        return Boolean(root?.userData?.vrmDebug?.vrm?.humanoid);
      }, report.entityId, { timeout: 60_000 });
      report.avatar = { key: 'deepseek-quiet', entityId: report.entityId, sha256: expectedHash };
      await screenshot('quiet-avatar.png');
    }
    const transition = interruptRoute ? await interruptLiveRoute() : null;
    const initialEvents = await gatewayRequest('GET', '/agents/events', {
      agentId: primaryAgentId, query: { since: 0 },
    });
    eventCursor = initialEvents.next_since;

    const roamResult = await runRoam({
      task: interruptRoute ? '先停一下，在附近逛一会儿' : '在附近逛一会儿',
      call: makeRoamCall(),
      decide: makeDecision,
      maxSteps,
      maxRetriesPerStep: 3,
      eventCursor,
      ...(transition ? { initialResult: transition.last_result } : {}),
      receiptTimeoutMs,
      pollIntervalMs: pollMs,
      onStep: async (entry) => {
        if (entry.kind === 'decision' && entry.action === 'stop') {
          pendingObservation = null;
        }
        if (entry.kind === 'receipt') {
          pendingObservation = null;
        }
      },
    });

    assert.equal(roamResult.status, 'stopped', `roam did not stop explicitly: ${roamResult.status} ${roamResult.reason}`);
    if (observationView === 'agent_eye') {
      assert.ok(new Set(eyeFrames.map((frame) => frame.digest)).size >= 2, 'eye snapshots did not change across the walk');
    }
    if (injectStale) assert.ok(report.injectedRejection, 'stale rejection was not exercised');
    assert.ok(successfulSegments >= minSegments, `only ${successfulSegments} successful segments`);
    assert.equal(roamResult.steps.length, successfulSegments, 'controller step ledger mismatch');
    const acceptedMoveIds = segments.filter((segment) => segment.receipt?.ok).map((segment) => segment.moveId);
    assert.equal(new Set(acceptedMoveIds).size, acceptedMoveIds.length, 'duplicate accepted move_id');
    for (const segment of segments) {
      if (segment.receipt?.ok) {
        assert.equal(segment.events.filter((event) => event.kind === 'intent_done' && event.intent === 'move').length, 1, 'accepted segment terminal count mismatch');
        segment.metrics = trajectoryMetrics(segment.samples);
        assert.ok(segment.metrics.samples >= 3, `insufficient movement samples for segment ${segment.index}`);
        assert.ok(segment.metrics.sampledDistanceM >= minSegmentDistanceM, `segment ${segment.index} lacked real displacement`);
        assert.ok(segment.metrics.maxSampleStepM < 15, `possible teleport in segment ${segment.index}`);
      }
    }
    assert.deepEqual(report.pageErrors, []);
    await assertPostStopIdle(roamResult);
    await runIsolationMatrix();
    if (report.interruption) {
      const oldEvents = (await transitionCall('world_events', { since: 0 })).events
        .filter((event) => event.move_id === report.interruption.moveId);
      assert.deepEqual(oldEvents, report.interruption.originalReceipts, 'old move replayed after roaming');
    }

    report.roam = roamResult;
    report.status = 'passed';
    report.completedAt = new Date().toISOString();
    await save('report.json', report);
    console.log(`PASS segments=${successfulSegments} report=${join(out, 'report.json')}`);
  } catch (error) {
    report.status = 'failed';
    report.error = error.message;
    report.completedAt = new Date().toISOString();
    try {
      if (page) await screenshot('failure.png');
    } catch {
      report.failureScreenshot = 'unavailable';
    }
    await save('report.json', report);
    throw error;
  } finally {
    for (const agentId of [...enteredAgentIds].reverse()) {
      try {
        if (mcpCall && agentId === primaryAgentId) {
          const left = await mcpCall('world_leave', {});
          assert.equal(left.ok, true, left.reason || 'leave failed');
        } else {
          await gatewayRequest('POST', '/agents/leave', { agentId, body: {} });
        }
      } catch (error) {
        report.cleanupError = error.message;
      }
    }
    await browser?.close().catch(() => {});
    if (temporaryGateway?.listening) {
      temporaryGateway.closeAllConnections?.();
      await new Promise((resolveClose) => temporaryGateway.close(resolveClose));
    }
    await preview?.close();
    report.services.temporaryStopped = true;
    try {
      await save('report.json', report);
      console.log(`REPORT ${join(out, 'report.json')}`);
    } catch {
      // Report is best-effort during service cleanup failure.
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
