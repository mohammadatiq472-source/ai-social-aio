import { AnimationMixer, Box3, Group, MathUtils, PerspectiveCamera, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { createBedroom } from '../home-showroom/bedroom-scene.mjs';
import { createDiningAssets, cupHandle, diningDishProfiles } from './dining-assets.mjs';
import { diningSeats } from './dining-layout.mjs';
import { createDiningOccupancy } from './dining-occupancy.mjs';
import { createDiningPerformer, smooth } from './dining-performance.mjs';
import { createDiningEmbodimentHost, diningSeatId } from './dining-embodiment-host.mjs';
import { dishIds, dishIndex, dishType } from './dinner-state.mjs';
import { connectEmbodiedDining } from './embodied-dining-bridge.mjs';
import { createDiningSharedView } from './dining-shared-view.mjs';

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const status = $('status');
const roomState = $('room-state');
const actorIds = ['resident', 'guest'];
const table = { x: 0, z: -.27, turn: 0 };
const durations = { sit: 1.12, stand: 1.15, take: 1.28, place: 1.20 };
const reachTime = .55;
const maxContactGap = .008;
const maxPenetration = .007;
const direction = (yaw) => new Vector3(Math.sin(yaw), 0, Math.cos(yaw));
const progress = (t, start, end) => MathUtils.clamp((t - start) / (end - start), 0, 1);
const labels = { 'seat-in-use': '这把椅子已被占用', 'dish-in-use': '这件餐具正由另一位住客使用',
  'hand-busy': '请先放回手上的餐具', 'actor-busy': '请等当前动作结束', 'dish-out-of-reach': '餐具超出这一席的范围',
  'wrong-phase': '请先走到椅边或坐下', 'not-held': '这件餐具不在手上', 'contact-missed': '接触未对准，餐具保留在原处' };

function file(id, name) {
  const script = $(id);
  const encoded = script.textContent;
  script.remove();
  const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(encoded) : Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  return new File([bytes], name);
}

function revolveDistance(profile, p) {
  const r = Math.hypot(p.x, p.z);
  let distance = Infinity;
  let inside = false;
  for (let i = 0, j = profile.length - 1; i < profile.length; j = i++) {
    const [x, y] = profile[j];
    const [u, v] = profile[i];
    const dx = u - x;
    const dy = v - y;
    const t = MathUtils.clamp(((r - x) * dx + (p.y - y) * dy) / (dx * dx + dy * dy), 0, 1);
    distance = Math.min(distance, Math.hypot(r - x - dx * t, p.y - y - dy * t));
    if ((y > p.y) !== (v > p.y) && r < x + dx * (p.y - y) / dy) inside = !inside;
  }
  return inside ? -distance : distance;
}

function dishSurface(type, p) {
  const shell = revolveDistance(diningDishProfiles[type], p);
  if (type === 'plate') return shell;
  return Math.min(shell, handleSurface(p));
}

function handleSurface(p) {
  const { x: centerX, y: centerY, radius, tube } = cupHandle;
  const x = p.x - centerX;
  const y = p.y - centerY;
  return (x >= 0 ? Math.hypot(Math.hypot(x, y) - radius, p.z) : Math.hypot(x, Math.abs(y) - radius, p.z)) - tube;
}

function createProps(assets, scene, seats) {
  const dishes = new Map();
  for (const id of dishIds) {
    const type = dishType(id);
    const index = dishIndex(id);
    const seat = seats[index];
    const object = assets.tableware[type].clone(true);
    const slot = new Vector3(...assets.slots[index][type]).add(new Vector3(table.x, 0, table.z));
    const approach = seat.front.clone().multiplyScalar(-1).addScaledVector(seat.right, .26).normalize();
    object.rotation.y = Math.atan2(-approach.z, approach.x);
    object.position.copy(slot);
    scene.add(object);
    dishes.set(id, { id, type, object, slot, approach, copyId: object.uuid });
  }
  return dishes;
}

function makeSeat(seat, chair) {
  const yaw = seat.turn * Math.PI / 2 + Math.PI;
  const front = direction(yaw);
  const right = direction(yaw - Math.PI / 2);
  const cushion = new Box3().setFromObject(chair.getObjectByName('米色织物坐垫'), true).max.y;
  const center = new Vector3(seat.x, 0, seat.z);
  const pose = center.clone().addScaledVector(front, .075);
  return { ...seat, x: pose.x, z: pose.z, center, cushion, hipY: cushion + .105, footForward: .15,
    yaw, front, right, standing: pose.clone().addScaledVector(front, .15) };
}

function startAt(index) {
  return { x: (index ? 1 : -1) * 1.34, z: 1.41, yaw: Math.PI, sitting: 0, lean: 0 };
}

function walkToSeat(from, seat, actor) {
  const lane = actor === 'resident' ? .50 : .97;
  const points = [new Vector3(from.x, 0, from.z)];
  if (Math.abs(from.x - seat.standing.x) > .08) {
    if (from.z < lane) points.push(new Vector3(from.x, 0, lane));
    points.push(new Vector3(seat.standing.x, 0, lane));
  }
  points.push(seat.standing);
  const segments = points.slice(1).map((to, i) => ({ from: points[i], to, length: points[i].distanceTo(to) }))
    .filter((segment) => segment.length > .001);
  const length = segments.reduce((sum, segment) => sum + segment.length, 0);
  return { segments, length, duration: Math.max(.35, length / .86 + .28) };
}

function walkPose(route, seat, t, limit = 1) {
  const { segments, length } = route;
  const to = seat.standing;
  if (!length || t >= 1 && limit === 1) return { x: to.x, z: to.z, yaw: seat.yaw, sitting: 0, lean: 0, walkSpeed: false };
  const distance = length * Math.min(t / .86, limit);
  let remaining = distance;
  for (const [i, segment] of segments.entries()) {
    if (remaining > segment.length && i < segments.length - 1) { remaining -= segment.length; continue; }
    const { from, to: end } = segment;
    const position = from.clone().lerp(end, Math.min(1, remaining / segment.length));
    const heading = Math.atan2(end.x - from.x, end.z - from.z);
    const next = segments[i + 1];
    const finalHeading = next ? Math.atan2(next.to.x - next.from.x, next.to.z - next.from.z) : seat.yaw;
    const turn = Math.atan2(Math.sin(finalHeading - heading), Math.cos(finalHeading - heading));
    const turnProgress = next ? progress(remaining, segment.length - .24, segment.length) : progress(t, .82, 1);
    return { x: position.x, z: position.z, yaw: heading + turn * smooth(turnProgress), sitting: 0, lean: 0, walkSpeed: distance < length * limit };
  }
}

function seatPose(seat, sitting) {
  return { x: MathUtils.lerp(seat.standing.x, seat.x, sitting), z: MathUtils.lerp(seat.standing.z, seat.z, sitting),
    yaw: seat.yaw, sitting, seat, lean: 0 };
}

function dishContact(dish, seat, transfer, weight) {
  const carry = new Vector3(seat.x, dish.type === 'cup' ? .99 : .865, seat.z)
    .addScaledVector(seat.front, dish.type === 'cup' ? .40 : .47).addScaledVector(seat.right, .215);
  const at = dish.slot.clone().lerp(carry, transfer);
  at.y += Math.sin(Math.PI * transfer) * .085;
  const cup = dish.type === 'cup';
  const radial = cup ? dish.approach : dish.approach.clone().addScaledVector(seat.right, .20).normalize();
  const tangent = new Vector3(radial.z, 0, -radial.x);
  const point = at.clone().addScaledVector(radial, cup ? .051 : .123).add(new Vector3(0, cup ? .020 : .016, 0));
  const thumb = at.clone().addScaledVector(radial, cup ? .039 : .115).addScaledVector(tangent, cup ? 0 : -.051)
    .add(new Vector3(0, cup ? .073 : .028, 0));
  const aim = radial.clone().negate().add(new Vector3(0, cup ? -.45 : .14, 0));
  return { at, point, thumb, kind: dish.type, direction: aim, weight };
}

async function createWhalePerformer(source) {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const { scene: body, animations } = await loader.parseAsync(await source.arrayBuffer(), '');
  const bounds = new Box3().setFromObject(body);
  const scale = 1.62 / (bounds.max.y - bounds.min.y);
  if (!Number.isFinite(scale) || scale <= 0) throw new Error('Invalid whale-girl bounds');
  body.scale.setScalar(scale);
  body.position.y = -bounds.min.y * scale;
  // Match the whale-girl asset's standing height and +Z facing in the city.
  body.rotation.y -= Math.PI / 2;
  body.traverse((node) => {
    if (node.isMesh) { node.frustumCulled = false; node.castShadow = node.receiveShadow = true; }
  });
  const model = new Group();
  model.add(body);
  const mixer = new AnimationMixer(body);
  const [idle, walk, sit] = ['idle', 'walk', 'sit'].map((name) => {
    const clip = animations.find((candidate) => candidate.name === name);
    if (!clip) throw new Error(`Missing whale-girl animation: ${name}`);
    return mixer.clipAction(clip).play();
  });
  const pelvis = body.getObjectByName('Pelvis');
  if (!pelvis) throw new Error('Missing whale-girl pelvis');
  idle.setEffectiveWeight(0);
  walk.setEffectiveWeight(0);
  mixer.update(0);
  const seatedHip = pelvis.getWorldPosition(new Vector3()).y;
  return {
    model,
    pose({ x, z, yaw, sitting, seat, walkSpeed }, dt) {
      model.position.set(x, seat ? (seat.hipY - seatedHip) * sitting : 0, z);
      model.rotation.y = yaw;
      idle.setEffectiveWeight(walkSpeed ? 0 : 1 - sitting);
      walk.setEffectiveWeight(walkSpeed ? 1 : 0);
      sit.setEffectiveWeight(sitting);
      mixer.update(dt);
    },
  };
}

async function run() {
  const { scene, renderer, walls, roof, furniture, diningTable, light } = await createBedroom(stage);
  furniture.visible = false;
  roof.visible = false;
  walls.south.visible = false;
  walls.east.visible = false;
  light.intensity = 0;
  const assets = createDiningAssets(diningTable);
  assets.table.position.x = table.x;
  assets.table.position.z = table.z;
  scene.add(assets.table);
  const seats = diningSeats(table).map((seat) => {
    const chair = assets.chair.clone(true);
    chair.position.set(seat.x, assets.chair.position.y, seat.z);
    chair.rotation.y = seat.turn * Math.PI / 2;
    scene.add(chair);
    return makeSeat(seat, chair);
  });
  const dishes = createProps(assets, scene, seats);
  const files = { model: file('resident-model', 'DeepSeek-Quiet.vrm'), idle: file('resident-idle', 'DeepSeek-Quiet-Idle.vrma'),
    walk: file('resident-walk', 'Standard-Walk.vrma') };
  const whaleFile = $('whale-girl-model') && file('whale-girl-model', 'whalegirl.glb');
  const occupancy = createDiningOccupancy(actorIds);
  occupancy.leave('guest');
  const performers = new Map();
  const motions = new Map();
  const poses = new Map();
  const events = [];
  let serial = 0;
  let selected = actorIds[0];
  let view = 'room';
  let agentControlsResident = false;
  let speechUntil = 0;
  let roomBridge = null;
  let sharedView = null;
  let guestPresence = false;
  let guestActionPending = false;
  let sharedViewReady = false;
  let publishBoundary = () => {};
  let publishRoomView = () => {};
  let guestPerformerPromise = null;
  const executionStorageKey = 'aio:residential-dining:executions';
  let executions = new Map();
  try {
    executions = new Map(JSON.parse(sessionStorage.getItem(executionStorageKey) ?? '[]'));
  } catch { /* Storage can be unavailable in an embedded or restricted browser. */ }

  function scopedExecutionKey(agentId, roomId = roomBridge?.roomId) {
    return `aio:residential-dining:executions:${roomId}:${agentId}`;
  }

  function persistExecutions(agentId = null) {
    try {
      sessionStorage.setItem(executionStorageKey, JSON.stringify([...executions]));
      if (agentId && roomBridge?.roomId) {
        sessionStorage.setItem(scopedExecutionKey(agentId), JSON.stringify([...executions]));
      }
    } catch { /* Same-page counters are still available. */ }
  }

  const quiet = { performer: await createDiningPerformer(scene, files), actions: ['approach', 'sit', 'stand', 'take', 'put'] };
  let whale;
  async function loadWhaleAvatar() {
    if (!whaleFile) return null;
    // This rig has a sit clip but no fitted cup/plate grasp for this table.
    whale ??= createWhalePerformer(whaleFile).then((performer) => ({ performer, actions: ['approach', 'sit', 'stand'] }));
    return whale;
  }
  performers.set('resident', quiet.performer);
  poses.set('resident', startAt(0));

  function showRoomMessage(message, tone = 'ok') {
    if (!roomState) return;
    roomState.textContent = message;
    roomState.dataset.tone = tone;
  }

  async function ensureSharedPerformer(localId, avatarId = 'deepseek-quiet', binding = null) {
    let selectedPerformer;
    if (localId === 'resident' && (avatarId === 'whale-girl' || binding?.avatarId === 'whale-girl')) {
      selectedPerformer = (await loadWhaleAvatar())?.performer;
    } else if (localId === 'guest') {
      guestPerformerPromise ??= createDiningPerformer(scene, files).then((candidate) => {
        performers.set('guest', candidate);
        return candidate;
      });
      selectedPerformer = await guestPerformerPromise;
    } else {
      selectedPerformer = quiet.performer;
    }
    if (!selectedPerformer) throw new Error('avatar_unavailable');
    performers.set(localId, selectedPerformer);
    if (!selectedPerformer.model.parent) scene.add(selectedPerformer.model);
    return selectedPerformer;
  }

  function sharedPerformer(localId, avatarId, binding) {
    return avatarId ? ensureSharedPerformer(localId, avatarId, binding) : performers.get(localId);
  }

  async function joinSharedGuest() {
    const current = occupancy.snapshot().actors.guest;
    if (!current.connected) {
      await ensureSharedPerformer('guest', 'deepseek-quiet');
      if (!poses.has('guest')) poses.set('guest', startAt(1));
      occupancy.reconnect('guest');
    }
    performers.get('guest').model.visible = true;
    renderControls();
  }

  function leaveSharedGuest() {
    releaseActor('guest');
    if (roomBridge?.role === 'host' && selected === 'guest') selected = 'resident';
    renderControls();
  }

  function request(actor, action, target, id = `local-${++serial}`, options) {
    const result = occupancy.request(actor, id, action, target, motions.has(actor), options);
    if (result.ok && !result.duplicate) {
      const route = action === 'approach' ? walkToSeat(poses.get(actor), seats[target], actor) : null;
      motions.set(actor, { token: result.token, time: 0, route, duration: route?.duration ?? durations[action], settled: false });
    }
    status.textContent = result.ok ? '正在执行动作…' : labels[result.reason] ?? result.reason;
    renderControls();
    return result;
  }

  function requestLocal(actor, action, target, id) {
    if (actor === 'resident' && agentControlsResident) return { ok: false, reason: 'agent-controlled' };
    if (roomBridge?.shared && roomBridge.role === 'host' && guestPresence && actor === 'guest') {
      return { ok: false, reason: 'guest-controlled' };
    }
    if (roomBridge?.shared && roomBridge.role === 'guest') return { ok: false, reason: 'remote-controlled' };
    return request(actor, action, target, id);
  }

  async function sendGuestAction(action, target) {
    if (!roomBridge?.connected) return { ok: false, reason: 'room_offline' };
    guestActionPending = true;
    status.textContent = '已发送动作，等待房间确认…';
    renderControls();
    try {
      const result = await roomBridge.guestAction(action, target);
      status.textContent = result.ok ? '动作已完成' : labels[result.reason] ?? result.reason ?? '动作未完成';
      return result;
    } finally {
      guestActionPending = false;
      renderControls();
    }
  }

  function requestSelected(action, target) {
    if (roomBridge?.shared && roomBridge.role === 'guest') void sendGuestAction(action, target);
    else requestLocal(selected, action, target);
  }

  function releaseActor(actorId) {
    const { hand } = occupancy.snapshot().actors[actorId];
    const motion = motions.get(actorId);
    for (const id of new Set([motion?.token.target, hand])) {
      const dish = dishes.get(id);
      if (dish) dish.object.position.copy(dish.slot);
    }
    occupancy.leave(actorId);
    motions.delete(actorId);
    const model = performers.get(actorId)?.model;
    if (model) model.visible = false;
    motion?.finish?.('actor_left');
  }

  function renderControls() {
    const current = occupancy.snapshot();
    const guestLocked = roomBridge?.shared && roomBridge.role === 'guest';
    const hostLocksGuest = roomBridge?.shared && roomBridge.role === 'host' && guestPresence;
    if (guestLocked) selected = 'guest';
    const a = current.actors[selected];
    const busy = guestLocked ? guestActionPending || sharedView.busy(selected) : motions.has(selected);
    const unavailable = !a.connected || busy || selected === 'resident' && agentControlsResident ||
      hostLocksGuest && selected === 'guest' || roomBridge?.shared && !roomBridge.connected || guestLocked && !sharedViewReady;
    const allowed = { left: a.phase === 'standing', right: a.phase === 'standing', sit: a.phase === 'at-chair',
      cup: a.phase === 'seated' && (!a.hand || a.hand.endsWith(':cup')),
      plate: a.phase === 'seated' && (!a.hand || a.hand.endsWith(':plate')), stand: a.phase === 'seated' && !a.hand };
    for (const [id, enable] of Object.entries(allowed)) $(`do-${id}`).disabled = unavailable || !enable;
    $('do-cup').textContent = a.hand?.endsWith(':cup') ? '放回杯' : '端杯';
    $('do-plate').textContent = a.hand?.endsWith(':plate') ? '放盘' : '拿盘';
    stage.dataset.phase = a.phase;
    stage.dataset.busy = String(busy);
    const guest = current.actors.guest.connected;
    if (roomBridge?.shared && roomBridge.role === 'host') {
      if (guestPresence) {
        $('guest').disabled = true;
        $('guest').textContent = '第二浏览器已连接';
      } else {
        $('guest').disabled = !roomBridge.connected || guestActionPending;
        $('guest').textContent = guest ? '第二位住客离开' : '加入第二位住客';
      }
    } else if (roomBridge?.shared && roomBridge.role === 'guest') {
      $('guest').disabled = !roomBridge.connected || guestActionPending || !sharedViewReady;
      $('guest').textContent = guest ? '第二位住客离开' : '加入第二位住客';
    } else {
      $('guest').disabled = guestActionPending;
      $('guest').textContent = guest ? '第二位住客离开' : '加入第二位住客';
    }
    $('guest').setAttribute('aria-pressed', String(guest));
    $('actor-label').hidden = !guest || guestLocked || agentControlsResident;
    const residentOption = $('actor').querySelector('option[value="resident"]');
    const guestOption = $('actor').querySelector('option[value="guest"]');
    residentOption.disabled = guestLocked;
    guestOption.disabled = hostLocksGuest;
    $('actor').value = selected;
  }

  $('actors').innerHTML = ['left:走到左席', 'right:走到右席', 'sit:坐下', 'cup:端杯', 'plate:拿盘', 'stand:起身']
    .map((value) => { const [id, label] = value.split(':'); return `<button type="button" id="do-${id}">${label}</button>`; }).join('');
  $('do-left').dataset.seatId = diningSeatId(0);
  $('do-right').dataset.seatId = diningSeatId(1);
  $('do-left').onclick = () => requestSelected('approach', 0);
  $('do-right').onclick = () => requestSelected('approach', 1);
  $('do-sit').onclick = () => requestSelected('sit');
  $('do-stand').onclick = () => requestSelected('stand');
  for (const type of ['cup', 'plate']) $(`do-${type}`).onclick = () => {
    const actor = occupancy.snapshot().actors[selected];
    requestSelected(actor.hand ? 'place' : 'take', `${actor.seat}:${type}`);
  };
  renderControls();

  $('actor').onchange = () => { selected = $('actor').value; renderControls(); };
  $('guest').onclick = async () => {
    if (roomBridge?.shared && roomBridge.role === 'guest') {
      const guest = occupancy.snapshot().actors.guest.connected;
      await sendGuestAction(guest ? 'leave' : 'join', null);
      return;
    }
    if (roomBridge?.shared && roomBridge.role === 'host' && guestPresence) return;
    const guest = occupancy.snapshot().actors.guest;
    if (guest.connected) {
      releaseActor('guest');
      if (!agentControlsResident) selected = 'resident';
      status.textContent = '第二位住客已离开，座位和餐具已释放';
    } else {
      $('guest').disabled = true;
      status.textContent = '正在载入第二位住客…';
      try {
        if (!performers.has('guest')) performers.set('guest', await createDiningPerformer(scene, files));
        poses.set('guest', startAt(1));
        performers.get('guest').model.visible = true;
        occupancy.reconnect('guest');
        status.textContent = '第二位住客已加入';
      } catch (error) {
        status.textContent = `无法加入：${error.message}`;
      } finally {
        $('guest').disabled = false;
      }
    }
    renderControls();
    if (roomBridge?.shared && roomBridge.role === 'host') publishBoundary();
  };
  $('guest').disabled = false;

  async function runGuestAction({ id, action, target }) {
    if (action === 'join') {
      await joinSharedGuest();
      status.textContent = '第二位住客已加入';
    } else if (action === 'leave') {
      leaveSharedGuest();
      status.textContent = '第二位住客已离开，座位和餐具已释放';
    } else {
      const normalizedTarget = target === null && (action === 'sit' || action === 'stand') ? undefined : target;
      const result = request('guest', action === 'place' ? 'place' : action, normalizedTarget, `guest:${id}`);
      if (!result.ok) return result;
      const failure = await new Promise((resolve) => {
        motions.get('guest').finish = resolve;
      });
      if (failure) return { ok: false, reason: failure };
    }
    publishBoundary();
    return { ok: true };
  }

  function move(actorId, state, motion, seatOwners, dt) {
    const performer = performers.get(actorId);
    const seat = seats[motion?.token.seat ?? state.seat];
    let pose = poses.get(actorId);
    if (!state.connected) return;
    if (!motion) {
      pose.contact = state.hand && dishContact(dishes.get(state.hand), seat, 1, 1);
      if (pose.contact) dishes.get(state.hand).object.position.copy(pose.contact.at);
      performer.pose(pose, dt);
      return;
    }
    const { token } = motion;
    const { action, target } = token;
    motion.time = Math.min(motion.time + dt, motion.duration);
    const t = motion.time / motion.duration;
    let reachedOccupiedChair = false;
    if (action === 'approach') {
      let limit = 1;
      if (token.reserveOnArrival && seatOwners[target] !== null) {
        // Stop at the occupied chair's approach boundary, without stepping backwards
        // if the guest claimed it after the resident had already crossed the boundary.
        const { length } = motion.route;
        const boundary = length > 0 ? Math.max(0, 1 - .45 / length) : 0;
        const previous = Math.max(0, (motion.time - dt) / motion.duration / .86);
        limit = Math.min(1, Math.max(boundary, previous));
        reachedOccupiedChair = t / .86 >= limit;
      }
      pose = walkPose(motion.route, seat, t, limit);
    }
    if (action === 'sit' || action === 'stand') pose = seatPose(seat, smooth(action === 'sit' ? t : 1 - t));
    if (action === 'take' || action === 'place') {
      pose = seatPose(seat, 1);
      const dish = dishes.get(target);
      const take = action === 'take';
      const towardTable = take ? progress(t, 0, reachTime) : 1 - progress(t, 0, reachTime);
      const withdrawal = smooth(progress(t, reachTime, 1));
      const transfer = take ? (motion.settled && !motion.failed ? withdrawal : 0) : (motion.failed ? withdrawal : smooth(towardTable));
      const weight = take && !motion.failed ? smooth(towardTable) : motion.failed && !take ? 1 : 1 - withdrawal;
      const contact = dishContact(dish, seat, transfer, weight);
      pose.lean = weight * (1 - transfer);
      pose.contact = contact;
      dish.object.position.copy(contact.at);
    }
    poses.set(actorId, pose);
    performer.pose(pose, dt);
    if ((action === 'take' || action === 'place') && t >= reachTime && !motion.settled) {
      const dish = dishes.get(target);
      const report = performer.measurements(dish.object, (p) => dishSurface(dish.type, p), dish.type === 'cup' ? handleSurface : undefined);
      const contactError = new Vector3(...report.tip).distanceTo(pose.contact.point);
      const ok = contactError < .028 && report.index < maxContactGap && report.thumb < maxContactGap && report.penetration > -maxPenetration;
      occupancy.settle(token, ok);
      motion.settled = true;
      motion.failed = !ok;
      motion.contact = { index_gap_m: report.index, thumb_gap_m: report.thumb,
        penetration_m: Math.max(0, -report.penetration), tip_error_m: contactError,
        skin_samples: report.skinSamples, object_uuid: dish.copyId };
      events.push({ actorId, action, at: motion.time, target, ok, contactError, ...report, objectId: dish.copyId,
        baseY: dish.object.position.y, supportY: dish.slot.y });
    }
    if (t >= 1 || reachedOccupiedChair) {
      if (!motion.settled) {
        const result = occupancy.settle(token, true);
        motion.failure = result.reason;
        events.push({ actorId, action, target, seat: token.seat, ...result });
      }
      if (action === 'stand') poses.set(actorId, { ...pose, seat: null });
      if (motion.failed && action === 'place') {
        dishes.get(target).object.position.copy(pose.contact.at);
      }
      motions.delete(actorId);
      const failure = motion.failure ?? (motion.failed ? 'contact-missed' : null);
      status.textContent = failure ? labels[failure] ?? failure : '动作已完成';
      renderControls();
      publishBoundary();
      motion.finish?.(failure, motion.contact);
    }
  }

  const camera = new PerspectiveCamera(41, 1, .045, 25);
  const speech = $('resident-speech');
  const speechAnchor = new Vector3();
  function render() {
    const actors = occupancy.snapshot().actors;
    const observed = agentControlsResident && !actors.guest.connected ? 'resident' : selected;
    const state = actors[observed];
    const seat = seats[state.seat ?? 0];
    const target = new Vector3(0, .69, -.12);
    if (view === 'room') camera.position.set(2.51, 2.05, 3.67);
    if (view === 'side') {
      target.set(seat.x, .72, seat.z);
      camera.position.copy(target).addScaledVector(seat.right, 2.2).addScaledVector(seat.front, .2);
      camera.position.y = 1.12;
    }
    if (view === 'back') {
      target.set(seat.x, .64, seat.z);
      camera.position.copy(target).addScaledVector(seat.front, -1.7).addScaledVector(seat.right, .58);
      camera.position.y = 1.43;
    }
    if (view === 'contact') {
      const active = motions.get(observed)?.token.target || state.hand || `${seat.index}:cup`;
      const dish = dishes.get(active);
      target.copy(dish?.object.position ?? seat.center);
      target.y += .075;
      camera.position.copy(target).addScaledVector(seat.right, 1.18).addScaledVector(seat.front, .29);
      camera.position.y += .51;
    }
    walls.north.visible = camera.position.z > -1.90;
    walls.west.visible = camera.position.x > -2.14;
    camera.aspect = stage.clientWidth / stage.clientHeight;
    camera.lookAt(target);
    camera.updateProjectionMatrix();
    renderer.shadowMap.needsUpdate = true;
    renderer.render(scene, camera);
    if (speechUntil > performance.now()) {
      const pose = poses.get('resident');
      speechAnchor.set(pose.x, 1.75 - pose.sitting * .42, pose.z).project(camera);
      speech.style.left = `${(speechAnchor.x + 1) * 50}%`;
      speech.style.top = `${(1 - speechAnchor.y) * 50}%`;
      speech.hidden = Math.abs(speechAnchor.x) > .97 || Math.abs(speechAnchor.y) > .97;
    } else {
      speech.hidden = true;
    }
  }

  document.querySelectorAll('[data-camera]').forEach((button) => { button.onclick = () => {
    view = button.dataset.camera;
    document.querySelectorAll('[data-camera]').forEach((candidate) => candidate.setAttribute('aria-pressed', String(candidate === button)));
  }; });
  new ResizeObserver(() => renderer.setSize(stage.clientWidth, stage.clientHeight, false)).observe(stage);
  let last = performance.now();
  function frame(now) {
    const dt = Math.min((now - last) / 1000, .05);
    last = now;
    const current = occupancy.snapshot();
    for (const id of actorIds) {
      if (roomBridge?.role === 'guest') {
        if (current.actors[id].connected) performers.get(id).pose(poses.get(id), dt);
      } else {
        move(id, current.actors[id], motions.get(id), current.seats, dt);
      }
    }
    publishRoomView();
    render();
    requestAnimationFrame(frame);
  }

  const { host, residentIdentity, restoreIdentity } = createDiningEmbodimentHost({
    occupancy, seats, dishes, poses, motions, request,
    loadAvatar: (id) => id === 'deepseek-quiet' ? quiet : loadWhaleAvatar(),
    activateResident({ performer }, name) {
      const current = occupancy.snapshot().actors.resident;
      const previous = performers.get('resident');
      if (performer !== previous && (current.phase !== 'standing' || motions.has('resident'))) return false;
      if (performer !== previous) previous.model.removeFromParent();
      if (!current.connected) {
        poses.set('resident', startAt(0));
        occupancy.reconnect('resident');
      }
      performers.set('resident', performer);
      if (!performer.model.parent) scene.add(performer.model);
      performer.model.visible = true;
      agentControlsResident = true;
      selected = 'guest';
      status.textContent = `${name}已进入餐区`;
      renderControls();
      publishBoundary();
      return true;
    },
    releaseResident() {
      releaseActor('resident');
      performers.get('resident').model.removeFromParent();
      agentControlsResident = false;
      speechUntil = 0;
      speech.hidden = true;
      speech.textContent = '';
      status.textContent = 'Agent 已离开，座位和餐具已释放';
      renderControls();
      publishBoundary();
    },
    showSpeech(text) {
      speech.textContent = text;
      speechUntil = performance.now() + 4500;
    },
    recordExecution(agentId, actionId) {
      const key = `${agentId}:${actionId}`;
      executions.set(key, (executions.get(key) ?? 0) + 1);
      if (executions.size > 512) executions.delete(executions.keys().next().value);
      persistExecutions(agentId);
    },
  });
  sharedView = createDiningSharedView({
    occupancy, seats, dishes, poses, motions,
    performer: sharedPerformer,
    identity: residentIdentity,
    getStatus: () => status.textContent,
    canonicalObject: (dish, holderId) => {
      const actor = occupancy.snapshot().actors[holderId];
      const seat = seats[actor?.seat];
      return seat ? dishContact(dish, seat, 1, 1).at : null;
    },
    getSpeech: () => speechUntil > performance.now() ? {
      text: speech.textContent,
      remaining_ms: speechUntil - performance.now(),
    } : null,
    showStatus: (message) => { status.textContent = message; },
    showSpeech: (text, durationMs = 4500) => {
      speech.textContent = text;
      speechUntil = performance.now() + durationMs;
    },
    hideSpeech: () => {
      speechUntil = 0;
      speech.hidden = true;
      speech.textContent = '';
    },
  });

  function roomContext() {
    return { connected: roomBridge?.connected === true, role: roomBridge?.role, roomId: roomBridge?.roomId };
  }
  function publishCheckpoint() {
    if (roomBridge?.role !== 'host' || !roomBridge.connected) return;
    const checkpoint = sharedView.captureCheckpoint(roomContext());
    if (checkpoint) roomBridge.publishCheckpoint(checkpoint);
  }
  function publishView() {
    if (roomBridge?.role !== 'host' || !roomBridge.connected) return;
    roomBridge.publishView(sharedView.captureView(roomContext()));
  }
  publishBoundary = () => {
    publishCheckpoint();
    publishView();
  };
  let lastPublishedView = 0;
  publishRoomView = () => {
    const now = performance.now();
    if (now - lastPublishedView >= 100) {
      lastPublishedView = now;
      publishView();
    }
  };

  async function restoreRoom({ frame, role: nextRole, restore }) {
    guestPresence = false;
    selected = nextRole === 'guest' ? 'guest' : selected;
    showRoomMessage(nextRole === 'host' ? '主机 · 房间已签发' : '第二浏览器 · 正在同步主机画面', 'warn');
    if (nextRole === 'host') {
      if (restore && frame.checkpoint) {
        const applied = await sharedView.apply(frame.checkpoint, { authoritative: true });
        if (!applied.ok) throw new Error(applied.reason);
        if (frame.checkpoint.state.identity) {
          const restored = await restoreIdentity(frame.checkpoint.state.identity);
          if (!restored.ok) throw new Error(restored.reason);
        }
      } else if (restore) {
        releaseActor('resident');
        quiet.performer.model.removeFromParent();
        agentControlsResident = false;
      }
      sharedViewReady = true;
    } else {
      const payload = frame.checkpoint ?? frame.view;
      if (payload) {
        const applied = await sharedView.apply(payload, { authoritative: payload === frame.checkpoint });
        if (!applied.ok) throw new Error(applied.reason);
        sharedViewReady = true;
      } else {
        quiet.performer.model.visible = false;
      }
    }
    renderControls();
  }

  roomBridge = connectEmbodiedDining(host, {
    onRoomReady: restoreRoom,
    onView: async (view) => {
      const applied = await sharedView.apply(view);
      if (applied.ok) {
        sharedViewReady = true;
        renderControls();
      }
    },
    onCheckpoint: async (checkpoint) => {
      const applied = await sharedView.apply(checkpoint, { authoritative: true });
      if (applied.ok) {
        sharedViewReady = true;
        renderControls();
      }
    },
    onGuestAction: runGuestAction,
    onGuestResult: ({ ok, reason }) => {
      status.textContent = ok ? '动作已完成' : labels[reason] ?? reason ?? '动作结果未知';
    },
    onPresence: (present) => {
      guestPresence = present;
      renderControls();
    },
    onRole: ({ role: nextRole, roomId, connected: online, recovery }) => {
      if (!online) {
        showRoomMessage(recovery === 'expired_ticket'
          ? '恢复票过期，请回到 AIO 入口取新票'
          : '连接中断，正在用恢复票重连', recovery === 'expired_ticket' ? 'error' : 'warn');
      } else {
        showRoomMessage(`${nextRole === 'host' ? '主机' : '第二浏览器'} · 房间已连接`, 'ok');
      }
      if (roomId) roomState.dataset.roomId = roomId;
      renderControls();
    },
    publishCheckpoint,
    publishView,
  });
  if (roomBridge && !roomBridge.shared) {
    releaseActor('resident');
    quiet.performer.model.removeFromParent();
  }
  if (roomBridge?.shared) {
    occupancy.leave('resident');
    quiet.performer.model.visible = false;
  }
  const connected = () => roomBridge?.connected === true;
  window.__aioEmbodiedDining = host;
  window.embodiedAgentV1 = Object.freeze({
    snapshot() {
      const current = occupancy.snapshot();
      const identity = residentIdentity();
      const sharedIdentity = roomBridge?.shared ? sharedView.identity() : null;
      const bound = identity ?? sharedIdentity;
      const ids = { resident: identity?.entityId ?? 'resident', guest: 'p:guest' };
      ids.resident = bound?.entityId ?? ids.resident;
      const holder = (id) => ids[id] ?? null;
      const actors = {};
      for (const [id, state] of Object.entries(current.actors)) {
        if (!state.connected) continue;
        const local = poses.get(id);
        const binding = id === 'resident' && bound;
        actors[ids[id]] = { entity_id: ids[id], phase: state.phase, position: [local.x, 0, local.z],
          seat_id: diningSeatId(state.seat), held_object_id: state.hand,
          busy: roomBridge?.role === 'guest' ? sharedView.busy(id) : motions.has(id),
          agent_id: binding ? binding.agentId : null, avatar_id: binding ? binding.avatarId : 'deepseek-quiet',
          avatar_ready: performers.get(id).model.visible };
      }
      const prefix = identity && `${identity.agentId}:`;
      return {
        scene: 'residential-dining', connected: connected(), role: roomBridge?.role, room_id: roomBridge?.roomId, actors,
        seats: Object.fromEntries(seats.map((seat, i) => [diningSeatId(i), { holder_id: holder(current.seats[i]), hip_y: seat.hipY }])),
        objects: Object.fromEntries([...dishes].map(([id, dish]) => [id, {
          object_uuid: dish.copyId, holder_id: holder(current.dishes[id].holder),
          reserved_by: holder(roomBridge?.role === 'guest' ? sharedView.reservedBy(id) : current.dishes[id].pending),
          seat_id: diningSeatId(dishIndex(id)), position: dish.object.position.toArray(), slot: dish.slot.toArray(),
        }])),
        executions: prefix ? Object.fromEntries([...executions].filter(([id]) => id.startsWith(prefix))
          .map(([id, count]) => [id.slice(prefix.length), count])) : {},
      };
    },
    inspect(entityId) {
      const identity = residentIdentity() ?? (roomBridge?.shared ? sharedView.identity() : null);
      const id = identity && identity.entityId === entityId ? 'resident' : entityId === 'p:guest' ? 'guest' : null;
      if (!id || !occupancy.snapshot().actors[id].connected) return null;
      const { model: root, vrm } = performers.get(id);
      return Object.freeze({ root, vrm, scene, renderer });
    },
  });
  window.diningRehearsal = { request: requestLocal, snapshot: occupancy.snapshot, events: () => structuredClone(events),
    objects: () => Object.fromEntries([...dishes].map(([id, dish]) => [id, { id: dish.copyId, at: dish.object.position.toArray(), slot: dish.slot.toArray() }])),
    pose: (id) => { const { x, z, sitting, yaw } = poses.get(id); return { x, z, sitting, yaw }; },
    busy: (id) => motions.has(id),
    seats: () => seats.map(({ x, z, cushion, hipY }) => ({ x, z, cushion, hipY })),
    connected,
    avatar: (id) => {
      const model = performers.get(id)?.model;
      return model && { id: model.uuid, visible: model.visible, position: model.position.toArray() };
    },
  };
  status.textContent = roomBridge ? (roomBridge.shared && roomBridge.role === 'guest' ? '等待主机画面…' : '等待已绑定的 Agent 进入餐区') : '选择一把餐椅开始';
  stage.dataset.ready = 'true';
  if (roomBridge?.shared) {
    setInterval(() => {
      if (!document.hidden || roomBridge.role !== 'host') return;
      const now = performance.now();
      let remaining = Math.min((now - last) / 1000, .4);
      while (remaining > 0) {
        const step = Math.min(.05, remaining);
        const current = occupancy.snapshot();
        for (const id of actorIds) move(id, current.actors[id], motions.get(id), current.seats, step);
        remaining -= step;
      }
      last = now;
      publishView();
    }, 250);
  }
  requestAnimationFrame(frame);
}

run().catch((error) => { status.textContent = `无法载入餐区：${error.message}`; throw error; });
