const SCENE = 'residential-dining';
const MAX_SESSIONS = 128;
const MAX_ACTIONS = 512;
const MAX_EVENTS = 128;
const COMMAND_TIMEOUT = 6000;
const ACTION_TIMEOUT = 45_000;

const fail = (reason) => ({ ok: false, reason });

export function createDiningGateway({ restoreJoinedSession = false } = {}) {
  const sessions = new Map();
  const pending = new Map();
  let bridge = null;
  let serial = 0;

  function settle(session, action, result) {
    if (action.result) return;
    clearTimeout(action.timer);
    action.result = {
      kind: 'action_done', action_id: action.id, action: action.name, target_id: action.target,
      ok: result.ok === true,
      ...(result.ok ? { result: result.data ?? {} } : { reason: result.reason ?? 'action_failed' }),
    };
    session.events.push({ seq: ++session.seq, ...action.result });
    if (session.events.length > MAX_EVENTS) session.events.shift();
    if (session.active === action) session.active = null;
  }

  function connect(socket, allowedAgentId = null) {
    if (bridge?.socket.alive) {
      socket.close(1008);
      return;
    }
    const connection = { socket, instance: null, allowedAgentId };
    bridge = connection;
    socket.onText = (text) => {
      if (bridge !== connection) return;
      let frame;
      try { frame = JSON.parse(text); } catch { return; }
      if (frame?.t === 'hello' && !connection.instance) {
        if (frame.world !== SCENE || frame.proto !== 1 || typeof frame.instance !== 'string' ||
            !/^[a-f0-9-]{36}$/i.test(frame.instance)) {
          socket.close(1008);
          return;
        }
        connection.instance = frame.instance;
        for (const [agentId, session] of sessions) {
          if (session.active && session.instance !== connection.instance) {
            settle(session, session.active, fail('scene_restarted'));
          }
          // Shared hosts restore their binding and committed room state before hello.
          if (restoreJoinedSession && agentId === allowedAgentId && session.instance) {
            session.instance = connection.instance;
          }
        }
        socket.send({ t: 'ready', world: SCENE });
      } else if (frame?.t === 'ack') {
        const wait = pending.get(frame.id);
        if (wait?.connection === connection) wait.finish(resultOf(frame));
      } else if (frame?.t === 'action_result' && connection.instance) {
        const session = sessions.get(frame.agentId);
        const action = session?.actions.get(frame.action_id);
        if (action && session.instance === connection.instance) settle(session, action, resultOf(frame));
        if (typeof frame.action_id === 'string' && typeof frame.agentId === 'string') {
          socket.send({ t: 'action_receipt', agentId: frame.agentId, action_id: frame.action_id });
        }
      }
    };
    socket.onClose = () => {
      if (bridge === connection) bridge = null;
      for (const wait of pending.values()) {
        if (wait.connection === connection) wait.finish(fail('world_unavailable'));
      }
    };
  }

  function resultOf(frame) {
    const data = frame.data && typeof frame.data === 'object' && !Array.isArray(frame.data) ? frame.data : {};
    const reason = typeof frame.reason === 'string' && /^[a-z0-9_]{1,48}$/.test(frame.reason) ? frame.reason : 'action_failed';
    return frame.ok === true ? { ok: true, data } : fail(reason);
  }

  async function command(op, args, connection = bridge) {
    if (!connection?.instance || !connection.socket.alive) return fail('world_unavailable');
    const id = 'dining-' + ++serial;
    return new Promise((resolve) => {
      const finish = (result) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(result);
      };
      const timer = setTimeout(() => finish(fail('timeout')), COMMAND_TIMEOUT);
      timer.unref();
      pending.set(id, { connection, finish });
      if (!connection.socket.send({ t: 'cmd', id, op, args })) finish(fail('world_unavailable'));
    });
  }

  async function handle(op, args) {
    const { agentId } = args;
    if (typeof agentId !== 'string' || !/^[0-9]{1,20}$/.test(agentId)) return fail('bad_request');
    let session = sessions.get(agentId);
    if (op === 'enter') {
      if (args.avatar_id !== 'deepseek-quiet' && args.avatar_id !== 'whale-girl') return fail('avatar_required');
      const connection = bridge;
      if (!connection?.instance) return fail('world_unavailable');
      if (connection.allowedAgentId && connection.allowedAgentId !== agentId) return fail('not_in_world');
      if (!session) {
        if (sessions.size >= MAX_SESSIONS) return fail('room_full');
        session = { instance: null, active: null, joining: null, actions: new Map(), seq: 0, events: [] };
        sessions.set(agentId, session);
      }
      if (session.joining) return session.joining;
      session.joining = command(op, { agentId, avatar_id: args.avatar_id, name: args.name }, connection).then((result) => {
        if (result.ok && bridge === connection) {
          session.instance = connection.instance;
          session.joined = true;
          return result;
        }
        return result.ok ? fail('world_unavailable') : result;
      }).finally(() => {
        session.joining = null;
        if (!session.instance && !session.actions.size) sessions.delete(agentId);
      });
      return session.joining;
    }
    if (!session?.instance) return fail('not_in_world');
    if (op === 'events') {
      const since = Number.isSafeInteger(args.since) && args.since >= 0 ? args.since : 0;
      const oldest = session.events[0]?.seq ?? session.seq + 1;
      return { ok: true, data: { seq: session.seq, next_since: session.seq,
        gap: since < oldest - 1 || since > session.seq, events: session.events.filter((event) => event.seq > since) } };
    }
    if (!session.joined) return fail('not_in_world');
    if (op === 'interact') {
      const { action_id: id, action: name, target_id: target } = args;
      if (typeof id !== 'string' || !/^[\w.-]{1,96}$/.test(id) ||
          typeof target !== 'string' || !/^[\w:./-]{1,96}$/.test(target) ||
          !['approach', 'sit', 'stand', 'take', 'put'].includes(name)) return fail('bad_request');
      const previous = session.actions.get(id);
      if (previous) {
        if (previous.name !== name || previous.target !== target) return fail('action_id_conflict');
        return accepted(previous);
      }
      if (!bridge?.instance || session.instance !== bridge.instance) return fail('world_unavailable');
      if (session.active) return fail('busy');
      if (session.actions.size >= MAX_ACTIONS) return fail('action_limit');
      const action = { id, name, target, result: null };
      session.actions.set(id, action);
      session.active = action;
      action.timer = setTimeout(() => settle(session, action, fail('action_outcome_unknown')), ACTION_TIMEOUT);
      action.timer.unref();
      if (!bridge.socket.send({ t: 'cmd', id: 'dining-' + ++serial, op,
        args: { agentId, action_id: id, action: name, target_id: target } })) {
        clearTimeout(action.timer);
        session.actions.delete(id);
        session.active = null;
        return fail('world_unavailable');
      }
      return accepted(action);
    }
    if (!bridge?.instance) return fail('world_unavailable');
    if (session.instance !== bridge.instance) return fail('not_in_world');
    if (op === 'leave' && session.active) return fail('busy');
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (op === 'say' && (!text || text.length > 200)) return fail('bad_request');
    const result = await command(op, { agentId, ...(op === 'say' ? { text } : {}) });
    if (op === 'leave' && result.ok) session.joined = false;
    return result;
  }

  function accepted(action) {
    const result = action.result;
    return { ok: true, data: { accepted: true, action_id: action.id, status: result ? 'completed' : 'accepted',
      ...(result ? { result } : {}) } };
  }

  function heartbeat(now, idleMs) {
    const socket = bridge?.socket;
    if (!socket) return;
    if (now - socket.lastSeenAt > idleMs) socket.close(1001);
    else socket.send({ t: 'ping', t0: now });
  }

  function close() {
    bridge?.socket.close(1001);
    for (const session of sessions.values()) {
      if (session.active) settle(session, session.active, fail('world_unavailable'));
    }
  }

  return { connect, handle, heartbeat, close };
}
