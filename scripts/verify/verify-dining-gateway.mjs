import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDiningGateway } from '../../world/scripts/dining-agent-gateway.mjs';
import { signDiningHost, verifyDiningHost } from '../../world/scripts/dining-host-ticket.mjs';
import { diningRoomUrl } from '../../src/world/dining-room-ticket.mjs';

function link(gateway, instance, onCommand, allowedAgentId) {
  const frames = [];
  const socket = {
    alive: true,
    send(frame) {
      frames.push(frame);
      if (frame.t === 'cmd' && frame.op !== 'interact') {
        queueMicrotask(() => onCommand(frame, receive));
      }
      return true;
    },
    close() {
      socket.alive = false;
      socket.onClose();
    },
  };
  function receive(frame) {
    socket.onText?.(JSON.stringify(frame));
  }
  gateway.connect(socket, allowedAgentId);
  receive({ t: 'hello', proto: 1, world: 'residential-dining', instance });
  return { frames, receive, close: () => socket.close() };
}

const gateway = createDiningGateway();
const agentId = '101';
const other = '102';
const instance = randomUUID();
const enter = { agentId, name: 'DeepSeek', avatar_id: 'deepseek-quiet' };
const seated = { agentId, action_id: 'task-seat', action: 'sit', target_id: 'seat:left' };
const baseAck = { ok: true, data: { entity_id: 'a:aio:' + agentId, avatar_id: 'deepseek-quiet', avatar_ready: true } };
const actionFrame = { t: 'action_result', agentId, action_id: seated.action_id, ok: true,
  data: { occupied_by: baseAck.data.entity_id } };

function respond(frame, receive) {
  receive({ t: 'ack', id: frame.id, ...baseAck });
}

assert.deepEqual(await gateway.handle('enter', enter), { ok: false, reason: 'world_unavailable' });
assert.deepEqual(await gateway.handle('enter', { ...enter, avatar_id: 'unregistered' }), { ok: false, reason: 'avatar_required' });
const secret = 'test-only-dining-host-' + randomUUID();
const ticket = signDiningHost(secret, agentId, 1000);
assert.equal(verifyDiningHost(secret, ticket, 1000).agentId, agentId);
assert.equal(verifyDiningHost(secret, ticket + 'A', 1000), null);
assert.equal(verifyDiningHost(secret + '-wrong', ticket, 1000), null);
assert.equal(verifyDiningHost(secret, ticket, 1180), null);
assert.equal(verifyDiningHost(secret, ticket, 1000).shared, undefined);
const sharedTicket = signDiningHost(secret, agentId, 1000, { shared: true });
assert.equal(verifyDiningHost(secret, sharedTicket, 1000).shared, true);
assert.equal(verifyDiningHost(secret, sharedTicket, 1180), null);
process.env.WORLD_DINING_URL = 'http://127.0.0.1:5200/index.html';
process.env.WORLD_DINING_PUBLIC_GATEWAY_URL = 'http://127.0.0.1:3100';
process.env.WORLD_DINING_HOST_SECRET = secret;
const { url: signedUrl } = diningRoomUrl(agentId);
const productUrl = new URL(signedUrl);
assert.equal(productUrl.searchParams.get('shared'), '1');
assert.equal(productUrl.searchParams.get('bridge'), 'http://127.0.0.1:3100');
assert.equal(productUrl.searchParams.has('bridgeToken'), false);
const productClaim = verifyDiningHost(secret, new URLSearchParams(productUrl.hash.slice(1)).get('bridgeToken'));
assert.equal(productClaim.shared, true);
assert.equal(productClaim.agentId, agentId);
let page = link(gateway, instance, respond, verifyDiningHost(secret, ticket, 1000).agentId);
assert.equal(page.frames[0]?.t, 'ready');
assert.deepEqual(await gateway.handle('enter', { ...enter, agentId: other }), { ok: false, reason: 'not_in_world' });
const [join, retryJoin] = await Promise.all([gateway.handle('enter', enter), gateway.handle('enter', enter)]);
assert.deepEqual(join, baseAck);
assert.deepEqual(retryJoin, join);
assert.equal(page.frames.filter(({ op }) => op === 'enter').length, 1);

assert.equal((await gateway.handle('interact', seated)).data.status, 'accepted');
assert.equal((await gateway.handle('interact', seated)).data.status, 'accepted');
assert.deepEqual(await gateway.handle('interact', { ...seated, target_id: 'seat:right' }), { ok: false, reason: 'action_id_conflict' });
assert.deepEqual(await gateway.handle('interact', { ...seated, action_id: 'another-id' }), { ok: false, reason: 'busy' });
assert.deepEqual(await gateway.handle('interact', { ...seated, agentId: other }), { ok: false, reason: 'not_in_world' });
assert.equal(page.frames.filter(({ op }) => op === 'interact').length, 1);

page.close();
page = link(gateway, instance, respond);
page.receive(actionFrame);
page.receive(actionFrame);
assert.equal(page.frames.filter(({ t }) => t === 'action_receipt').length, 2);
assert.equal((await gateway.handle('interact', seated)).data.result.ok, true);
const history = (await gateway.handle('events', { agentId, since: 0 })).data;
assert.equal(history.events.length, 1);
assert.equal(history.events[0].action_id, 'task-seat');
assert.equal((await gateway.handle('events', { agentId, since: history.next_since })).data.events.length, 0);
assert.deepEqual(await gateway.handle('events', { agentId: other }), { ok: false, reason: 'not_in_world' });

const take = { agentId, action_id: 'task-cup', action: 'take', target_id: 'cup:left' };
assert.equal((await gateway.handle('interact', take)).data.status, 'accepted');
page.close();
page = link(gateway, randomUUID(), respond);
assert.equal((await gateway.handle('events', { agentId, since: history.next_since })).data.events[0].reason, 'scene_restarted');
assert.equal((await gateway.handle('enter', enter)).data.entity_id, join.data.entity_id);
assert.equal((await gateway.handle('interact', seated)).data.status, 'completed');
assert.equal((await gateway.handle('interact', take)).data.result.reason, 'scene_restarted');
assert.equal(page.frames.filter(({ op }) => op === 'interact').length, 0);
assert.equal((await gateway.handle('leave', { agentId })).ok, true);
assert.deepEqual(await gateway.handle('state', { agentId }), { ok: false, reason: 'not_in_world' });
page.close();
console.log('PASS 住宅网关：身份隔离、并发进场、交互去重、回执重传、场景刷新拒绝重放');
