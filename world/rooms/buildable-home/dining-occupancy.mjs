import { dishIds, dishIndex } from './dinner-state.mjs';

export function createDiningOccupancy(actorIds) {
  const actors = new Map(actorIds.map((id) => [id, { connected: true, phase: 'standing', seat: null, hand: null, pending: null }]));
  const seats = [null, null];
  const dishes = new Map(dishIds.map((id) => [id, { holder: null, pending: null }]));
  const sessions = new Map(actorIds.map((id) => [id, new Map()]));
  let revision = 0;

  function problem(actorId, action, target, completing = false) {
    const actor = actors.get(actorId);
    if (!actor?.connected) return 'invalid-session';
    if (actor.pending || completing) return 'actor-busy';
    if (action === 'approach') {
      if (target !== 0 && target !== 1) return 'invalid-seat';
      if (seats[target] !== null) return 'seat-in-use';
      if (actor.phase !== 'standing') return 'wrong-phase';
    } else if (action === 'sit') {
      if (actor.phase !== 'at-chair') return 'wrong-phase';
      if (target != null && target !== actor.seat) return 'seat-out-of-reach';
    } else if (action === 'stand') {
      if (actor.phase !== 'seated') return 'wrong-phase';
      if (target != null && target !== actor.seat) return 'seat-out-of-reach';
      if (actor.hand) return 'hand-busy';
    } else if (action === 'take' || action === 'place') {
      const dish = dishes.get(target);
      if (actor.phase !== 'seated' || !dish) return 'wrong-phase';
      if (dish.pending || dish.holder && dish.holder !== actorId) return 'dish-in-use';
      if (action === 'take' && actor.hand) return 'hand-busy';
      if (action === 'place' && actor.hand !== target) return 'not-held';
      if (dishIndex(target) !== actor.seat) return 'dish-out-of-reach';
    } else {
      return 'unknown-action';
    }
    return null;
  }

  function request(actorId, requestId, action, target, completing = false, { reserveOnArrival = false } = {}) {
    const actor = actors.get(actorId);
    if (!actor?.connected || typeof requestId !== 'string' || !requestId) return { ok: false, reason: 'invalid-session' };
    const seen = sessions.get(actorId);
    const prior = seen.get(requestId);
    if (prior) return { ...prior, duplicate: true };
    const finish = (result) => { seen.set(requestId, result); return result; };
    const reason = problem(actorId, action, target, completing);
    if (reason) return finish({ ok: false, reason });
    if (action === 'approach' && !reserveOnArrival) {
      seats[target] = actorId;
      actor.seat = target;
    } else if (action === 'take' || action === 'place') {
      dishes.get(target).pending = actorId;
    }
    const token = Object.freeze({ actorId, action, target, seat: action === 'approach' ? target : actor.seat, requestId,
      ...(action === 'approach' && reserveOnArrival ? { reserveOnArrival: true } : {}),
    });
    actor.pending = token;
    revision += 1;
    return finish({ ok: true, token });
  }

  function settle(token, commit) {
    const actor = actors.get(token?.actorId);
    if (!actor || actor.pending !== token) return { ok: false, reason: 'invalid-session' };
    const { actorId, action, target } = token;
    let reason;
    if (action === 'approach') {
      if (token.reserveOnArrival && commit && seats[target] !== null) {
        commit = false;
        reason = 'seat-in-use';
      }
      if (commit) {
        seats[target] = actorId;
        actor.seat = target;
        actor.phase = 'at-chair';
      } else if (!token.reserveOnArrival) {
        seats[target] = null;
        actor.seat = null;
      }
    } else if (action === 'sit' && commit) {
      actor.phase = 'seated';
    } else if (action === 'stand' && commit) {
      seats[actor.seat] = null;
      actor.seat = null;
      actor.phase = 'standing';
    } else if (action === 'take' || action === 'place') {
      const dish = dishes.get(target);
      if (commit) {
        const taking = action === 'take';
        actor.hand = taking ? target : null;
        dish.holder = taking ? actorId : null;
      }
      dish.pending = null;
    }
    actor.pending = null;
    revision += 1;
    return { ok: commit, ...(reason ? { reason } : {}) };
  }

  function leave(actorId) {
    const actor = actors.get(actorId);
    if (!actor?.connected) return false;
    if (actor.pending) settle(actor.pending, false);
    if (actor.seat !== null) seats[actor.seat] = null;
    if (actor.hand) dishes.get(actor.hand).holder = null;
    Object.assign(actor, { connected: false, phase: 'standing', seat: null, hand: null });
    revision += 1;
    return true;
  }

  function reconnect(actorId) {
    const actor = actors.get(actorId);
    if (!actor || actor.connected) return false;
    actor.connected = true;
    revision += 1;
    return true;
  }

  function snapshot() {
    return {
      revision,
      seats: [...seats],
      actors: Object.fromEntries([...actors].map(([id, actor]) => [id, { ...actor }])),
      dishes: Object.fromEntries([...dishes].map(([id, dish]) => [id, { ...dish }])),
    };
  }

  function restore(state) {
    if (!state || typeof state !== 'object') return false;
    const { actors: sourceActors = {}, seats: nextSeats, dishes: nextDishes = {} } = state;
    if (!Array.isArray(nextSeats) || nextSeats.length !== seats.length) return false;
    const nextActors = new Map();
    for (const actorId of actorIds) {
      const source = sourceActors[actorId] ?? { connected: false, phase: 'standing', seat: null, hand: null };
      const phase = ['standing', 'at-chair', 'seated'].includes(source.phase) ? source.phase : 'standing';
      const seat = source.seat === 0 || source.seat === 1 ? source.seat : null;
      const hand = typeof source.hand === 'string' && nextDishes[source.hand] ? source.hand : null;
      if (phase !== 'standing' && seat === null) return false;
      if (phase === 'seated' && source.hand && !hand) return false;
      nextActors.set(actorId, { connected: source.connected === true, phase, seat, hand, pending: null });
    }
    const restoredSeats = nextSeats.map((actorId) => nextActors.has(actorId) ? actorId : null);
    for (const actorId of actorIds) {
      const actor = nextActors.get(actorId);
      if (actor.seat !== null && restoredSeats[actor.seat] !== actorId) return false;
      if (actor.hand && nextDishes[actor.hand]?.holder !== actorId) return false;
    }
    const restoredDishes = new Map();
    for (const [dishId, dish] of dishes) {
      const source = nextDishes[dishId];
      const holder = nextActors.has(source?.holder) ? source.holder : null;
      if (holder) {
        const actor = nextActors.get(holder);
        if (actor.hand !== dishId) return false;
      }
      restoredDishes.set(dishId, { holder, pending: null });
    }
    for (const [actorId, actor] of nextActors) {
      Object.assign(actors.get(actorId), actor);
      const session = sessions.get(actorId);
      session?.clear();
    }
    seats.splice(0, seats.length, ...restoredSeats);
    for (const [dishId, dish] of restoredDishes) Object.assign(dishes.get(dishId), dish);
    revision = Math.max(revision + 1, Number.isSafeInteger(state.revision) ? state.revision : 0);
    return true;
  }

  return { request, problem, settle, leave, reconnect, restore, snapshot };
}
