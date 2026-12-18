import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createDiningSharedGateway } from '../../world/scripts/dining-shared-room.mjs';

const scene = 'residential-dining';
const agentId = '101';
const enter = { agentId, name: 'DeepSeek', avatar_id: 'deepseek-quiet' };
const seat = { agentId, action_id: 'seat', action: 'approach', target_id: 'seat:0' };
const guestIntent = { t: 'guest_action', id: 'seat', action: 'sit', target: 0 };
const actionResult = { t: 'action_result', agentId, action_id: seat.action_id, ok: false, reason: 'seat_in_use' };
const checkpoint = { binding: { agentId }, seats: [null, 'resident'], hands: { resident: '1:cup' } };

function harness(t) {
  const gateway = createDiningSharedGateway();
  t.after(() => gateway.close());
  return gateway;
}

function open(gateway, { scope = { agentId }, clientId = randomUUID(), runtimeId = randomUUID(), hello = true } = {}) {
  const frames = [];
  const socket = {
    alive: true, bufferedAmount: 0, lastSeenAt: Date.now(), closeCode: null,
    send(frame) {
      if (!this.alive) return false;
      frames.push(frame);
      if (frame.t === 'cmd' && frame.op !== 'interact' && frame.op !== 'say') {
        queueMicrotask(() => receive({ t: 'ack', id: frame.id, ok: true, data: { entity_id: `a:aio:${frame.args.agentId}` } }));
      }
      return true;
    },
    close(code = 1000) {
      if (!this.alive) return;
      this.closeCode = code;
      this.alive = false;
      this.onClose?.();
    },
  };
  const receive = (frame) => socket.onText?.(typeof frame === 'string' ? frame : JSON.stringify(frame));
  const roomHello = { t: 'room_hello', proto: 2, clientId, runtimeId };
  const hostHello = { t: 'hello', proto: 1, world: scene, instance: runtimeId };
  const all = (type) => frames.filter((frame) => frame.t === type);
  const last = (type) => all(type).at(-1);
  gateway.connect(socket, scope);
  if (hello) {
    receive(roomHello);
    if (last('room_ready')?.role === 'host') receive(hostHello);
  }
  return { socket, receive, roomHello, hostHello, all, last, clientId, runtimeId,
    get ready() { return last('room_ready'); }, close: () => socket.close() };
}

function resume(gateway, page, runtimeId = page.runtimeId) {
  const token = page.ready.resume;
  return open(gateway, { clientId: page.clientId, runtimeId,
    scope: { ...gateway.authorizeResume(token), resume: token } });
}

function guestResult(host, id, ok = true) {
  host.receive({ t: 'guest_result', id, ok });
}

test('scoped authorization, malformed messages, duplicate hello and room isolation', async (t) => {
  const gateway = harness(t);
  assert.equal(open(gateway, { scope: {} }).socket.closeCode, 1008);
  assert.equal(open(gateway, { scope: { agentId, resume: 'legacy-token' } }).socket.closeCode, 1008);
  assert.equal(gateway.hasRoom(agentId), false);
  const malformed = open(gateway, { hello: false });
  malformed.receive('{bad json');
  malformed.receive({ ...malformed.roomHello, proto: 1 });
  assert.equal(malformed.socket.closeCode, 1008);
  assert.equal(gateway.hasRoom(agentId), false);

  const host = open(gateway);
  const guest = open(gateway);
  assert.equal(host.ready.role, 'host');
  assert.equal(guest.ready.role, 'guest');
  assert.equal(host.ready.roomId, guest.ready.roomId);
  assert.notEqual(host.ready.resume, guest.ready.resume);
  assert.deepEqual(gateway.authorizeResume(host.ready.resume), { agentId });
  assert.equal(open(gateway).socket.closeCode, 1008);
  const stolen = { agentId, resume: host.ready.resume };
  assert.equal(open(gateway, { scope: stolen }).socket.closeCode, 1008);
  assert.equal(open(gateway, { scope: { ...stolen, agentId: '102' } }).socket.closeCode, 1008);
  for (let i = 0; i < 20; i += 1) {
    host.receive(host.roomHello);
    host.receive(host.hostHello);
    guest.receive(guest.roomHello);
  }
  assert.equal(host.all('room_ready').length, 1);
  assert.equal(host.all('ready').length, 1);
  assert.equal(host.all('guest_presence').length, 2);
  assert.equal(guest.all('room_ready').length, 1);
  guest.receive({ t: 'room_checkpoint', checkpoint: { forged: true } });
  guest.receive({ t: 'room_view', view: { forged: true } });
  host.receive(guestIntent);
  guest.receive({ ...guestIntent, action: 'take', target: '3:cup' });
  assert.equal(host.all('guest_action').length, 0);

  assert.equal((await gateway.handle('enter', enter)).ok, true);
  assert.equal((await gateway.handle('enter', { ...enter, agentId: '102' })).reason, 'world_unavailable');
  const other = open(gateway, { scope: { agentId: '102' } });
  assert.notEqual(other.ready.roomId, host.ready.roomId);
  assert.equal(other.ready.checkpoint, null);
  assert.equal(guest.last('room_view'), undefined);
  assert.equal((await gateway.handle('state', { agentId: '102' })).reason, 'not_in_world');
  assert.deepEqual((await gateway.handle('state', { agentId })).data,
    { entity_id: 'a:aio:101', room_id: host.ready.roomId, role: 'host' });
});

test('concurrent RPC and guest seat preemption preserve disjoint action histories', async (t) => {
  const gateway = harness(t);
  const host = open(gateway);
  const guest = open(gateway);
  const joins = await Promise.all([gateway.handle('enter', enter), gateway.handle('enter', enter)]);
  assert.ok(joins.every((result) => result.ok));
  assert.equal(host.all('cmd').filter(({ op }) => op === 'enter').length, 1);
  const issued = gateway.handle('interact', seat);
  guest.receive({ ...guestIntent, agentId: '102', role: 'resident' });
  const forwarded = host.last('guest_action');
  assert.deepEqual(forwarded, guestIntent);
  assert.equal((await issued).data.status, 'accepted');
  assert.equal((await gateway.handle('interact', { ...seat, action_id: 'other-seat' })).reason, 'busy');
  guest.receive(guestIntent);
  guestResult(guest, forwarded.id);
  host.receive({ ...actionResult, agentId: '102' });
  assert.equal(host.all('action_receipt').length, 0);
  assert.equal(guest.all('guest_result').length, 0);
  assert.equal(host.all('guest_action').length, 1);

  guestResult(host, forwarded.id);
  host.receive(actionResult);
  host.receive({ ...actionResult, ok: true });
  guestResult(host, forwarded.id, false);
  guest.receive(guestIntent);
  assert.deepEqual(guest.all('guest_result'), [1, 2].map(() => ({ t: 'guest_result', id: 'seat', ok: true })));
  assert.equal((await gateway.handle('interact', seat)).data.result.reason, 'seat_in_use');
  assert.equal((await gateway.handle('events', { agentId })).data.events.length, 1);
  assert.equal(host.all('cmd').filter(({ op }) => op === 'interact').length, 1);
  guest.receive({ ...guestIntent, target: 1 });
  assert.equal(guest.socket.closeCode, 1008);
  assert.equal(host.all('guest_action').length, 1);
});

test('network reconnect recovers both roles and late results without reissuing actions', async (t) => {
  const gateway = harness(t);
  let host = open(gateway);
  let guest = open(gateway);
  await gateway.handle('enter', enter);
  await gateway.handle('interact', seat);
  guest.receive(guestIntent);
  const pendingGuest = host.last('guest_action');
  host.receive({ t: 'room_checkpoint', checkpoint });
  const view = { seats: ['guest', 'resident'], cup: '1:cup' };
  host.receive({ t: 'room_view', view });
  const pendingSay = gateway.handle('say', { agentId, text: 'hello' });
  guest.close();
  assert.equal(host.last('guest_presence').present, true);
  host.close();
  assert.equal((await pendingSay).reason, 'world_unavailable');
  host = resume(gateway, host);
  assert.deepEqual(host.ready.checkpoint, checkpoint);
  assert.equal(host.last('guest_presence').present, true);
  host.receive(actionResult);
  guestResult(host, pendingGuest.id);
  guest = resume(gateway, guest);
  assert.deepEqual(guest.ready.view, view);
  assert.equal(guest.ready.checkpoint, null);
  guest.receive(guestIntent);
  assert.deepEqual(guest.last('guest_result'), { t: 'guest_result', id: guestIntent.id, ok: true });
  assert.equal(host.all('guest_action').length, 0);
  assert.equal(host.all('cmd').length, 0);
  assert.equal((await gateway.handle('interact', seat)).data.result.reason, 'seat_in_use');
});

test('refreshed runtimes preserve joined reads, checkpoint and separate completed from interrupted receipts', async (t) => {
  const gateway = harness(t);
  const oldHost = open(gateway);
  const oldGuest = open(gateway);
  await gateway.handle('enter', enter);
  await gateway.handle('interact', seat);
  oldHost.receive(actionResult);
  oldGuest.receive(guestIntent);
  const done = oldHost.last('guest_action');
  guestResult(oldHost, done.id);
  const nextSeat = { ...seat, action_id: 'next-seat', target_id: 'seat:1' };
  const nextGuest = { ...guestIntent, id: 'next-guest', target: 1 };
  await gateway.handle('interact', nextSeat);
  oldGuest.receive(nextGuest);
  const interrupted = oldHost.last('guest_action');
  oldHost.receive({ t: 'room_checkpoint', checkpoint });
  const host = resume(gateway, oldHost, randomUUID());
  const guest = resume(gateway, oldGuest, randomUUID());
  assert.equal(oldHost.socket.closeCode, 1001);
  assert.equal(oldGuest.socket.closeCode, 1001);
  assert.equal(resume(gateway, oldHost).socket.closeCode, 1008);
  assert.equal(resume(gateway, oldGuest).socket.closeCode, 1008);
  assert.deepEqual(host.ready.checkpoint, checkpoint);
  assert.equal((await gateway.handle('state', { agentId })).ok, true);
  assert.equal((await gateway.handle('interact', seat)).data.result.reason, 'seat_in_use');
  assert.equal((await gateway.handle('interact', nextSeat)).data.result.reason, 'scene_restarted');
  oldHost.receive({ ...actionResult, action_id: nextSeat.action_id, ok: true });
  guestResult(host, interrupted.id);
  assert.deepEqual((await gateway.handle('events', { agentId })).data.events.map(({ reason }) => reason),
    ['seat_in_use', 'scene_restarted']);
  guest.receive(guestIntent);
  assert.equal(guest.last('guest_result').ok, true);
  guest.receive(nextGuest);
  assert.equal(guest.last('guest_result').reason, 'scene_restarted');
  assert.equal(host.all('guest_action').length, 0);
  assert.equal(host.all('cmd').filter(({ op }) => op === 'interact' || op === 'enter').length, 0);
  assert.equal((await gateway.handle('leave', { agentId })).ok, true);
  const left = resume(gateway, host, randomUUID());
  assert.equal(left.ready.role, 'host');
  assert.equal((await gateway.handle('state', { agentId })).reason, 'not_in_world');
  assert.equal((await gateway.handle('events', { agentId })).data.events.length, 2);
});

test('slow guest gets the latest view once writable and keeps terminal results', async (t) => {
  const gateway = harness(t);
  const host = open(gateway);
  const guest = open(gateway);
  guest.socket.bufferedAmount = 1024 * 1024;
  host.receive({ t: 'room_view', view: { step: 1 } });
  guest.receive(guestIntent);
  guestResult(host, host.last('guest_action').id);
  host.receive({ t: 'room_view', view: { step: 2, terminal: true } });
  assert.equal(guest.all('room_view').length, 0);
  assert.equal(guest.last('guest_result').ok, true);
  guest.socket.bufferedAmount = 0;
  gateway.heartbeat(Date.now(), 60_000);
  assert.deepEqual(guest.last('room_view').view, { step: 2, terminal: true });
  host.receive({ t: 'room_view', view: { step: 3 } });
  assert.deepEqual(guest.all('room_view').map(({ view }) => view.step), [2, 3]);
});

test('fresh guest preserves seat, held cup, completed and pending actions while rotating resume', (t) => {
  const gateway = harness(t);
  const host = open(gateway);
  const oldGuest = open(gateway);
  oldGuest.receive(guestIntent);
  guestResult(host, guestIntent.id);
  const view = { seats: ['guest', null], hands: { guest: '0:cup' } };
  host.receive({ t: 'room_view', view });
  const pending = { t: 'guest_action', id: 'return-cup', action: 'place', target: '0:cup' };
  oldGuest.receive(pending);
  const oldResume = oldGuest.ready.resume;
  const upgradeInFlight = open(gateway, { scope: { agentId, resume: oldResume }, clientId: oldGuest.clientId, hello: false });
  oldGuest.close();
  const guest = open(gateway);
  assert.equal(guest.ready.role, 'guest');
  assert.equal(guest.ready.roomId, host.ready.roomId);
  assert.deepEqual(guest.ready.view, view);
  assert.notEqual(guest.ready.resume, oldResume);
  assert.equal(gateway.authorizeResume(oldResume), null);
  upgradeInFlight.receive(upgradeInFlight.roomHello);
  assert.equal(upgradeInFlight.socket.closeCode, 1008);
  assert.deepEqual(host.all('guest_action'), [guestIntent, pending]);
  guest.receive(guestIntent);
  assert.deepEqual(guest.last('guest_result'), { t: 'guest_result', id: guestIntent.id, ok: true });
  guest.receive(pending);
  assert.equal(guest.last('guest_result').id, guestIntent.id);
  guestResult(oldGuest, pending.id, false);
  guestResult(host, pending.id);
  assert.deepEqual(guest.last('guest_result'), { t: 'guest_result', id: pending.id, ok: true });
  assert.deepEqual(host.all('guest_action'), [guestIntent, pending]);
  const leave = { t: 'guest_action', id: 'explicit-leave', action: 'leave', target: null };
  guest.receive(leave);
  assert.deepEqual(host.last('guest_action'), leave);
  assert.equal(host.socket.alive, true);
  assert.equal(open(gateway).socket.closeCode, 1008);
});

test('fresh host recovery replaces the offline host and keeps the connected guest', async (t) => {
  const gateway = harness(t);
  const oldHost = open(gateway);
  const guest = open(gateway);
  await gateway.handle('enter', enter);
  oldHost.receive({ t: 'room_checkpoint', checkpoint });
  oldHost.close();
  const host = open(gateway);
  assert.equal(host.ready.role, 'host');
  assert.deepEqual(host.ready.checkpoint, checkpoint);
  assert.equal(gateway.authorizeResume(oldHost.ready.resume), null);
  assert.equal(guest.socket.alive, true);
  assert.equal(host.last('guest_presence').present, true);
  assert.equal((await gateway.handle('state', { agentId })).ok, true);
  assert.equal(host.all('guest_action').length, 0);

  host.close();
  guest.close();
  const sameLabelGuest = open(gateway, { clientId: guest.clientId });
  assert.equal(sameLabelGuest.ready.role, 'guest');
  assert.equal(gateway.authorizeResume(guest.ready.resume), null);
  assert.equal(gateway.authorizeResume(host.ready.resume).agentId, agentId);
  const resumedHost = resume(gateway, host);
  assert.equal(resumedHost.ready.role, 'host');
  assert.equal(resumedHost.all('guest_action').length, 0);
});

test('guest action timeout is terminal across a fresh connection', (t) => {
  const gateway = harness(t);
  const host = open(gateway);
  const oldGuest = open(gateway);
  oldGuest.receive(guestIntent);
  oldGuest.close();
  const guest = open(gateway);
  gateway.heartbeat(Date.now() + 46_000, 60_000);
  guestResult(host, guestIntent.id);
  guest.receive(guestIntent);
  assert.deepEqual(guest.all('guest_result').map(({ reason }) => reason),
    ['action_outcome_unknown', 'action_outcome_unknown']);
  assert.deepEqual(host.all('guest_action'), [guestIntent]);
});

test('room capacity recovers after both sides are offline for 30 minutes', (t) => {
  const gateway = harness(t);
  const vacant = open(gateway);
  const vacantGuest = open(gateway);
  const pendingResume = open(gateway, { scope: { agentId, resume: vacant.ready.resume }, clientId: vacant.clientId, hello: false });
  for (let id = 1000; id < 1127; id += 1) open(gateway, { scope: { agentId: String(id) } });
  const oneSide = open(gateway, { scope: { agentId: '1000' } });
  oneSide.close();
  assert.equal(open(gateway, { scope: { agentId: '1200' } }).socket.closeCode, 1013);
  vacant.close();
  vacantGuest.close();
  const now = Date.now();
  gateway.heartbeat(now + 29 * 60_000, 60 * 60_000);
  assert.equal(gateway.hasRoom(agentId), true);
  assert.equal(gateway.authorizeResume(vacantGuest.ready.resume).agentId, agentId);
  gateway.heartbeat(now + 30 * 60_000, 60 * 60_000);
  assert.equal(gateway.hasRoom(agentId), false);
  assert.equal(gateway.hasRoom('1000'), true);
  assert.equal(gateway.authorizeResume(oneSide.ready.resume).agentId, '1000');
  assert.equal(gateway.authorizeResume(vacant.ready.resume), null);
  assert.equal(gateway.authorizeResume(vacantGuest.ready.resume), null);
  assert.equal(pendingResume.socket.closeCode, 1001);
  assert.equal(open(gateway, { scope: { agentId: '1200' } }).ready.role, 'host');
});
