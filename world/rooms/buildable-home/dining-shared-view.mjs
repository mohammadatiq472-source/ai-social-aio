import { Vector3 } from 'three';

const fail = (reason) => ({ ok: false, reason });
const success = (data) => ({ ok: true, data });

export function createDiningSharedView({
  occupancy, seats, dishes, poses, motions, performer,
  identity, getStatus = () => {}, getSpeech = () => null, showStatus = () => {}, showSpeech, hideSpeech = () => {},
  canonicalObject = () => null,
}) {
  let remoteIdentity = null;
  let remoteActors = {};
  let remoteDishes = {};
  let generation = 0;
  let queue = Promise.resolve();
  let speech = null;

  function externalActorId(localId, bound) {
    if (localId === 'guest') return 'p:guest';
    return bound?.entityId ?? 'resident';
  }

  function actorState(current, localId, bound) {
    const state = current.actors[localId];
    if (!state.connected) return null;
    const pose = poses.get(localId);
    const contact = pose.contact;
    return {
      local_id: localId,
      entity_id: externalActorId(localId, bound),
      phase: state.phase,
      seat: state.seat,
      hand: state.hand,
      busy: motions.has(localId),
      agent_id: bound?.agentId ?? null,
      avatar_id: bound?.avatarId ?? 'deepseek-quiet',
      avatar_ready: Boolean(performer(localId)?.model.visible),
      pose: {
        x: pose.x, z: pose.z, yaw: pose.yaw, sitting: pose.sitting ?? 0, lean: pose.lean ?? 0,
        walk_speed: Boolean(pose.walkSpeed),
        ...(contact ? { contact: { kind: contact.kind, weight: contact.weight,
          point: contact.point.toArray(), thumb: contact.thumb.toArray(), direction: contact.direction.toArray() } } : {}),
      },
    };
  }

  function roomState() {
    const current = occupancy.snapshot();
    const bound = identity();
    const actors = {};
    for (const localId of ['resident', 'guest']) {
      const actor = actorState(current, localId, localId === 'resident' ? bound : null);
      if (actor) actors[actor.entity_id] = actor;
    }
    const ownerId = (localId) => localId === null ? null : externalActorId(localId, localId === 'resident' ? bound : null);
    return {
      revision: current.revision,
      actors,
      seats: current.seats.map(ownerId),
      dishes: Object.fromEntries([...dishes].map(([dishId, dish]) => [dishId, {
        holder: current.dishes[dishId].holder,
        pending: current.dishes[dishId].pending,
        position: dish.object.position.toArray(),
        rotation_y: dish.object.rotation.y,
        slot: dish.slot.toArray(),
      }])),
      identity: bound,
    };
  }

  function captureView({ connected, role, roomId } = {}) {
    const state = roomState();
    const activeSpeech = getSpeech() ?? (typeof speech === 'object' && speech ? speech : null);
    return { state, connected, role, roomId, status: getStatus(), speech: activeSpeech };
  }

  function captureCheckpoint({ role, roomId } = {}) {
    const current = occupancy.snapshot();
    const bound = identity();
    const committedHands = new Map();
    const committedActors = {};
    const committedSeats = [...current.seats];
    for (const localId of ['resident', 'guest']) {
      const source = current.actors[localId];
      if (!source.connected) continue;
      const committed = {
        connected: true,
        phase: source.phase,
        seat: source.seat,
        hand: source.hand,
        pending: null,
      };
      if (source.pending?.action === 'approach') {
        committed.phase = 'standing';
        committed.seat = null;
        for (const [index, holder] of committedSeats.entries()) {
          if (holder === localId) committedSeats[index] = null;
        }
      } else if (source.pending?.action === 'sit') {
        committed.phase = 'at-chair';
      } else if (source.pending?.action === 'stand') {
        committed.phase = 'seated';
      }
      committedHands.set(localId, committed.hand);
      const projected = { ...current, actors: { ...current.actors, [localId]: committed } };
      const actor = actorState(projected, localId, localId === 'resident' ? bound : null);
      if (actor) committedActors[actor.entity_id] = actor;
    }
    const ownerId = (localId) => localId === null ? null : externalActorId(localId, localId === 'resident' ? bound : null);
    return { version: 1, role, roomId, state: {
      revision: current.revision,
      actors: committedActors,
      seats: committedSeats.map(ownerId),
      dishes: Object.fromEntries([...dishes].map(([dishId, dish]) => {
        const sourceHolder = current.dishes[dishId].holder;
        const holder = committedHands.get(sourceHolder) === dishId ? sourceHolder : null;
        const position = holder ? canonicalObject(dish, holder) ?? dish.object.position : dish.slot;
        return [dishId, {
          holder,
          position: position.toArray(),
          rotation_y: dish.object.rotation.y,
          slot: dish.slot.toArray(),
        }];
      })),
      identity: bound,
    } };
  }

  function canonicalPose(actor) {
    const seat = actor.seat === null ? null : seats[actor.seat];
    if (actor.phase === 'standing') {
      const standing = seat?.standing;
      return { x: standing?.x ?? actor.pose.x, z: standing?.z ?? actor.pose.z, yaw: standing?.yaw ?? actor.pose.yaw,
        sitting: 0, lean: 0, walkSpeed: false, seat: null };
    }
    if (actor.phase === 'at-chair') {
      return { x: seat.standing.x, z: seat.standing.z, yaw: seat.yaw, sitting: 0, lean: 0, walkSpeed: false, seat };
    }
    return { x: seat.x, z: seat.z, yaw: seat.yaw, sitting: 1, lean: 0, walkSpeed: false, seat };
  }

  function viewedPose(actor) {
    const seat = actor.seat === null ? null : seats[actor.seat];
    const { x, z, yaw, sitting = actor.phase === 'seated' ? 1 : 0, lean = 0,
      walk_speed: walkSpeed = false, contact } = actor.pose;
    if (contact && seat && sitting > 0) {
      return { x, z, yaw, sitting, lean, walkSpeed, seat, contact: {
        kind: contact.kind, weight: contact.weight,
        point: new Vector3().fromArray(contact.point),
        thumb: new Vector3().fromArray(contact.thumb),
        direction: new Vector3().fromArray(contact.direction),
      } };
    }
    return { x, z, yaw, sitting, lean, walkSpeed, seat };
  }

  function applyObjects(state) {
    for (const [dishId, dish] of dishes) {
      const source = state.dishes[dishId];
      if (!source || !Array.isArray(source.position) || source.position.length !== 3) continue;
      dish.object.position.fromArray(source.position);
      if (Number.isFinite(source.rotation_y)) dish.object.rotation.y = source.rotation_y;
      if (Array.isArray(source.slot) && source.slot.length === 3) dish.slot.fromArray(source.slot);
    }
  }

  function applySpeech(value) {
    const next = value && typeof value.text === 'string' ? value : null;
    if (next?.text === speech?.text && next?.remaining_ms === speech?.remaining_ms) return;
    speech = next;
    if (next) showSpeech(next.text, Number.isFinite(next.remaining_ms) ? Math.max(250, next.remaining_ms) : 4500);
    else hideSpeech();
  }

  function applyPayload(payload, { authoritative = false } = {}) {
    if (!payload || typeof payload !== 'object' || !payload.state) return fail('bad_room_state');
    const current = ++generation;
    queue = queue.then(async () => {
      if (current !== generation) return fail('stale_room_state');
      const actors = Object.values(payload.state.actors);
      const actorsByExternalId = new Map(actors.map((actor) => [actor.entity_id, actor]));
      const localActors = Object.fromEntries(actors
        .filter((actor) => actor.local_id === 'resident' || actor.local_id === 'guest')
        .map((actor) => [actor.local_id, { ...actor, connected: true }]));
      const localSeats = payload.state.seats.map((holderId) => actorsByExternalId.get(holderId)?.local_id ?? null);
      for (const actor of actors) {
        if (actor.local_id === 'resident' || actor.local_id === 'guest') {
          await performer(actor.local_id, actor.avatar_id, actor.local_id === 'resident' ? payload.state.identity : null);
        }
      }
      if (current !== generation) return fail('stale_room_state');
      if (!occupancy.restore({ ...payload.state, actors: localActors, seats: localSeats })) return fail('bad_room_checkpoint');
      remoteIdentity = payload.state.identity ?? null;
      remoteActors = localActors;
      remoteDishes = payload.state.dishes;
      for (const actor of actors) {
        poses.set(actor.local_id, authoritative ? canonicalPose(actor) : viewedPose(actor));
        performer(actor.local_id).model.visible = true;
      }
      const present = new Set(actors.map((actor) => actor.local_id));
      for (const localId of ['resident', 'guest']) {
        const model = performer(localId)?.model;
        if (!present.has(localId) && model) model.visible = false;
      }
      applyObjects(payload.state);
      if (typeof payload.status === 'string') showStatus(payload.status);
      applySpeech(payload.speech);
      return success({ role: payload.role, roomId: payload.roomId });
    }).catch(() => fail('room_restore_failed'));
    return queue;
  }

  return {
    captureView,
    captureCheckpoint,
    apply: (payload, options) => applyPayload(payload, options),
    identity: () => remoteIdentity,
    busy: (id) => remoteActors[id]?.busy === true,
    reservedBy: (id) => remoteDishes[id]?.pending ?? null,
  };
}
