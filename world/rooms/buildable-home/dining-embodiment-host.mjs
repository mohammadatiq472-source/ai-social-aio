const scene = 'residential-dining';
const resident = 'resident';
const guest = 'guest';
const guestId = 'p:guest';
const chairActions = ['approach', 'sit', 'stand'];
const dishActions = ['take', 'put'];
export const diningSeatId = (index) => index === null ? null : `seat:${index}`;
const roomAction = (action) => action === 'put' ? 'place' : action;
const fail = (reason) => ({ ok: false, reason: reason.replaceAll('-', '_') });
const success = (data) => ({ ok: true, data });

export function createDiningEmbodimentHost({
  occupancy, seats, dishes, poses, motions, request, loadAvatar, activateResident, releaseResident, showSpeech, recordExecution,
}) {
  let binding = null;
  const requests = new Map();

  function inRoom(agentId) {
    return binding?.ready && binding.agentId === agentId;
  }

  function problem(action, target) {
    if (!binding.actions.includes(action)) return 'unsupported_action';
    const denied = occupancy.problem(resident, roomAction(action), target, motions.has(resident));
    if (denied || action === 'approach') return denied;
    const { x, z } = poses.get(resident);
    const seat = seats[typeof target === 'number' ? target : Number(target[0])];
    const anchor = action === 'sit' ? seat.standing : seat;
    return Math.hypot(x - anchor.x, z - anchor.z) <= .08 ? null : 'target_out_of_reach';
  }

  function state({ agentId } = {}) {
    if (!inRoom(agentId)) return fail('not_in_world');
    const snapshot = occupancy.snapshot();
    const actor = snapshot.actors.resident;
    const pose = poses.get(resident);
    const distance = (at) => Math.hypot(pose.x - at.x, pose.z - at.z);
    const ownerId = (id) => id === resident ? binding.entityId : id === guest ? guestId : null;
    const seatLabel = (index) => index === 0 ? '左席' : '右席';
    const describe = (id, kind, name, at, occupiedBy, occupancyState, candidates, target) => ({
      id, kind, name, position: [at.x, at.y, at.z], distance_m: distance(at),
      actions: candidates.filter((action) => !problem(action, target)),
      occupancy: occupancyState, occupied_by: ownerId(occupiedBy),
    });
    const interactables = seats.map((seat, index) => {
      const owner = snapshot.seats[index];
      const occupancyState = !owner ? 'free' : snapshot.actors[owner].phase === 'seated' ? 'occupied' : 'reserved';
      return describe(diningSeatId(index), 'seat', seatLabel(index), seat.standing, owner, occupancyState, chairActions, index);
    });
    for (const [id, dish] of dishes) {
      const { holder, pending } = snapshot.dishes[id];
      const inMotion = pending || [...motions.values()].find(({ token }) => token.target === id)?.token.actorId;
      const kind = dish.type;
      const name = seatLabel(Number(id[0])) + (kind === 'cup' ? '水杯' : '餐盘');
      interactables.push(describe(id, kind, name, dish.object.position, holder ?? inMotion,
        holder ? 'held' : inMotion ? 'reserved' : 'free', dishActions, id));
    }
    const actorDetails = (id, entityId, name) => {
      const { x, z, yaw } = poses.get(id);
      const { phase, seat, hand } = snapshot.actors[id];
      return { entity_id: entityId, name, position: [x, 0, z], yaw, phase,
        current_seat_id: diningSeatId(seat), held_item_id: hand, busy: motions.has(id) };
    };
    return success({
      scene, entity_id: binding.entityId, avatar_id: binding.avatarId, avatar_ready: true, revision: snapshot.revision,
      self: actorDetails(resident, binding.entityId, binding.name),
      people: snapshot.actors.guest.connected ? [actorDetails(guest, guestId, '第二位住客')] : [],
      interactables,
    });
  }

  function enter({ agentId, name, avatar_id: avatarId } = {}) {
    if (typeof agentId !== 'string' || !/^\d{1,20}$/.test(agentId)) return fail('bad_request');
    if (avatarId !== 'deepseek-quiet' && avatarId !== 'whale-girl') return fail('avatar_required');
    if (binding) {
      if (binding.agentId !== agentId) return fail('room_full');
      if (binding.avatarId !== avatarId) return fail('avatar_conflict');
      return binding.ready ? state({ agentId }) : binding.entry;
    }
    const label = typeof name === 'string' ? name.trim().slice(0, 80) : '';
    const next = { agentId, entityId: `a:aio:${agentId}`, avatarId, name: label || '住客', ready: false };
    binding = next;
    next.entry = Promise.resolve().then(async () => {
      try {
        const avatar = await loadAvatar(avatarId);
        if (binding !== next) return fail('not_in_world');
        if (!avatar) return fail('avatar_unavailable');
        if (!activateResident(avatar, next.name)) return fail('busy');
        next.actions = avatar.actions;
        next.ready = true;
        return state({ agentId });
      } catch {
        return fail('avatar_unavailable');
      } finally {
        if (!next.ready && binding === next) binding = null;
      }
    });
    return next.entry;
  }

  function interact({ agentId, action_id: actionId, action, target_id: id } = {}) {
    if (!inRoom(agentId)) return fail('not_in_world');
    if (typeof actionId !== 'string' || !/^[\w.-]{1,96}$/.test(actionId) || typeof id !== 'string') return fail('bad_request');
    if (!requests.has(agentId)) requests.set(agentId, new Map());
    const history = requests.get(agentId);
    const prior = history.get(actionId);
    if (prior) return prior.action === action && prior.id === id ? prior.result : fail('action_id_conflict');

    let target;
    if (chairActions.includes(action)) target = seats.findIndex((_, i) => diningSeatId(i) === id);
    else if (dishActions.includes(action) && dishes.has(id)) target = id;
    const reason = !chairActions.includes(action) && !dishActions.includes(action) ? 'unknown_action'
      : target === -1 || target === undefined ? 'invalid_target' : problem(action, target);
    let result;
    if (reason) {
      result = fail(reason);
    } else {
      const intent = request(resident, roomAction(action), target, `aio:${agentId}:${actionId}`, { reserveOnArrival: true });
      result = intent.ok ? new Promise((resolve) => {
        motions.get(resident).finish = (failure, contact) => {
          if (failure) resolve(fail(failure));
          else resolve(success({ ...state({ agentId }).data, action_id: actionId, action, target_id: id,
            ...(contact ? { contact } : {}),
          }));
        };
        recordExecution(agentId, actionId);
      }) : fail(intent.reason);
    }
    history.set(actionId, { action, id, result });
    return result;
  }

  function say({ agentId, text } = {}) {
    if (!inRoom(agentId)) return fail('not_in_world');
    const message = typeof text === 'string' ? text.trim() : '';
    if (!message || message.length > 200) return fail('bad_request');
    showSpeech(message);
    return success({ entity_id: binding.entityId });
  }

  function leave({ agentId } = {}) {
    if (!binding || binding.agentId !== agentId) return fail('not_in_world');
    const { entityId, ready } = binding;
    binding = null;
    if (ready) releaseResident();
    return success({ entity_id: entityId });
  }

  function residentIdentity() {
    if (!binding?.ready) return null;
    const { agentId, entityId, avatarId, name } = binding;
    return { agentId, entityId, avatarId, name };
  }

  function restoreIdentity(restored) {
    const agentId = restored?.agentId;
    const avatarId = restored?.avatar_id ?? restored?.avatarId;
    if (typeof agentId !== 'string' || !/^\d{1,20}$/.test(agentId) ||
        (avatarId !== 'deepseek-quiet' && avatarId !== 'whale-girl')) return fail('bad_room_checkpoint');
    if (binding) {
      if (binding.agentId !== agentId || binding.avatarId !== avatarId) return fail('avatar_conflict');
      return binding.ready ? state({ agentId }) : binding.entry;
    }
    const label = typeof restored.name === 'string' ? restored.name.trim().slice(0, 80) : '';
    const next = { agentId, entityId: `a:aio:${agentId}`, avatarId, name: label || '住客', ready: false };
    binding = next;
    next.entry = Promise.resolve().then(async () => {
      try {
        const avatar = await loadAvatar(avatarId);
        if (binding !== next) return fail('not_in_world');
        if (!avatar || !activateResident(avatar, next.name)) return fail('avatar_unavailable');
        next.actions = avatar.actions;
        next.ready = true;
        return state({ agentId });
      } catch {
        return fail('avatar_unavailable');
      } finally {
        if (!next.ready && binding === next) binding = null;
      }
    });
    return next.entry;
  }

  return { host: { enter, state, interact, say, leave }, residentIdentity, restoreIdentity };
}
