/** The dining simulation owns actions and state. This adapter transports command results. */
export function connectEmbodiedDining(host, handlers = {}, location = window.location) {
  const query = new URLSearchParams(location.search);
  const fragment = new URLSearchParams(location.hash.slice(1));
  const shared = query.get('shared') === '1';
  const address = query.get('bridge');
  const token = fragment.get('bridgeToken') ?? query.get('bridgeToken');
  if (!address || (!token && !shared)) return null;
  const target = new URL(address, location.href);
  if (target.protocol === 'http:') target.protocol = 'ws:';
  if (target.protocol === 'https:') target.protocol = 'wss:';
  if (target.protocol !== 'ws:' && target.protocol !== 'wss:') throw new Error('Invalid dining bridge URL');
  const gatewayOrigin = target.origin;
  const runtimeId = crypto.randomUUID();
  const unconfirmed = new Map();
  const guestPending = new Map();
  const guestResults = new Map();
  const ops = new Set(['enter', 'state', 'interact', 'say', 'leave']);
  let clientId = null;
  let role = null;
  let roomId = null;
  let socket = null;
  let retry = null;
  let attempts = 0;
  let ready = false;
  let hadReady = false;
  let closed = false;
  let resumeRejected = false;
  let usedResume = false;
  let attemptUsedResume = false;
  let attemptReady = false;
  let memoryResume = null;
  let pendingRoomView = null;
  let initializingRoomView = false;

  function ticketAgentId(value) {
    const [payload] = String(value ?? '').split('.');
    if (!payload) return null;
    try {
      const padded = payload.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - payload.length % 4) % 4);
      const claim = JSON.parse(atob(padded));
      return /^[0-9]{1,20}$/.test(claim?.agentId) ? claim.agentId : null;
    } catch {
      return null;
    }
  }

  const scopeAgent = ticketAgentId(token) ?? 'unknown';
  const storagePrefix = `aio:residential-dining-shared:${gatewayOrigin}:${scopeAgent}`;
  const resumeKey = `${storagePrefix}:resume`;
  const clientIdKey = `${storagePrefix}:client`;

  function readResume() {
    if (memoryResume && /^[A-Za-z0-9_-]{43}$/.test(memoryResume)) return memoryResume;
    try {
      const value = JSON.parse(sessionStorage.getItem(resumeKey) ?? 'null');
      if (/^[A-Za-z0-9_-]{43}$/.test(value?.resume)) {
        memoryResume = value.resume;
        return memoryResume;
      }
    } catch {
      /* Fall through: only sessionStorage is unavailable, not this runtime. */
    }
    return null;
  }

  function saveResume(value, nextRoomId) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(value ?? '') || !nextRoomId) return;
    memoryResume = value;
    try {
      sessionStorage.setItem(resumeKey, JSON.stringify({ resume: value, roomId: nextRoomId }));
      sessionStorage.setItem(`${storagePrefix}:room:${nextRoomId}`, value);
      for (let index = sessionStorage.length - 1; index >= 0; index--) {
        const key = sessionStorage.key(index);
        if (key?.startsWith(`${storagePrefix}:room:`) && key !== `${storagePrefix}:room:${nextRoomId}`) {
          sessionStorage.removeItem(key);
        }
      }
    } catch { /* Private browsing can deny sessionStorage; reconnect will use the current short ticket. */ }
  }

  function readClientId() {
    try {
      const existing = sessionStorage.getItem(clientIdKey);
      if (/^[\w.-]{1,96}$/.test(existing ?? '')) return existing;
      const created = crypto.randomUUID();
      sessionStorage.setItem(clientIdKey, created);
      return created;
    } catch {
      return crypto.randomUUID();
    }
  }

  function connectUrl() {
    const url = new URL(target.href);
    url.pathname = '/bridge/residential-dining';
    url.search = '';
    url.hash = '';
    if (shared) {
      url.searchParams.set('shared', '1');
      const resume = resumeRejected ? null : readResume();
      usedResume = Boolean(resume);
      attemptUsedResume = usedResume;
      attemptReady = false;
      if (resume) url.searchParams.set('resume', resume);
      else if (token) url.searchParams.set('token', token);
    } else {
      url.searchParams.set('token', token);
    }
    return url;
  }

  function send(frame) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
  }

  function receiptKey(frame) {
    return frame.agentId + ':' + frame.action_id;
  }

  function guestResult(frame) {
    const pending = guestPending.get(frame.id);
    const result = frame.ok === true ? { ok: true } : { ok: false, reason: frame.reason ?? 'action_failed' };
    guestPending.delete(frame.id);
    pending?.resolve(result);
    handlers.onGuestResult?.({ ...frame, ...result });
    return result;
  }

  function failGuestPending(reason = 'result_unknown') {
    for (const [id, pending] of guestPending) {
      pending.resolve({ ok: false, reason });
      handlers.onGuestResult?.({ t: 'guest_result', id, ok: false, reason });
    }
    guestPending.clear();
  }

  function guestAction(action, target = null) {
    const id = `guest-${crypto.randomUUID()}`;
    const frame = { t: 'guest_action', id, action, target };
    const promise = new Promise((resolve) => guestPending.set(id, { resolve, frame }));
    send(frame);
    const timer = setTimeout(() => {
      const pending = guestPending.get(id);
      if (pending) {
        guestPending.delete(id);
        const result = { ok: false, reason: 'action_outcome_unknown' };
        pending.resolve(result);
        handlers.onGuestResult?.({ ...frame, ...result });
      }
    }, 46_000);
    void promise.finally(() => clearTimeout(timer));
    return promise;
  }

  async function receiveGuestAction(frame) {
    const previous = guestResults.get(frame.id);
    if (previous) {
      if (previous.action !== frame.action || previous.target !== frame.target) {
        socket?.close(4001);
        return { ok: false, reason: 'action_id_conflict' };
      }
      return previous.result;
    }
    const result = await handlers.onGuestAction?.(frame) ?? { ok: false, reason: 'action_failed' };
    const settled = result.ok === true ? { ok: true } : { ok: false, reason: result.reason ?? 'action_failed' };
    guestResults.set(frame.id, { id: frame.id, action: frame.action, target: frame.target, result: settled });
    if (guestResults.size > 512) guestResults.delete(guestResults.keys().next().value);
    return settled;
  }

  async function run(frame) {
    const { op, args, id } = frame;
    if (!ops.has(op) || !args || typeof args !== 'object' || typeof id !== 'string') return;
    let result;
    try {
      result = await host[op](args);
    } catch {
      result = { ok: false, reason: 'room_error' };
    }
    const outcome = result?.ok === true
      ? { ok: true, data: result.data ?? {} }
      : { ok: false, reason: result?.reason ?? 'action_failed' };
    if (shared && outcome.ok && (op === 'enter' || op === 'leave')) {
      handlers.publishCheckpoint?.();
      handlers.publishView?.();
    }
    if (op === 'interact') {
      const receipt = { t: 'action_result', action_id: args.action_id, agentId: args.agentId, ...outcome };
      unconfirmed.set(receiptKey(receipt), receipt);
      if (ready) send(receipt);
    } else {
      send({ t: 'ack', id, ...outcome });
    }
  }

  function open() {
    if (closed || navigator.onLine === false || socket?.readyState === WebSocket.OPEN ||
        socket?.readyState === WebSocket.CONNECTING) return;
    const current = new WebSocket(connectUrl());
    pendingRoomView = null;
    initializingRoomView = false;
    socket = current;
    current.addEventListener('open', () => {
      clientId ??= readClientId();
      send(shared ? { t: 'room_hello', proto: 2, clientId, runtimeId } : { t: 'hello', world: 'residential-dining', proto: 1, instance: runtimeId });
    });
    current.addEventListener('message', async (event) => {
      if (socket !== current) return;
      let frame;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (frame?.t === 'ping') {
        send({ t: 'pong', t0: frame.t0 });
        return;
      }
      if (!shared) {
        if (frame?.t === 'ready') {
          ready = true;
          attempts = 0;
          for (const result of unconfirmed.values()) send(result);
        } else if (frame?.t === 'action_receipt') {
          unconfirmed.delete(receiptKey(frame));
        } else if (ready && frame?.t === 'cmd') {
          void run(frame);
        }
        return;
      }
      if (frame?.t === 'room_ready') {
        attemptReady = true;
        role = frame.role;
        roomId = frame.roomId;
        pendingRoomView = null;
        initializingRoomView = true;
        saveResume(frame.resume, roomId);
        const restore = !hadReady || role === 'guest';
        try {
          await handlers.onRoomReady?.({ frame, role, roomId, restore });
          if (socket !== current) return;
          if (role === 'host') {
            initializingRoomView = false;
            send({ t: 'hello', world: 'residential-dining', proto: 1, instance: runtimeId });
          }
          if (role === 'guest') {
            const latestView = pendingRoomView;
            pendingRoomView = null;
            initializingRoomView = false;
            if (latestView !== null) await handlers.onView?.(latestView);
            if (socket !== current) return;
          }
        } catch {
          initializingRoomView = false;
          current.close(4000);
          return;
        }
        if (role === 'guest') {
          ready = true;
          handlers.onRole?.({ role, roomId, connected: true });
        }
        hadReady = true;
        attempts = 0;
      } else if (frame?.t === 'ready') {
        attemptReady = true;
        ready = true;
        if (shared && role === 'host') {
          handlers.publishCheckpoint?.();
          handlers.publishView?.();
        }
        for (const cached of guestResults.values()) {
          send({ t: 'guest_result', id: cached.id, ...cached.result });
        }
        attempts = 0;
        for (const result of unconfirmed.values()) send(result);
        handlers.onRole?.({ role, roomId, connected: true });
      } else if (frame?.t === 'room_view') {
        if (initializingRoomView) {
          pendingRoomView = frame.view;
          return;
        }
        void handlers.onView?.(frame.view);
      } else if (frame?.t === 'room_checkpoint') {
        void handlers.onCheckpoint?.(frame.checkpoint);
      } else if (frame?.t === 'guest_result') {
        guestResult(frame);
      } else if (frame?.t === 'guest_presence') {
        handlers.onPresence?.(frame.present === true);
      } else if (frame?.t === 'action_receipt') {
        unconfirmed.delete(receiptKey(frame));
      } else if (ready && frame?.t === 'cmd' && role === 'host') {
        void run(frame);
      } else if (frame?.t === 'guest_action' && role === 'host') {
        const result = await receiveGuestAction(frame);
        send({ t: 'guest_result', id: frame.id, ...result });
      }
    });
    current.addEventListener('close', () => {
      if (socket !== current) return;
      const wasConnected = ready;
      ready = false;
      handlers.onRole?.({ role, roomId, connected: false,
        recovery: shared ? navigator.onLine === false ? 'offline' : 'reconnecting' : undefined });
      const failedAttemptResume = attemptUsedResume && !attemptReady;
      failGuestPending();
      if (closed || navigator.onLine === false) return;
      if (shared && failedAttemptResume) {
        if (token) resumeRejected = true;
        else {
          closed = true;
          handlers.onRole?.({ role, roomId, connected: false, recovery: 'expired_ticket' });
          return;
        }
      }
      retry = setTimeout(open, Math.min(10_000, 500 * 2 ** Math.min(5, attempts++)));
    });
  }

  function goOffline() {
    ready = false;
    clearTimeout(retry);
    failGuestPending();
    handlers.onRole?.({ role, roomId, connected: false, recovery: 'offline' });
    socket?.close();
  }
  function goOnline() {
    clearTimeout(retry);
    open();
  }
  window.addEventListener('offline', goOffline);
  window.addEventListener('online', goOnline);
  open();
  return {
    get connected() { return ready; },
    get role() { return role; },
    get roomId() { return roomId; },
    get shared() { return shared; },
    guestAction,
    publishView(view) {
      if (shared && role === 'host') send({ t: 'room_view', view });
    },
    publishCheckpoint(checkpoint) {
      if (shared && role === 'host') send({ t: 'room_checkpoint', checkpoint });
    },
    close() {
      closed = true;
      ready = false;
      clearTimeout(retry);
      failGuestPending();
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', goOnline);
      socket?.close();
    },
  };
}
