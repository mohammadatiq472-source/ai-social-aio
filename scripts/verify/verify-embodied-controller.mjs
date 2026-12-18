#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  createEmbodiedController,
  createFixtureTaskDecider,
  createOpenAiCompatibleDecider,
  diningSeatDecider,
  normalizeInteractable,
  normalizeSelf,
  receiveAioTriggerTask,
  selectAioTriggerTask,
  taskSatisfied,
  taskFromAioEvent,
} from '../../examples/world-agent/embodied-controller.mjs';

let passed = 0;

function check(name, condition, detail = '') {
  const result = typeof condition === 'function' ? condition() : condition;
  return Promise.resolve(result).then((resolved) => {
    if (!resolved) throw new Error(`${name} ${detail}`.trim());
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  });
}

function toolText(payload) {
  return { json: payload, isError: payload?.accepted === false };
}

class FakeAio {
  constructor({
    initialSeats = [],
    initialCups = [],
    seatedOn = null,
    approachedSeatId = null,
    heldItemId = null,
    stealAfterFirstPoll = false,
    receiptFailure = 0,
  } = {}) {
    this.calls = [];
    this.seats = initialSeats.map((seat) => ({ ...seat }));
    this.cups = initialCups.map((cup) => ({ ...cup }));
    this.seatedOn = seatedOn;
    this.approachedSeatId = approachedSeatId;
    this.heldItemId = heldItemId;
    this.cursor = 0;
    this.events = [];
    this.stateReads = 0;
    this.eventReads = 0;
    this.remainingReceiptFailures = receiptFailure;
    this.alwaysRateLimited = false;
    this.rateLimitedRetryMs = 350;
    this.standFails = false;
    this.stealAfterFirstPoll = stealAfterFirstPoll;
    this.submitted = new Map();
  }

  seat(id) {
    return this.seats.find((seat) => seat.id === id);
  }

  interactables() {
    const seats = this.seats.map((seat) => ({
      id: seat.id,
      kind: 'seat',
      name: seat.name,
      distance_m: seat.distance,
      available_actions: this.seatedOn === seat.id ? ['sit', 'stand']
        : this.approachedSeatId === seat.id ? ['sit'] : ['approach', 'sit'],
      occupancy: seat.holderId ? (this.seatedOn === seat.id ? 'occupied' : 'reserved') : 'free',
      occupied: Boolean(seat.holderId),
      holder_id: seat.holderId,
    }));
    const cups = this.cups.map((cup) => ({
      id: cup.id,
      kind: 'cup',
      name: cup.name,
      distance_m: cup.distance,
      actions: cup.actions || ['take', 'put'],
      occupancy: cup.holderId ? 'held' : 'free',
      occupied: Boolean(cup.holderId),
      holder_id: cup.holderId || null,
    }));
    return [...seats, ...cups];
  }

  async callTool(name, args) {
    assert.equal(args.scene, 'residential-dining');
    this.calls.push({ name, args });
    if (name === 'world_enter') {
      assert.equal(args.scene, 'residential-dining');
      const response = toolText({
        accepted: true,
        scene: 'residential-dining',
        entity_id: 'entity/test',
        avatar_id: 'avatar/deepseek-quiet',
        avatar_ready: true,
        event_cursor: 0,
      });
      assert.equal(response.json.accepted, true);
      return response;
    }
    if (name === 'world_state') {
      this.stateReads += 1;
      return toolText({
        scene: 'residential-dining',
        self: {
          entity_id: 'entity/test',
          phase: this.seatedOn ? 'seated' : this.approachedSeatId ? 'at-chair' : 'standing',
          current_seat_id: this.seatedOn ?? this.approachedSeatId,
          held_item_id: this.heldItemId,
          busy: false,
        },
        interactables: this.interactables(),
      });
    }
    if (name === 'world_events') {
      this.eventReads += 1;
      if (this.alwaysRateLimited) {
        throw Object.assign(new Error('world_events_rate_limited'), {
          rate_limited: true,
          retryAfterMs: this.rateLimitedRetryMs,
        });
      }
      if (this.remainingReceiptFailures > 0) {
        this.remainingReceiptFailures -= 1;
        throw new Error('world_events_failed');
      }
      if (this.stealAfterFirstPoll && this.eventReads === 1) {
        this.stealAfterFirstPoll = false;
        this.seat('seat/left').holderId = 'human/late';
      }
      const events = this.events.slice();
      this.events = [];
      this.cursor += events.length;
      return toolText({ events, next_since: this.cursor });
    }
    if (name === 'world_interact') {
      assert.ok(['approach', 'sit', 'stand', 'take', 'put'].includes(args.action));
      assert.match(args.action_id, /^embodied-/u);
      this.lastWorldInteractPayload = null;
      if (this.submitted.has(args.action_id)) {
        assert.deepEqual(this.submitted.get(args.action_id), args);
        return toolText({ accepted: true, action_id: args.action_id });
      }
      this.submitted.set(args.action_id, args);
      const target = this.seat(args.target_id);
      const cup = this.cups.find((item) => item.id === args.target_id);
      if (!target && !cup) return toolText({ accepted: false, reason_code: 'target_not_found' });
      if (target) {
        if (args.action === 'approach' && target.holderId && target.holderId !== 'entity/test') {
          return toolText({ accepted: false, reason_code: 'seat_in_use', target_id: target.id });
        }
        if (args.action === 'sit' && target.holderId && target.holderId !== 'entity/test') {
          return toolText({ accepted: false, reason_code: 'seat_in_use', target_id: target.id });
        }
        if (args.action === 'stand' && this.standFails) {
          return toolText({ accepted: false, reason_code: 'wrong_phase', target_id: target.id });
        }
        if (args.action === 'approach' && !target.holderId) {
          target.holderId = 'entity/test';
          this.approachedSeatId = target.id;
        }
        if (args.action === 'sit') {
          this.seatedOn = target.id;
          this.approachedSeatId = target.id;
          target.holderId = 'entity/test';
        }
        if (args.action === 'stand') {
          this.seatedOn = null;
          this.approachedSeatId = null;
          target.holderId = null;
        }
      }
      if (cup) {
        if (args.action === 'take' && cup.holderId && cup.holderId !== 'entity/test') {
          return toolText({ accepted: false, reason_code: 'dish_in_use', target_id: cup.id });
        }
        if (args.action === 'take') {
          this.heldItemId = cup.id;
          cup.holderId = 'entity/test';
        }
        if (args.action === 'put' && this.heldItemId === cup.id) {
          this.heldItemId = null;
          cup.holderId = null;
        }
      }
      if (args.action === 'approach') {
        this.lastWorldInteractPayload = {
          accepted: true,
          action_id: args.action_id,
          status: 'completed',
          result: { ok: true, target_id: args.target_id },
        };
        return toolText(this.lastWorldInteractPayload);
      }
      this.events.push({
        kind: 'action_done',
        action_id: args.action_id,
        ok: true,
        reason: null,
        target_id: args.target_id,
      });
      this.lastWorldInteractPayload = { accepted: true, action_id: args.action_id };
      return toolText(this.lastWorldInteractPayload);
    }
    throw new Error(`unexpected_tool:${name}`);
  }
}

function seatFixture(id, name, distance, holderId = null) {
  return { id, name, distance, holderId };
}

async function runSeatScenario(options) {
  const client = new FakeAio(options.client ?? options);
  let actionNumber = 0;
  const controller = createEmbodiedController({
    client,
    decide: diningSeatDecider,
    newActionId: () => {
      actionNumber += 1;
      return `embodied-${String(actionNumber).padStart(4, '0')}-0000-0000-000000000000`;
    },
    sleep: async () => {},
    pollIntervalMs: 0,
    receiptTimeoutMs: 20,
  });
  const outcome = await controller.runTask({ kind: 'seat' });
  return { client, outcome };
}

function submittedInteractions(client) {
  return client.calls.filter((call) => call.name === 'world_interact');
}

await check('interactable 统一别名并保留稳定 ID', () => {
  const item = normalizeInteractable({
    id: 'seat/right',
    kind: 'chair',
    dist: 2.5,
    availableActions: ['approach'],
    occupiedBy: 'human/1',
  });
  assert.deepEqual(item, {
    id: 'seat/right',
    kind: 'chair',
    name: 'seat/right',
    distance: 2.5,
    actions: ['approach'],
    occupancy_state: null,
    occupied: true,
    holder_id: 'human/1',
  });
  return true;
});

await check('住宅真实字段 distance_m/occupancy/current_seat/phase/held 映射', () => {
  const item = normalizeInteractable({
    id: 'seat:1',
    kind: 'seat',
    name: '右席',
    distance_m: 1.9,
    actions: ['approach', 'sit'],
    occupancy: 'reserved',
    occupied_by: 'p:guest',
  });
  const self = normalizeSelf({
    entity_id: 'a:aio:56',
    phase: 'seated',
    current_seat_id: 'seat:0',
    held_item_id: '0:cup',
    busy: true,
  });
  return item.distance === 1.9 && item.occupancy_state === 'reserved' && item.occupied
    && item.holder_id === 'p:guest'
    && self.current_seat_id === 'seat:0' && self.phase === 'seated'
    && self.held_item_id === '0:cup' && self.busy === true;
});

const first = await runSeatScenario({
  initialSeats: [
    seatFixture('seat/left', '左侧餐椅', 1.2),
    seatFixture('seat/right', '右侧餐椅', 1.9),
  ],
  receiptFailure: 1,
});
await check('场景一：空座按距离 approach 再 sit', first.outcome.status === 'done', JSON.stringify(first.outcome));
await check('场景一：只有左侧座位被坐', first.client.seatedOn === 'seat/left' && first.client.seat('seat/right').holderId === null);
await check('场景一：动作回执成功且 action_id 唯一', () => {
  const receipts = first.outcome.receipts;
  const ids = receipts.map((receipt) => receipt.action_id);
  return receipts.length === 2 && receipts.every((receipt) => receipt.ok) && new Set(ids).size === 2;
}, JSON.stringify(first.outcome));
await check('场景一：回执读取失败后重试成功', first.client.remainingReceiptFailures === 0 && first.client.eventReads >= 2);

const replan = await runSeatScenario({
  initialSeats: [
    seatFixture('seat/left', '左侧餐椅', 1.2, 'human/first'),
    seatFixture('seat/right', '右侧餐椅', 1.9),
  ],
});
await check('场景二：首选被占后改选另一把', replan.outcome.status === 'done' && replan.client.seatedOn === 'seat/right', JSON.stringify(replan.outcome));
await check('场景二：没有向已占座提交 sit', submittedInteractions(replan.client).every((call) => call.args.target_id !== 'seat/left'));

const wait = await runSeatScenario({
  client: {
    initialSeats: [
      seatFixture('seat/left', '左侧餐椅', 1.2),
      seatFixture('seat/right', '右侧餐椅', 1.9, 'human/early'),
    ],
    stealAfterFirstPoll: true,
  },
});
await check('场景三：接近中座位被抢且另一席也占则等待', wait.outcome.status === 'waiting', JSON.stringify(wait.outcome));
await check('场景三：不发 sit 并输出等候报告', () => {
  const sits = submittedInteractions(wait.client).filter((call) => call.args.action === 'sit');
  return sits.length === 0 && wait.outcome.decision.report.includes('两个座位都被占用') && wait.outcome.decision.wait_ms === 8000;
});

await check('AIO 消息映射为固定任务', () => {
  const seat = taskFromAioEvent({ eventId: 42, body: '帮我找个空位坐下' });
  const explicitSeat = taskFromAioEvent({ eventId: 43, body: '帮我找个座位坐下' });
  const cup = taskFromAioEvent({ seq: 43, body: '帮我端一下水杯' });
  const ignored = taskFromAioEvent({ body: '今天天气怎么样' });
  return seat?.kind === 'seat' && seat.source_event_id === 42
    && explicitSeat?.kind === 'seat' && explicitSeat.source_event_id === 43
    && cup?.kind === 'take-cup' && ignored === null;
});

await check('at-chair 不是完成态且默认决策继续 sit', () => {
  const atChair = {
    scene: 'residential-dining',
    self: normalizeSelf({ entity_id: 'a:aio:1', phase: 'at-chair', current_seat_id: 'seat/left' }),
    actorId: 'a:aio:1',
    interactables: [{ id: 'seat/left', kind: 'seat', actions: ['sit'] }],
    seats: [{ id: 'seat/left', kind: 'seat', actions: ['sit'] }],
    cups: [],
    dishes: [],
  };
  const decision = diningSeatDecider(atChair, { approached_seat_id: 'seat/left' });
  return atChair.self.phase === 'at-chair'
    && !taskSatisfied(atChair, {}, { kind: 'seat' })
    && decision.actions?.[0]?.action === 'sit'
    && decision.actions[0].target_id === 'seat/left';
});

await check('未绑定身体时不读取状态并返回 avatar_required', async () => {
  let callCount = 0;
  const unboundClient = {
    callTool: async (name, args) => {
      callCount += 1;
      assert.equal(name, 'world_enter');
      assert.equal(args.scene, 'residential-dining');
      return { json: { accepted: false, reason_code: 'avatar_required' }, isError: true };
    },
  };
  const controller = createEmbodiedController({ client: unboundClient, sleep: async () => {} });
  await assert.rejects(controller.runTask({ kind: 'seat' }), /avatar_required/u);
  return callCount === 1;
});

await check('真实模型模式与确定性 fixture 分离且不联网', () => {
  let networkCalls = 0;
  const decider = createOpenAiCompatibleDecider({
    apiKey: 'fixture-only',
    baseUrl: 'http://127.0.0.1:9/',
    model: 'fixture-model',
    fetchImpl: async () => {
      networkCalls += 1;
      throw new Error('fixture_should_not_call_model');
    },
  });
  return typeof decider === 'function' && networkCalls === 0;
});

const seatConflictClient = new FakeAio({
  initialSeats: [
    seatFixture('seat/left', '左侧餐椅', 1.1),
    seatFixture('seat/right', '右侧餐椅', 1.8),
  ],
});
const seatConflictController = createEmbodiedController({
  client: seatConflictClient,
  newActionId: (function makeIds() {
    let value = 0;
    return () => `embodied-seat-conflict-${String(++value).padStart(3, '0')}`;
  }()),
  sleep: async () => {},
  pollIntervalMs: 0,
});
const seatConflictOutcome = await seatConflictController.runTask({ kind: 'seat' }, async (perception, memory) => {
  if (!memory.approached_seat_id) {
    memory.approached_seat_id = 'seat/left';
    return { actions: [{ action: 'approach', target_id: 'seat/left' }] };
  }
  if (!memory.failed_seat_ids.includes('seat/right')) {
    seatConflictClient.seat('seat/right').holderId = 'human/late';
    return { actions: [{ action: 'approach', target_id: 'seat/right' }] };
  }
  return { actions: [{ action: 'sit', target_id: memory.approached_seat_id }] };
});
const seatConflictRejected = seatConflictOutcome.receipts?.find((receipt) => receipt.reason === 'seat_in_use');
const seatConflictFacts = {
  status: seatConflictOutcome.status,
  seatedOn: seatConflictClient.seatedOn,
  rejectedTarget: seatConflictRejected?.target_id || null,
};
await check('真实 seat_in_use 失败后重规划到另一席', () => {
  assert.deepEqual(
    [seatConflictOutcome.status, seatConflictClient.seatedOn, seatConflictRejected?.target_id],
    ['done', 'seat/left', 'seat/right'],
  );
  return true;
}, JSON.stringify(seatConflictFacts));

const dishConflictClient = new FakeAio({
  initialSeats: [seatFixture('seat/left', '左侧餐椅', 1.1, 'entity/test')],
  initialCups: [{ id: '0:cup', name: '左席水杯', distance: 0.7, holderId: 'p:guest' }],
  seatedOn: 'seat/left',
});
const dishConflictController = createEmbodiedController({
  client: dishConflictClient,
  newActionId: (function makeIds() {
    let value = 0;
    return () => `embodied-dish-conflict-${String(++value).padStart(3, '0')}`;
  }()),
  sleep: async () => {},
  pollIntervalMs: 0,
});
const dishConflictOutcome = await dishConflictController.runTask({ kind: 'take-cup' }, async (perception, memory) => {
  if (memory.conflict_item_id) return { report: '杯子已被真人先拿，不抢同一件。', wait_ms: 8000 };
  return { actions: [{ action: 'take', target_id: '0:cup' }] };
});
await check('真实 dish_in_use 时报告等候且不转移杯子', () => {
  const rejected = dishConflictOutcome.receipts.find((receipt) => receipt.reason === 'dish_in_use');
  return dishConflictOutcome.status === 'waiting' && dishConflictClient.heldItemId === null && rejected?.target_id === '0:cup';
}, JSON.stringify(dishConflictOutcome));

const phaseConflictClient = new FakeAio({
  initialSeats: [seatFixture('seat/left', '左侧餐椅', 1.1, 'entity/test')],
  seatedOn: 'seat/left',
});
phaseConflictClient.standFails = true;
const phaseConflictController = createEmbodiedController({
  client: phaseConflictClient,
  newActionId: (function makeIds() {
    let value = 0;
    return () => `embodied-phase-conflict-${String(++value).padStart(3, '0')}`;
  }()),
  sleep: async () => {},
  pollIntervalMs: 0,
});
const phaseConflictOutcome = await phaseConflictController.runTask({ kind: 'stand' }, async (perception, memory) => {
  if (memory.last_receipt && memory.last_receipt.ok === false) return { report: '当前动作阶段不能起身。' };
  return { actions: [{ action: 'stand', target_id: perception.self.current_seat_id }] };
});
const phaseConflictRejected = phaseConflictOutcome.receipts?.find((receipt) => receipt.reason === 'wrong_phase');
const phaseConflictFacts = {
  status: phaseConflictOutcome.status,
  seatedOn: phaseConflictClient.seatedOn,
  rejectedTarget: phaseConflictRejected?.target_id || null,
};
await check('真实 wrong_phase 时报告且不重复起身', () => {
  assert.deepEqual(
    [phaseConflictOutcome.status, phaseConflictClient.seatedOn, phaseConflictRejected?.target_id],
    ['reported', 'seat/left', 'seat/left'],
  );
  return true;
}, JSON.stringify(phaseConflictFacts));

const deadlineClient = new FakeAio({ initialSeats: [seatFixture('seat/left', '左侧餐椅', 1.1)] });
let deadlineNow = 0;
const deadlineController = createEmbodiedController({
  client: deadlineClient,
  clock: () => deadlineNow,
  sleep: async (ms) => { deadlineNow += ms; },
  pollIntervalMs: 180,
  receiptTimeoutMs: 1000,
});
await deadlineController.enterWorld();
deadlineClient.alwaysRateLimited = true;
await assert.rejects(deadlineController.interact('sit', 'seat/left'), /receipt_timeout/u);
await check('事件回执按总 deadline 和限流退避，不用固定 4×200ms', () => deadlineClient.eventReads === 3 && deadlineNow === 1000);

await check('注入模型可用 stand/take-cup/put-cup 并保留 baseURL /v1', async () => {
  const perception = {
    self: { current_seat_id: 'seat:left', held_item_id: '0:cup' },
    interactables: [
      { id: 'seat:left', kind: 'seat', actions: ['stand'] },
      { id: '0:cup', kind: 'cup', actions: ['put'] },
    ],
    cups: [{ id: '1:cup', kind: 'cup', actions: ['take'] }],
    dishes: [],
  };
  const stand = createFixtureTaskDecider({ kind: 'stand' })(perception, {});
  const take = createFixtureTaskDecider({ kind: 'take-cup' })({
    ...perception,
    self: { ...perception.self, held_item_id: null },
  }, {});
  const put = createFixtureTaskDecider({ kind: 'put-cup' })(perception, {});

  let endpoint = null;
  const model = createOpenAiCompatibleDecider({
    apiKey: 'fixture-only',
    baseUrl: 'https://model.example/v1',
    model: 'fixture-model',
    fetchImpl: async (url, request) => {
      endpoint = String(url);
      assert.equal(String(url), 'https://model.example/v1/chat/completions');
      assert.equal(request.headers.authorization, 'Bearer fixture-only');
      const content = JSON.stringify({ action: { action: 'approach', target_id: 'seat:left' } });
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
    },
  });
  const modelDecision = await model({
    self: {},
    interactables: [{ id: 'seat:left', kind: 'seat', actions: ['approach', 'sit'] }],
    seats: [{ id: 'seat:left', kind: 'seat', actions: ['approach', 'sit'] }],
    cups: [],
    dishes: [],
  }, {}, {});
  return stand.actions[0].action === 'stand' && take.actions[0].target_id === '1:cup'
    && put.actions[0].target_id === '0:cup' && endpoint === 'https://model.example/v1/chat/completions'
    && modelDecision.action.target_id === 'seat:left';
});

const triggerEvents = [
  { event_id: 110, conversation_id: 12, sender_id: 34, sender_type: 'agent', body: '坐下', mentions: [56], may_reply: true },
  { event_id: 111, conversation_id: 12, sender_id: 99, sender_type: 'user', body: '帮我坐下', mentions: [56], may_reply: true },
  { event_id: 112, conversation_id: 12, sender_id: 34, sender_type: 'user', body: '帮我坐下', mentions: [], may_reply: true },
  { event_id: 113, conversation_id: 12, sender_id: 34, sender_type: 'user', body: '帮我坐下', mentions: [56], may_reply: false },
  { event_id: 114, conversation_id: 12, sender_id: 34, sender_type: 'user', body: '随便聊聊', mentions: [56], may_reply: true },
  { event_id: 115, conversation_id: 12, sender_id: 34, sender_type: 'user', body: '帮我找个座位坐下', mentions: [56], may_reply: true },
];
const triggerClient = {
  callTool: async (name, args) => {
    assert.equal(name, 'whats_new');
    assert.equal(args.detail, true);
    assert.equal(args.conversation_ids?.[0], 12);
    assert.ok(!('ack_seq' in args), 'trigger reads must use an explicit client cursor');
    assert.ok(Number.isSafeInteger(args.since_seq));
    return { json: { events: triggerEvents.filter((event) => event.event_id > args.since_seq), next_seq: 120, has_more: false }, isError: false };
  },
};
const firstTrigger = await receiveAioTriggerTask({
  client: triggerClient,
  conversationId: 12,
  senderId: 34,
  agentId: 56,
  cursor: 109,
});
const secondTrigger = await receiveAioTriggerTask({
  client: triggerClient,
  conversationId: 12,
  senderId: 34,
  agentId: 56,
  cursor: firstTrigger.cursor,
  processedEventIds: firstTrigger.processed_event_ids,
});
await check('正式 whats_new 只接指定真人 @ 指定 Agent 的新任务', () => {
  const selected = firstTrigger.task;
  return selected?.kind === 'seat' && selected.source_event_id === 115
    && selected.dedup_key === 'aio:12:115' && firstTrigger.cursor === 115
    && firstTrigger.ignored.some((item) => item.reason === 'sender_not_specified_human')
    && firstTrigger.ignored.some((item) => item.reason === 'agent_not_mentioned')
    && firstTrigger.ignored.some((item) => item.reason === 'aio_reply_gate_closed');
});
await check('触发游标推进且 processed event 防重复', () => secondTrigger.task === null && secondTrigger.cursor === 120
  && firstTrigger.processed_event_ids.includes('115') && secondTrigger.processed_event_ids.includes('115'));

console.log(`verify-embodied-controller: ${passed}/${passed} PASS`);
