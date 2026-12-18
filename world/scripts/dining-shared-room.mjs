import { randomBytes } from 'node:crypto';
import { createDiningGateway } from './dining-agent-gateway.mjs';

const WORLD = 'residential-dining';
const MAX_ROOMS = 128;
const MAX_SOCKETS = MAX_ROOMS * 4;
const MAX_GUEST_ACTIONS = 512;
const MAX_STATE_BYTES = 128 * 1024;
const GUEST_VIEW_BACKLOG = 256 * 1024;
const HELLO_TIMEOUT = 10_000;
const ACTION_TIMEOUT = 45_000;
const VACANT_ROOM_TTL = 30 * 60_000;
const OPS = new Set(['enter', 'state', 'events', 'interact', 'say', 'leave']);

const fail = (reason) => ({ ok: false, reason });
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const validAgent = (id) => matches(id, /^[0-9]{1,20}$/);
const validRuntime = (id) => matches(id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);

function validGuestIntent({ id, action, target }) {
  if (!matches(id, /^[\w.-]{1,96}$/)) return false;
  switch (action) {
    case 'join':
    case 'leave': return target === null;
    case 'approach': return target === 0 || target === 1;
    case 'sit':
    case 'stand': return target === null || target === 0 || target === 1;
    case 'take':
    case 'place': return matches(target, /^[01]:(cup|plate)$/);
    default: return false;
  }
}

export function createDiningSharedGateway() {
  const rooms = new Map();
  const resumes = new Map();
  const connections = new Set();
  let closed = false;

  function lookupResume(resume) {
    return matches(resume, /^[A-Za-z0-9_-]{43}$/) ? resumes.get(resume) : undefined;
  }

  function authorizeResume(resume) {
    const slot = lookupResume(resume);
    return slot ? { agentId: slot.room.agentId } : null;
  }

  function send(slot, frame) {
    return slot?.connection?.socket.send(frame) ?? false;
  }

  function flushView(room) {
    const guest = room.guest?.connection;
    if (!guest || !room.view || guest.seenView === room.view ||
        guest.socket.bufferedAmount >= GUEST_VIEW_BACKLOG) return;
    if (guest.socket.send({ t: 'room_view', view: room.view })) guest.seenView = room.view;
  }

  function settleGuest(room, action, result) {
    if (action.result) return;
    const reason = matches(result.reason, /^[a-z0-9_-]{1,48}$/) ? result.reason : 'action_failed';
    action.result = { t: 'guest_result', id: action.id, ok: result.ok === true,
      ...(result.ok === true ? {} : { reason }) };
    room.pendingGuest.delete(action.id);
    send(room.guest, action.result);
  }

  function guestAction(room, frame, socket) {
    if (!validGuestIntent(frame)) return;
    const { id, action, target } = frame;
    const previous = room.guestActions.get(id);
    if (previous) {
      if (previous.action !== action || previous.target !== target) {
        socket.close(1008);
      } else if (previous.result) {
        socket.send(previous.result);
      }
      return;
    }
    if (room.guestActions.size >= MAX_GUEST_ACTIONS) {
      socket.send({ t: 'guest_result', id, ok: false, reason: 'action_limit' });
      return;
    }
    const host = room.host.connection;
    const intent = { id, action, target, deadline: Date.now() + ACTION_TIMEOUT, result: null };
    room.guestActions.set(id, intent);
    room.pendingGuest.set(id, intent);
    if (!host?.ready || !host.socket.send({ t: 'guest_action', id, action, target })) {
      settleGuest(room, intent, fail('world_unavailable'));
    }
  }

  function hostFrame(room, connection, frame, text) {
    const { socket, hostBridge } = connection;
    if (frame.t === 'hello' && !connection.ready) {
      if (frame.instance !== room.host.runtimeId || frame.proto !== 1 || frame.world !== WORLD) {
        socket.close(1008);
        return;
      }
      connection.ready = true;
      hostBridge.onText(JSON.stringify(frame));
      send(room.host, { t: 'guest_presence', present: Boolean(room.guest) });
      return;
    }
    if (!connection.ready) return;
    if (frame.t === 'ack' || (frame.t === 'action_result' && frame.agentId === room.agentId)) {
      hostBridge.onText(JSON.stringify(frame));
    } else if (frame.t === 'room_view' && record(frame.view) && Buffer.byteLength(text) <= MAX_STATE_BYTES) {
      room.view = frame.view;
      flushView(room);
    } else if (frame.t === 'room_checkpoint' && record(frame.checkpoint) && Buffer.byteLength(text) <= MAX_STATE_BYTES) {
      room.checkpoint = frame.checkpoint;
    } else if (frame.t === 'guest_result') {
      const action = room.pendingGuest.get(frame.id);
      if (action && typeof frame.ok === 'boolean') settleGuest(room, action, frame);
    }
  }

  function freshRole(room, clientId) {
    const previous = [room.host, room.guest].find((slot) => slot?.clientId === clientId);
    if (previous) return previous.connection ? null : previous.role;
    if (!room.host?.connection) return 'host';
    return room.guest?.connection ? null : 'guest';
  }

  function admit(connection, agentId, resumed, frame) {
    const { socket } = connection;
    if (frame?.t !== 'room_hello' || frame.proto !== 2 ||
        !matches(frame.clientId, /^[\w.-]{1,96}$/) || !validRuntime(frame.runtimeId) ||
        (resumed && (lookupResume(resumed.resume) !== resumed || resumed.clientId !== frame.clientId))) {
      socket.close(1008);
      return;
    }
    let room = rooms.get(agentId);
    if (!room) {
      if (rooms.size >= MAX_ROOMS) return socket.close(1013);
      room = { agentId, id: `${WORLD}:${agentId}`, rpc: createDiningGateway({ restoreJoinedSession: true }),
        host: null, guest: null, view: null, checkpoint: null, vacantAt: null,
        guestActions: new Map(), pendingGuest: new Map() };
      rooms.set(agentId, room);
    }
    const role = resumed?.role ?? freshRole(room, frame.clientId);
    if (!role) return socket.close(1008);
    const previous = room[role];
    // A fresh takeover must create a new runtime as well as a new credential.
    if (!resumed && previous && (previous.runtimeId === frame.runtimeId ||
        previous.retiredRuntimes.includes(frame.runtimeId))) return socket.close(1008);
    const slot = resumed ?? { room, role, clientId: frame.clientId, resume: randomBytes(32).toString('base64url'),
      runtimeId: previous?.runtimeId ?? null, retiredRuntimes: previous?.retiredRuntimes ?? [], connection: null };
    if (slot.retiredRuntimes.includes(frame.runtimeId)) return socket.close(1008);
    // The signed owner is unchanged, so a fresh connection keeps the guest's state and action history.
    if (!resumed && previous) resumes.delete(previous.resume);
    slot.connection?.socket.close(1001);
    if (slot.runtimeId && slot.runtimeId !== frame.runtimeId) {
      slot.retiredRuntimes.push(slot.runtimeId);
      if (slot.retiredRuntimes.length > 32) slot.retiredRuntimes.shift();
      if (role === 'host') {
        for (const action of room.pendingGuest.values()) settleGuest(room, action, fail('scene_restarted'));
      }
    }
    room[role] = slot;
    room.vacantAt = null;
    slot.runtimeId = frame.runtimeId;
    slot.connection = connection;
    connection.slot = slot;
    resumes.set(slot.resume, slot);

    if (role === 'host') {
      const hostBridge = {
        get alive() { return socket.alive; },
        send: (outgoing) => socket.send(outgoing),
        close: (code) => socket.close(code),
      };
      connection.hostBridge = hostBridge;
      room.rpc.connect(hostBridge, agentId);
    } else {
      connection.seenView = room.view;
    }
    socket.send({ t: 'room_ready', role, roomId: room.id, resume: slot.resume,
      checkpoint: role === 'host' ? room.checkpoint : null, view: role === 'guest' ? room.view : null });
    if (role === 'guest' && room.host.connection?.ready) {
      send(room.host, { t: 'guest_presence', present: true });
    }
  }

  // The upgrade route verifies fresh scoped tickets. A supplied resume is always checked here too.
  function connect(socket, { agentId, resume } = {}) {
    const resumed = resume == null ? null : lookupResume(resume);
    if (closed || !validAgent(agentId) || (resume != null && resumed?.room.agentId !== agentId)) {
      socket.close(1008);
      return;
    }
    if (connections.size >= MAX_SOCKETS) return socket.close(1013);
    const connection = { socket, openedAt: Date.now(), slot: null, ready: false };
    connections.add(connection);
    socket.onClose = () => {
      connections.delete(connection);
      const { slot } = connection;
      if (slot?.connection === connection) {
        slot.connection = null;
        const { room } = slot;
        if (!room.host.connection && !room.guest?.connection) room.vacantAt = Date.now();
      }
      connection.hostBridge?.onClose();
    };
    socket.onText = (text) => {
      if (!socket.alive) return;
      let frame;
      try { frame = JSON.parse(text); } catch { return; }
      const { slot } = connection;
      if (!slot) return admit(connection, agentId, resumed, frame);
      if (slot.connection !== connection || !record(frame)) return;
      if (slot.role === 'host') hostFrame(slot.room, connection, frame, text);
      else if (frame.t === 'guest_action') guestAction(slot.room, frame, socket);
    };
  }

  async function handle(op, args) {
    if (!validAgent(args?.agentId) || !OPS.has(op)) return fail('bad_request');
    const room = rooms.get(args.agentId);
    if (!room) return fail(op === 'enter' ? 'world_unavailable' : 'not_in_world');
    const result = await room.rpc.handle(op, args);
    if (op !== 'state' || !result.ok) return result;
    return { ok: true, data: { ...result.data, room_id: room.id, role: 'host' } };
  }

  function heartbeat(now, idleMs) {
    for (const { socket, openedAt, slot, ready } of connections) {
      const awaitingHello = !slot || (slot.role === 'host' && !ready);
      if (now - socket.lastSeenAt > idleMs || (awaitingHello && now - openedAt > HELLO_TIMEOUT)) {
        socket.close(1001);
      } else {
        socket.send({ t: 'ping', t0: now });
      }
    }
    for (const room of rooms.values()) {
      if (room.vacantAt !== null && now - room.vacantAt >= VACANT_ROOM_TTL) {
        resumes.delete(room.host.resume);
        if (room.guest) resumes.delete(room.guest.resume);
        room.rpc.close();
        rooms.delete(room.agentId);
        continue;
      }
      for (const action of room.pendingGuest.values()) {
        if (now >= action.deadline) settleGuest(room, action, fail('action_outcome_unknown'));
      }
      flushView(room);
    }
  }

  function close() {
    closed = true;
    for (const { socket } of connections) socket.close(1001);
    for (const { rpc } of rooms.values()) rpc.close();
    resumes.clear();
    rooms.clear();
  }

  return { authorizeResume, connect, handle, hasRoom: (agentId) => rooms.has(agentId), heartbeat, close };
}
