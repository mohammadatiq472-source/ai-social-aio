#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  createOpenAiCompatibleDecider,
  interruptCityRoute,
  normalizeExplore,
  runRoam,
} from '../../examples/world-agent/roam.mjs';

let passed = 0;

async function check(name, condition, detail = '') {
  const resolved = await (typeof condition === 'function' ? condition() : condition);
  if (!resolved) throw new Error(`${name} ${detail}`.trim());
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

function option(id, direction, distance, turns, extra = {}) {
  return { id, direction, distance_m: distance, turns, ...extra };
}

function hasCoordinateKeys(value) {
  if (Array.isArray(value)) return value.some(hasCoordinateKeys);
  if (!value || typeof value !== 'object') return false;
  return Object.keys(value).some((key) => ['x', 'z', 'position', 'coordinates', 'coordinate']
    .includes(key.toLowerCase())) || Object.values(value).some(hasCoordinateKeys);
}

class FakeRoamWorld {
  constructor({
    optionsByRound,
    initialEvents = [],
  } = {}) {
    this.calls = [];
    this.optionsByRound = optionsByRound;
    this.cursor = 0;
    this.round = 0;
    this.gotoCount = 0;
    this.pendingEvents = [];
    this.initialEvents = initialEvents;
    this.cursor = initialEvents.length ? initialEvents[initialEvents.length - 1].seq : 0;
  }

  option(id) {
    return this.currentOptions.find((item) => item.id === id);
  }

  get currentOptions() {
    return this.optionsByRound[this.round - 1] ?? [];
  }

  pushMoveReceipt(ok, reason = null, moveId = null) {
    const seq = this.cursor + 1;
    this.cursor = seq;
    const event = {
      kind: 'intent_done',
      intent: 'move',
      ok,
      reason,
      seq,
    };
    if (moveId != null) event.move_id = moveId;
    this.pendingEvents.push(event);
  }

  async call(name, args) {
    this.calls.push({ name, args });
    if (name === 'world_look') {
      assert.deepEqual(args, { explore: true });
      this.round += 1;
      this.pendingEvents = this.round === 1 ? [...this.initialEvents] : [];
      return {
        self: { x: -310, z: 370 },
        explore: {
          round: this.round,
          options: this.currentOptions.map((item) => ({ ...item })),
        },
      };
    }
    if (name === 'world_goto') {
      this.gotoCount += 1;
      if (args.landmarkId === 'wall') {
        return { accepted: false, reason_code: 'out_of_range' };
      }
      if (args.landmarkId === 'obstacle') {
        this.pushMoveReceipt(false, 'blocked');
        return { accepted: true };
      }
      if (args.landmarkId === 'linked') {
        this.pushMoveReceipt(false, 'mismatch', 'old-move');
        this.pushMoveReceipt(true, null, 'move-linked');
        return { accepted: true, move_id: 'move-linked' };
      }
      this.pushMoveReceipt(true);
      return { accepted: true };
    }
    if (name === 'world_events') {
      assert.equal(args.since, this.eventReadCursor ?? 0);
      const events = this.pendingEvents ?? [];
      this.pendingEvents = [];
      this.eventReadCursor = this.cursor;
      return { events, next_since: this.cursor };
    }
    throw new Error(`unexpected_tool:${name}`);
  }
}

function externalDecisions(decisions) {
  const queue = [...decisions];
  let calls = 0;
  const inputs = [];
  return {
    inputs,
    async decide(input) {
      calls += 1;
      inputs.push(JSON.parse(JSON.stringify(input)));
      return queue.shift();
    },
    get callCount() {
      return calls;
    },
  };
}

const straightNorth = option('north', '北', 7.2, 0, { x: -310, z: 362 });
const blockedEast = option('obstacle', '东', 5.1, 1, { x: -305, z: 370 });
const clearSouth = option('south', '南', 6.4, 1, { x: -310, z: 376 });
const outOfRangeWest = option('wall', '西', 8.8, 0, { x: -319, z: 370 });
const laterNorth = option('second-north', '东北', 6.1, 2);
const stopEast = option('look-east', '东南', 4.8, 0);

const normalWorld = new FakeRoamWorld({
  optionsByRound: [
    [straightNorth, blockedEast],
    [laterNorth, stopEast],
  ],
});
const normalDecisions = externalDecisions([
  { action: 'walk', id: 'north', reason: '先走直路' },
  { action: 'stop', reason: '走了足够一段，可以停。' },
]);
const normalOutcome = await runRoam({
  task: '在附近逛一会儿',
  call: normalWorld.call.bind(normalWorld),
  decide: normalDecisions.decide,
  pollIntervalMs: 0,
});

await check('正常走一段后按模型决定停止', () => {
  assert.deepEqual(
    [normalOutcome.status, normalOutcome.reason, normalOutcome.decision?.action],
    ['stopped', '走了足够一段，可以停。', 'stop'],
  );
  return normalOutcome.steps.length === 1 && normalOutcome.steps[0].id === 'north';
}, JSON.stringify(normalOutcome));
await check('停步前只收一条成功移动终态', () => {
  const receipts = normalOutcome.trace.filter((entry) => entry.kind === 'receipt');
  return receipts.length === 1 && receipts[0].ok === true && receipts[0].terminal_count === 1;
}, JSON.stringify(normalOutcome.trace));
await check('下一轮重新观察并推进探索轮次', () => {
  const looks = normalOutcome.trace.filter((entry) => entry.kind === 'look');
  return looks.length === 2 && looks[1].round === 2;
}, JSON.stringify(normalOutcome.trace));
await check('决策输入只保留候选四字段且无坐标', () => {
  return normalDecisions.inputs.every((input) => {
    assert.deepEqual(Object.keys(input).sort(), ['last_result', 'options', 'task', 'trail']);
    assert.equal(input.task, '在附近逛一会儿');
    assert.ok(!hasCoordinateKeys(input), JSON.stringify(input));
    return input.trail.every((item) => {
      assert.deepEqual(Object.keys(item).sort(), [
        'direction',
        'distance_m',
        'id',
        'ok',
        'reason',
        'turns',
      ]);
      return true;
    }) && input.options.every((item) => {
      assert.deepEqual(Object.keys(item).sort(), ['direction', 'distance_m', 'id', 'turns']);
      return true;
    });
  });
}, JSON.stringify(normalDecisions.inputs));

const rejectedWorld = new FakeRoamWorld({
  optionsByRound: [
    [outOfRangeWest, clearSouth],
    [clearSouth, stopEast],
    [stopEast],
  ],
});
const rejectedDecisions = externalDecisions([
  { action: 'walk', id: 'wall', reason: '先看西边' },
  { action: 'walk', id: 'south', reason: '西边不可走，改南边' },
  { action: 'stop', reason: '南边完成。' },
]);
const rejectedOutcome = await runRoam({
  task: '附近走走',
  call: rejectedWorld.call.bind(rejectedWorld),
  decide: rejectedDecisions.decide,
  pollIntervalMs: 0,
});
await check('提交被拒后重新观察新轮候选', () => {
  const entries = rejectedOutcome.trace.filter((entry) => entry.kind !== 'terminal');
  const firstRejected = entries.findIndex((entry) => entry.kind === 'goto' && entry.id === 'wall');
  const relook = entries.findIndex((entry) => entry.kind === 'look' && entry.round === 2);
  const secondGoto = entries.findIndex((entry) => entry.kind === 'goto' && entry.id === 'south');
  assert.deepEqual([firstRejected, relook, secondGoto], [2, 3, 5]);
  return true;
}, JSON.stringify(rejectedOutcome.trace));
await check('重看输入保留真实失败原因和方向', () => {
  const decisions = rejectedOutcome.trace.filter((entry) => entry.kind === 'decision');
  assert.deepEqual(
    decisions.map((entry) => [entry.phase, entry.id, entry.reason]),
    [
      ['walk', 'wall', '先看西边'],
      ['retry', 'south', '西边不可走，改南边'],
      ['walk', null, '南边完成。'],
    ],
  );
  const input = rejectedDecisions.inputs[1];
  assert.deepEqual(input.last_result, {
    ok: false,
    id: 'wall',
    direction: '西',
    reason: 'out_of_range',
  });
  assert.deepEqual(input.trail, [{
    id: 'wall',
    direction: '西',
    distance_m: 8.8,
    turns: 0,
    ok: false,
    reason: 'out_of_range',
  }]);
  return !('phase' in input) && !hasCoordinateKeys(input);
}, JSON.stringify(rejectedOutcome));
await check('被拒候选不再提交且成功换向', () => {
  const gotos = rejectedOutcome.trace.filter((entry) => entry.kind === 'goto');
  assert.deepEqual(gotos.map((entry) => [entry.id, entry.accepted]), [['wall', false], ['south', true]]);
  return rejectedWorld.calls.filter((call) => call.name === 'world_goto').length === 2
    && rejectedOutcome.failed_ids.includes('wall')
    && rejectedOutcome.trail.map((item) => [item.id, item.ok]).length === 2;
}, JSON.stringify(rejectedOutcome));

const blockedWorld = new FakeRoamWorld({
  optionsByRound: [
    [blockedEast],
    [clearSouth],
    [stopEast],
  ],
});
const blockedDecisions = externalDecisions([
  { action: 'walk', id: 'obstacle', reason: '试试东边' },
  { action: 'walk', id: 'south', reason: '东边被挡，绕南边' },
  { action: 'stop', reason: '已绕开。' },
]);
const blockedOutcome = await runRoam({
  task: '附近绕路',
  call: blockedWorld.call.bind(blockedWorld),
  decide: blockedDecisions.decide,
  pollIntervalMs: 0,
});
await check('移动 blocked 终态后重选可走方向', () => {
  const receipts = blockedOutcome.trace.filter((entry) => entry.kind === 'receipt');
  assert.deepEqual(receipts.map((entry) => [entry.id, entry.ok, entry.reason]), [
    ['obstacle', false, 'blocked'],
    ['south', true, null],
  ]);
  assert.equal(blockedDecisions.inputs[1].last_result.reason, 'blocked');
  assert.deepEqual(blockedDecisions.inputs[1].options.map((option) => option.id), ['south']);
  return blockedOutcome.status === 'stopped' && blockedOutcome.steps[0].id === 'south';
}, JSON.stringify(blockedOutcome));

const maxWorld = new FakeRoamWorld({
  optionsByRound: [[straightNorth], [straightNorth], [straightNorth]],
});
const maxDecisions = externalDecisions([
  { action: 'walk', id: 'north' },
  { action: 'walk', id: 'north' },
  { action: 'stop' },
]);
const maxOutcome = await runRoam({
  task: '一直走',
  call: maxWorld.call.bind(maxWorld),
  decide: maxDecisions.decide,
  maxSteps: 2,
  pollIntervalMs: 0,
});
await check('成功步数达到客户端上限即停', () => {
  assert.equal(maxOutcome.status, 'max_steps');
  assert.equal(maxOutcome.reason, 'max_steps_reached');
  return maxOutcome.steps.length === 2 && maxDecisions.callCount === 2
    && maxWorld.gotoCount === 2;
}, JSON.stringify(maxOutcome));

const emptyWorld = new FakeRoamWorld({ optionsByRound: [[]] });
const emptyDecisions = externalDecisions([]);
const emptyOutcome = await runRoam({
  task: '附近看看',
  call: emptyWorld.call.bind(emptyWorld),
  decide: emptyDecisions.decide,
});
await check('没有候选时不决策不移动', () => {
  assert.equal(emptyOutcome.status, 'no_options');
  assert.equal(emptyOutcome.reason, 'explore_options_empty');
  return emptyDecisions.callCount === 0 && emptyWorld.gotoCount === 0;
}, JSON.stringify(emptyOutcome));

const invalidWorld = new FakeRoamWorld({
  optionsByRound: [
    [straightNorth],
    [straightNorth],
    [straightNorth],
  ],
});
const invalidDecisions = externalDecisions([
  { action: 'jump' },
  { action: 'walk', id: 'ghost' },
  { action: 'stop', reason: '前两次输出无效。' },
]);
const invalidOutcome = await runRoam({
  task: '附近散步',
  call: invalidWorld.call.bind(invalidWorld),
  decide: invalidDecisions.decide,
  pollIntervalMs: 0,
});
await check('无效决策按上限重试且不提交 goto', () => {
  const decisions = invalidOutcome.trace.filter((entry) => entry.kind === 'decision');
  assert.deepEqual(decisions.map((entry) => entry.reason), [
    'decision_action_not_allowed',
    'decision_id_not_visible',
    '前两次输出无效。',
  ]);
  return invalidOutcome.status === 'stopped' && invalidWorld.gotoCount === 0;
}, JSON.stringify(invalidOutcome));

const exhaustedWorld = new FakeRoamWorld({ optionsByRound: [[straightNorth]] });
const exhaustedDecisions = externalDecisions([
  { action: 'walk', id: 'ghost' },
  { action: 'walk', id: 'ghost' },
]);
const exhaustedOutcome = await runRoam({
  task: '附近散步',
  call: exhaustedWorld.call.bind(exhaustedWorld),
  decide: exhaustedDecisions.decide,
  maxRetriesPerStep: 1,
  pollIntervalMs: 0,
});
await check('无效决策超过重试上限后阻塞', () => {
  assert.deepEqual(
    [exhaustedOutcome.status, exhaustedOutcome.reason],
    ['blocked', 'decision_id_not_visible'],
  );
  return exhaustedDecisions.callCount === 2 && exhaustedWorld.gotoCount === 0;
}, JSON.stringify(exhaustedOutcome));

const strictWorld = new FakeRoamWorld({ optionsByRound: [[straightNorth]] });
const strictDecisions = externalDecisions([
  {
    action: 'walk',
    id: 'north',
    reason: '试图夹带坐标',
    x: -310,
    z: 370,
  },
  {
    action: 'stop',
    id: 'north',
    reason: '试图夹带候选 ID',
  },
  { action: 'stop', reason: '严格字段通过。' },
]);
const strictOutcome = await runRoam({
  task: '附近走走',
  call: strictWorld.call.bind(strictWorld),
  decide: strictDecisions.decide,
  pollIntervalMs: 0,
});
await check('walk 与 stop 严格拒绝额外字段', () => {
  const decisions = strictOutcome.trace.filter((entry) => entry.kind === 'decision');
  assert.deepEqual(decisions.map((entry) => entry.reason), [
    'decision_extra_fields',
    'decision_extra_fields',
    '严格字段通过。',
  ]);
  return strictOutcome.status === 'stopped' && strictWorld.gotoCount === 0;
}, JSON.stringify(strictOutcome));

const linkedWorld = new FakeRoamWorld({
  optionsByRound: [
    [option('linked', '东', 5.2, 1)],
    [stopEast],
  ],
});
const linkedDecisions = externalDecisions([
  { action: 'walk', id: 'linked', reason: '先走带 move_id 的段' },
  { action: 'stop', reason: 'move_id 关联通过。' },
]);
const linkedOutcome = await runRoam({
  task: '在附近逛一会儿',
  call: linkedWorld.call.bind(linkedWorld),
  decide: linkedDecisions.decide,
  pollIntervalMs: 0,
});
await check('move_id 只认同匹配终态', () => {
  const receipts = linkedOutcome.trace.filter((entry) => entry.kind === 'receipt');
  assert.deepEqual(receipts.map((entry) => [entry.ok, entry.reason, entry.terminal_count]), [
    [true, null, 1],
  ]);
  return linkedOutcome.status === 'stopped' && linkedOutcome.steps[0].id === 'linked';
}, JSON.stringify(linkedOutcome));

const staleWorld = new FakeRoamWorld({
  optionsByRound: [[straightNorth]],
  initialEvents: [{
    kind: 'intent_done',
    intent: 'move',
    ok: true,
    reason: 'stale',
    seq: 1,
  }],
});
const staleDecisions = externalDecisions([
  { action: 'walk', id: 'north', reason: '先同步事件尾再提交' },
  { action: 'stop', reason: '事件尾通过。' },
]);
const staleOutcome = await runRoam({
  task: '在附近逛一会儿',
  call: staleWorld.call.bind(staleWorld),
  decide: staleDecisions.decide,
  pollIntervalMs: 0,
});
await check('首次提交前读取事件尾不吃旧终态', () => {
  const eventCalls = staleWorld.calls.filter((call) => call.name === 'world_events');
  const firstGoto = staleWorld.calls.findIndex((call) => call.name === 'world_goto');
  const firstEvent = staleWorld.calls.findIndex((call) => call.name === 'world_events');
  assert.deepEqual(eventCalls.map((call) => call.args.since), [0, 1]);
  assert.ok(firstEvent < firstGoto);
  const receipt = staleOutcome.trace.find((entry) => entry.kind === 'receipt');
  return receipt?.reason === null && receipt?.terminal_count === 1;
}, JSON.stringify(staleOutcome));

const visualWorld = new FakeRoamWorld({
  optionsByRound: [
    [straightNorth],
    [stopEast],
  ],
});
const visualDecisions = externalDecisions([
  { action: 'walk', id: 'north', reason: '画面里北侧可以走。' },
  { action: 'stop', reason: '街边已经合适。' },
]);
const observationContexts = [];
const visualOutcome = await runRoam({
  task: '看着附近走走',
  call: visualWorld.call.bind(visualWorld),
  decide: visualDecisions.decide,
  pollIntervalMs: 0,
  getWorldObservation(context) {
    observationContexts.push(context);
    return context.round === 1 ? {
      text: '画面里前方是开阔人行道。',
      image_url: 'data:image/png;base64,Zml4dHVyZQ==',
    } : {
      text: '街边有可停留的店面。',
    };
  },
});
await check('调用方观察按轮传入且仍剔除候选坐标', () => {
  assert.deepEqual(observationContexts, [{ step: 0, round: 1 }, { step: 1, round: 2 }]);
  assert.deepEqual(visualDecisions.inputs.map((input) => input.world_observation), [
    {
      text: '画面里前方是开阔人行道。',
      image_url: 'data:image/png;base64,Zml4dHVyZQ==',
    },
    {
      text: '街边有可停留的店面。',
      image_url: null,
    },
  ]);
  return visualOutcome.status === 'stopped'
    && visualDecisions.inputs.every((input) => !hasCoordinateKeys(input));
}, JSON.stringify(visualDecisions.inputs));

await check('观察归一化剔除坐标并去重坏候选', () => {
  const observation = normalizeExplore({
    explore: {
      round: 3,
      options: [
        { ...straightNorth, extra_coordinate: true },
        straightNorth,
        { id: '', direction: '北', distance_m: 1, turns: 0 },
        { id: 'bad-distance', direction: '南', distance_m: 'nan', turns: 0 },
      ],
    },
  });
  assert.deepEqual(observation, {
    round: 3,
    options: [{ id: 'north', direction: '北', distance_m: 7.2, turns: 0 }],
  });
  return !hasCoordinateKeys(observation);
});

await check('OpenAI-compatible 单次决策保留 /v1 且不发送坐标', async () => {
  let request = null;
  const decider = createOpenAiCompatibleDecider({
    apiKey: 'fixture-only',
    baseUrl: 'https://model.example/v1',
    model: 'roam-fixture',
    fetchImpl: async (url, init) => {
      request = { url: String(url), init };
      const content = JSON.stringify({ action: 'walk', id: 'north', reason: '直路优先' });
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
    },
  });
  const decision = await decider({
    task: '在附近逛一会儿',
    step: 0,
    explore_round: 3,
    failed_ids: ['ghost'],
    options: [straightNorth],
    trail: [{
      ...straightNorth,
      ok: true,
      reason: null,
      step: 0,
    }],
    last_result: {
      ok: true,
      id: 'north',
      direction: '北',
      reason: null,
      attempts: 1,
    },
  });
  const body = JSON.parse(request.init.body);
  const modelInput = JSON.parse(body.messages.find((message) => message.role === 'user').content);
  assert.equal(request.url, 'https://model.example/v1/chat/completions');
  assert.equal(request.init.headers.authorization, 'Bearer fixture-only');
  assert.equal(body.model, 'roam-fixture');
  assert.deepEqual(Object.keys(modelInput).sort(), ['last_result', 'options', 'task', 'trail']);
  assert.equal(modelInput.task, '在附近逛一会儿');
  assert.deepEqual(modelInput.options, [{
    id: 'north',
    direction: '北',
    distance_m: 7.2,
    turns: 0,
  }]);
  assert.deepEqual(modelInput.trail, [{
    id: 'north',
    direction: '北',
    distance_m: 7.2,
    turns: 0,
    ok: true,
    reason: null,
  }]);
  assert.deepEqual(modelInput.last_result, {
    ok: true,
    id: 'north',
    direction: '北',
    reason: null,
  });
  assert.deepEqual(decision, { action: 'walk', id: 'north', reason: '直路优先' });
  return !hasCoordinateKeys(modelInput);
});

await check('OpenAI-compatible 纯文本回退不发送图像', async () => {
  let request = null;
  const decider = createOpenAiCompatibleDecider({
    apiKey: 'fixture-only',
    baseUrl: 'https://model.example/v1',
    model: 'roam-fixture',
    fetchImpl: async (url, init) => {
      request = { url: String(url), init };
      const content = JSON.stringify({ action: 'stop', reason: '文本描述已足够。' });
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
    },
  });
  const decision = await decider({
    task: '在附近逛一会儿',
    options: [{ ...straightNorth, x: -310, z: 362 }],
    trail: [],
    last_result: null,
    world_observation: {
      text: '画面外描述：前方人行道开阔。',
      image_url: 'https://model.example/scene.png',
    },
  });
  const body = JSON.parse(request.init.body);
  const userContent = body.messages.find((message) => message.role === 'user').content;
  const [summary, label, observation] = userContent.split('\n\n');
  const modelInput = JSON.parse(summary);
  assert.deepEqual(Object.keys(modelInput).sort(), ['last_result', 'options', 'task', 'trail']);
  assert.equal(label, '调用方提供的现场观察内容：');
  assert.equal(observation, '画面外描述：前方人行道开阔。');
  assert.ok(!userContent.includes('https://model.example/scene.png'));
  assert.deepEqual(decision, { action: 'stop', reason: '文本描述已足够。' });
  return !hasCoordinateKeys(body);
});

await check('OpenAI-compatible 视觉内容使用合法数组且不泄漏坐标', async () => {
  let request = null;
  const decider = createOpenAiCompatibleDecider({
    apiKey: 'fixture-only',
    baseUrl: 'https://model.example/v1',
    model: 'roam-fixture',
    supportsVision: true,
    fetchImpl: async (url, init) => {
      request = { url: String(url), init };
      const content = JSON.stringify({ action: 'walk', id: 'north', reason: '画面可走。' });
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
    },
  });
  const decision = await decider({
    task: '在附近逛一会儿',
    options: [{ ...straightNorth, x: -310, z: 362 }],
    trail: [],
    last_result: null,
    world_observation: {
      text: '画面里前方人行道开阔。',
      image_url: 'data:image/png;base64,Zml4dHVyZQ==',
    },
  });
  const body = JSON.parse(request.init.body);
  const userContent = body.messages.find((message) => message.role === 'user').content;
  assert.deepEqual(userContent.map((part) => part.type), ['text', 'image_url', 'text']);
  const modelInput = JSON.parse(userContent[0].text);
  assert.deepEqual(Object.keys(modelInput).sort(), ['last_result', 'options', 'task', 'trail']);
  assert.deepEqual(userContent[1], {
    type: 'image_url',
    image_url: { url: 'data:image/png;base64,Zml4dHVyZQ==' },
  });
  assert.equal(userContent[2].text, '画面里前方人行道开阔。');
  assert.deepEqual(decision, { action: 'walk', id: 'north', reason: '画面可走。' });
  return !hasCoordinateKeys(body);
});

const stationary = { moving: false, busy: false, queue: { pending: 0 } };
const cancellation = { kind: 'intent_done', intent: 'move', ok: false, reason: 'cancelled', move_id: 'move:old' };

await check('取消匹配路线，等减速停稳，再把旧回执送到漫游首轮', async () => {
  const positions = [
    { ...stationary, move_id: 'move:old', moving: true, busy: true },
    { ...stationary, moving: true },
    stationary,
  ];
  const sequence = [];
  const transition = await interruptCityRoute({
    sleep: async () => {},
    call: async (name, args) => {
      sequence.push(name);
      if (name === 'world_look') return { self: positions.shift() };
      if (name === 'world_stop') {
        assert.deepEqual(args, { move_id: 'move:old' });
        return { accepted: true, stopped: true, move_id: 'move:old' };
      }
      if (name === 'world_events') return args.since === 0
        ? { events: [{ ...cancellation, move_id: 'move:unrelated' }, cancellation], next_since: 2 }
        : { events: [], next_since: 2 };
      throw new Error(name);
    },
  });
  assert.equal(transition.stopped, true);
  assert.deepEqual(transition.last_result, { id: 'move:old', ok: false, reason: 'cancelled' });
  assert.deepEqual(sequence, ['world_look', 'world_stop', 'world_events', 'world_look', 'world_events', 'world_look']);
  const world = new FakeRoamWorld({ optionsByRound: [[straightNorth]] });
  const decision = externalDecisions([{ action: 'stop', reason: '先留在街边' }]);
  await runRoam({ call: world.call.bind(world), decide: decision.decide, initialResult: transition.last_result });
  assert.deepEqual(decision.inputs[0].last_result, { id: 'move:old', ok: false, reason: 'cancelled', direction: null });
  return true;
});

await check('角色已空闲时直接开始观察，无需提交停步', async () => {
  const result = await interruptCityRoute({ call: async (name) => {
    assert.equal(name, 'world_look');
    return { self: stationary };
  } });
  assert.deepEqual(result, { move_id: null, stopped: false, last_result: null });
  return true;
});

await check('停步期间接到另一条路线时终止漫游接管', async () => {
  let observed = 0;
  await assert.rejects(interruptCityRoute({ call: async (name) => {
    if (name === 'world_look') return { self: { ...stationary, moving: true, move_id: observed++ ? 'move:new' : 'move:old' } };
    if (name === 'world_stop') return { stopped: true, move_id: 'move:old' };
    return { events: [cancellation], next_since: 1 };
  } }), /move_mismatch/);
  return true;
});

await check('成功受理却缺少取消终态时超时，拒绝提前发起漫游', async () => {
  let time = 0;
  let observed = 0;
  await assert.rejects(interruptCityRoute({
    clock: () => time, sleep: async (ms) => { time += ms; }, timeoutMs: 1000,
    call: async (name) => {
      if (name === 'world_look') return { self: observed++ ? stationary : { ...stationary, move_id: 'move:old' } };
      if (name === 'world_stop') return { stopped: true, move_id: 'move:old' };
      return { events: [], next_since: 0 };
    },
  }), /move_stop_timeout/);
  assert.equal(time, 1000);
  return true;
});

console.log(`verify-roam-controller: ${passed}/${passed} PASS`);
