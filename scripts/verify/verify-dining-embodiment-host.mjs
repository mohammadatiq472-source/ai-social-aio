import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const entry = process.argv[2];
if (!entry) throw new Error('Usage: node scripts/verify/verify-dining-embodiment-host.mjs <directory built with --embodied-dining>');
const pagePath = join(resolve(entry), 'index.html');
const requireWorld = createRequire(new URL('../../world/package.json', import.meta.url));
const { chromium } = requireWorld('playwright');
const browser = await chromium.launch({ channel: 'chrome', args: ['--use-angle=d3d11'] });
const identity = { agentId: '42', name: '验收住客', avatar_id: 'deepseek-quiet' };
const pageErrors = [];
const networkRequests = [];
const context = await browser.newContext({ offline: true, viewport: { width: 1280, height: 850 } });
const page = await context.newPage();
page.on('pageerror', (error) => pageErrors.push(error.message));
page.on('request', (request) => {
  if (/^https?:/.test(request.url())) networkRequests.push(request.url());
});
page.on('websocket', (socket) => networkRequests.push(socket.url()));
page.setDefaultTimeout(25_000);

const call = (op, args = {}) => page.evaluate(([op, args]) => window.__aioEmbodiedDining[op](args), [op, { ...identity, ...args }]);
const act = (action_id, action, target_id) => call('interact', { action_id, action, target_id });
const room = () => call('state').then(({ data }) => data);
const item = (state, id) => state.interactables.find((candidate) => candidate.id === id);
const objects = () => page.evaluate(() => window.diningRehearsal.objects());
const avatar = () => page.evaluate(() => window.diningRehearsal.avatar('resident'));
const events = () => page.evaluate(() => window.diningRehearsal.events());
const observe = () => page.evaluate(() => window.embodiedAgentV1.snapshot());
const deny = (reason) => ({ ok: false, reason });

async function open(path) {
  await page.goto(pathToFileURL(path).href);
  await page.locator('#stage[data-ready=true]').waitFor({ timeout: 90_000 });
  assert.equal(await page.evaluate(() => window.diningRehearsal.connected()), false);
}

async function guestAction(id) {
  await page.locator(`#do-${id}`).click();
  await page.waitForFunction(() => !window.diningRehearsal.busy('guest'));
}

try {
  await open(pagePath);
  const offlineAvatar = await avatar();
  assert.equal(offlineAvatar.visible, true);
  assert.deepEqual(await call('state'), deny('not_in_world'));
  const entry = await call('enter');
  assert.equal(entry.ok, true);
  assert.equal(entry.data.entity_id, 'a:aio:42');
  assert.equal(entry.data.avatar_id, 'deepseek-quiet');
  assert.equal(entry.data.avatar_ready, true);
  assert.equal(entry.data.self.name, identity.name);
  assert.deepEqual(await call('enter'), entry);
  assert.deepEqual(await call('enter', { agentId: '43' }), deny('room_full'));
  assert.deepEqual(await call('enter', { avatar_id: 'whale-girl' }), deny('avatar_conflict'));
  assert.equal((await avatar()).id, offlineAvatar.id);
  const raw = await page.evaluate((entityId) => {
    const { root, vrm, scene, renderer } = window.embodiedAgentV1.inspect(entityId);
    return { root: root.uuid, inScene: scene.getObjectByProperty('uuid', root.uuid) === root,
      actualVrm: vrm?.scene === root && Boolean(vrm.humanoid.getNormalizedBoneNode('hips')),
      renderedFrames: renderer.info.render.frame };
  }, entry.data.entity_id);
  assert.equal(raw.root, offlineAvatar.id);
  assert.equal(raw.inScene, true);
  assert.ok(raw.renderedFrames > 0);
  assert.equal(await page.locator('#do-left').isDisabled(), true);
  assert.deepEqual(await act('too-far', 'take', '1:cup'), deny('wrong_phase'));
  assert.deepEqual(await act('invalid', 'approach', 'seat:9'), deny('invalid_target'));
  assert.deepEqual(await call('say', { text: '两位都看得到这句话。' }), { ok: true, data: { entity_id: 'a:aio:42' } });
  await page.locator('#resident-speech').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#resident-speech').textContent(), '两位都看得到这句话。');
  console.log('PASS identity, same quiet VRM instance, scope of local controls, presence and rendered speech');

  await page.locator('#guest').click();
  await page.locator('#guest[aria-pressed=true]').waitFor({ timeout: 90_000 });
  const proposal = item(await room(), 'seat:0');
  assert.equal(proposal.occupancy, 'free');
  assert.deepEqual(proposal.actions, ['approach']);
  await page.evaluate((identity) => {
    window.diningRaceOutcome = window.__aioEmbodiedDining.interact({
      ...identity, action_id: 'plan-race-left', action: 'approach', target_id: 'seat:0',
    });
  }, identity);
  await page.waitForFunction((start) => {
    const { x, z } = window.diningRehearsal.pose('resident');
    return Math.hypot(x - start[0], z - start[2]) >= .1 && window.diningRehearsal.busy('resident');
  }, entry.data.self.position);
  assert.equal(item(await room(), proposal.id).occupancy, 'free');
  await page.locator('[data-seat-id="seat:0"]').click();
  const racedState = await room();
  assert.equal(racedState.people[0].current_seat_id, proposal.id);
  assert.notEqual(racedState.people[0].phase, 'seated');
  assert.equal(item(racedState, proposal.id).occupancy, 'reserved');
  const raceDenial = await page.evaluate(() => window.diningRaceOutcome);
  assert.deepEqual(raceDenial, deny('seat_in_use'));
  const afterRace = await room();
  assert.equal(afterRace.self.phase, 'standing');
  assert.equal(afterRace.self.current_seat_id, null);
  assert.ok(item(afterRace, proposal.id).distance_m >= .35);
  assert.deepEqual(await act('plan-race-left', 'approach', proposal.id), raceDenial);
  console.log(`PASS plan race: ${proposal.id} free at decision and after remote began walking → guest reservation → ${raceDenial.reason} at approach boundary before guest sit`);
  await page.waitForFunction(() => !window.diningRehearsal.busy('guest'));
  await guestAction('sit');
  await guestAction('cup');
  const guestState = await room();
  assert.equal(guestState.people[0].entity_id, 'p:guest');
  assert.equal(guestState.people[0].held_item_id, '0:cup');
  assert.equal(item(guestState, 'seat:0').occupancy, 'occupied');
  assert.equal(item(guestState, 'seat:0').occupied_by, 'p:guest');
  assert.equal(item(guestState, '0:cup').occupied_by, 'p:guest');
  assert.deepEqual(item(guestState, 'seat:0').actions, []);
  assert.deepEqual(item(guestState, 'seat:1').actions, ['approach']);
  assert.ok(item(guestState, 'seat:1').distance_m > 1);
  console.log('PASS already-occupied perception: seat:0 occupied by p:guest and offers no approach before planning');
  assert.deepEqual(await act('occupied', 'approach', 'seat:0'), deny('seat_in_use'));

  const approach = await page.evaluate(async (identity) => {
    const host = window.__aioEmbodiedDining;
    const command = { ...identity, action_id: 'walk-right', action: 'approach', target_id: 'seat:1' };
    const result = host.interact(command);
    const pendingRetry = host.interact(command);
    const running = host.state(identity);
    return { samePromise: result === pendingRetry, running,
      collision: await host.interact({ ...command, target_id: 'seat:0' }), outcome: await result };
  }, identity);
  assert.equal(approach.samePromise, true);
  assert.equal(approach.running.data.self.busy, true);
  assert.equal(approach.running.data.self.phase, 'standing');
  assert.equal(item(approach.running.data, 'seat:1').occupancy, 'free');
  assert.equal(approach.running.data.self.current_seat_id, null);
  assert.deepEqual(approach.collision, deny('action_id_conflict'));
  assert.equal(approach.outcome.data.self.busy, false);
  assert.equal(approach.outcome.data.self.phase, 'at-chair');
  assert.deepEqual(approach.outcome.data.self.position, item(approach.outcome.data, 'seat:1').position);
  assert.deepEqual((await avatar()).position, approach.outcome.data.self.position);
  assert.deepEqual(await act('walk-right', 'approach', 'seat:1'), approach.outcome);
  assert.deepEqual(await act('other-chair', 'sit', 'seat:0'), deny('seat_out_of_reach'));
  const seated = await act('sit-right', 'sit', 'seat:1');
  assert.equal(seated.data.self.phase, 'seated');
  assert.equal(seated.data.self.current_seat_id, 'seat:1');
  assert.equal(item(seated.data, 'seat:1').occupied_by, entry.data.entity_id);
  assert.deepEqual(await act('guest-cup', 'take', '0:cup'), deny('dish_in_use'));
  assert.deepEqual(await act('remote-plate', 'take', '0:plate'), deny('dish_out_of_reach'));
  assert.deepEqual(item(seated.data, '1:cup').actions, ['take']);
  console.log('PASS same-page guest reservation, live perception, geometric anchor, in-flight and terminal retries');

  const props = await objects();
  const taking = await page.evaluate(async (identity) => {
    const host = window.__aioEmbodiedDining;
    const result = host.interact({ ...identity, action_id: 'cup-right', action: 'take', target_id: '1:cup' });
    const reserved = window.diningRehearsal.snapshot().dishes['1:cup'];
    let finished = false;
    void result.then(() => { finished = true; });
    await new Promise((done) => {
      function sample() {
        if (window.diningRehearsal.snapshot().actors.resident.hand === '1:cup' || finished) done();
        else requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    });
    const contactBeforeCompletion = !finished;
    return { reserved, contactBeforeCompletion, terminal: await result };
  }, identity);
  assert.deepEqual(taking.reserved, { pending: 'resident', holder: null });
  assert.equal(taking.contactBeforeCompletion, true);
  assert.equal(taking.terminal.data.self.held_item_id, '1:cup');
  assert.equal(taking.terminal.data.self.busy, false);
  const grasp = (await events()).at(-1);
  assert.equal(grasp.ok, true);
  assert.equal(grasp.objectId, props['1:cup'].id);
  assert.ok(grasp.index < .008 && grasp.thumb < .008 && grasp.penetration > -.007);
  const contact = taking.terminal.data.contact;
  assert.deepEqual(contact, { index_gap_m: grasp.index, thumb_gap_m: grasp.thumb, penetration_m: -grasp.penetration,
    tip_error_m: grasp.contactError, skin_samples: grasp.skinSamples, object_uuid: grasp.objectId });
  const observerHeld = await observe();
  assert.equal(observerHeld.actors[entry.data.entity_id].held_object_id, '1:cup');
  assert.equal(observerHeld.objects['1:cup'].holder_id, entry.data.entity_id);
  assert.equal(observerHeld.executions['cup-right'], 1);
  assert.equal(observerHeld.executions['plan-race-left'], 1);
  assert.equal(observerHeld.executions.occupied, undefined);
  const held = await objects();
  assert.equal(held['1:cup'].id, props['1:cup'].id);
  assert.notDeepEqual(held['1:cup'].at, props['1:cup'].slot);
  assert.deepEqual(await act('stand-with-cup', 'stand', 'seat:1'), deny('hand_busy'));
  assert.deepEqual((await act('put-right', 'put', '1:cup')).data.self.held_item_id, null);
  assert.deepEqual((await objects())['1:cup'], props['1:cup']);
  const placed = (await events()).at(-1);
  assert.equal(placed.objectId, grasp.objectId);
  assert.ok(Math.abs(placed.baseY - placed.supportY) < .002);
  assert.equal((await act('stand-right', 'stand', 'seat:1')).data.self.current_seat_id, null);
  console.log(`PASS same physical cup, post-motion settlement, original support and stand; measured contact ${JSON.stringify(contact)}`);

  const interrupted = await page.evaluate(async (identity) => {
    const host = window.__aioEmbodiedDining;
    const command = { ...identity, action_id: 'cancel-walk', action: 'approach', target_id: 'seat:1' };
    const pending = host.interact(command);
    const gone = host.leave(identity);
    return { gone, cancelled: await pending };
  }, identity);
  assert.equal(interrupted.gone.data.entity_id, 'a:aio:42');
  assert.deepEqual(interrupted.cancelled, deny('actor_left'));
  assert.equal((await avatar()).visible, false);
  assert.deepEqual(await call('state'), deny('not_in_world'));
  assert.deepEqual((await call('enter')).data.self.position, entry.data.self.position);
  assert.deepEqual(await act('cancel-walk', 'approach', 'seat:1'), interrupted.cancelled);
  assert.deepEqual(await act('occupied', 'approach', 'seat:0'), deny('seat_in_use'));
  assert.deepEqual(await act('cup-right', 'take', '1:cup'), taking.terminal);
  assert.equal((await room()).people[0].held_item_id, '0:cup');
  assert.equal(item(await room(), 'seat:1').occupied_by, null);
  await open(pagePath);
  assert.equal((await call('enter')).data.entity_id, 'a:aio:42');
  const observerReloaded = await observe();
  assert.equal(observerReloaded.executions['cup-right'], 1);
  assert.equal(observerReloaded.objects['1:cup'].holder_id, null);
  console.log('PASS leave cancellation, release, same-page receipts across re-entry and stable identity after refresh');

  assert.equal((await call('leave')).ok, true);
  const beforeWhale = await avatar();
  const whale = await call('enter', { avatar_id: 'whale-girl' });
  assert.equal(whale.ok, true, 'build the dining directory with --embodied-dining to include whale-girl');
  assert.equal(whale.data.avatar_id, 'whale-girl');
  assert.equal(whale.data.avatar_ready, true);
  assert.notEqual((await avatar()).id, beforeWhale.id);
  assert.equal((await act('whale-walk', 'approach', 'seat:0')).data.self.phase, 'at-chair');
  const whaleSeat = await act('whale-sit', 'sit', 'seat:0');
  assert.equal(whaleSeat.data.self.phase, 'seated');
  assert.deepEqual(item(whaleSeat.data, '0:cup').actions, []);
  assert.deepEqual(await act('whale-cup', 'take', '0:cup'), deny('unsupported_action'));
  assert.equal((await act('whale-stand', 'stand', 'seat:0')).data.self.phase, 'standing');
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(networkRequests, []);
  console.log('PASS distinct whale-girl GLB, actual walk and seated blending, avatar-specific capability, offline');
  assert.equal(raw.actualVrm, true, 'read-only inspect must expose this performer’s actual VRM and normalized hips');
  console.log('PASS observer exposes the same rendered skinned VRM and normalized humanoid bones');
} finally {
  await browser.close();
}
