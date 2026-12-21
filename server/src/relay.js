'use strict';

/**
 * Kakao x Even G2 relay server (stage 1).
 *
 * The relay is intentionally "dumb": encrypted state blobs and encrypted
 * commands pass through it, it only keeps the latest state (in memory, never
 * on disk) and small queues of pending long-poll items. The only plaintext
 * that touches the server is the widget summary (room name, unread count,
 * time) which the Even Widget runtime fetches without custom headers.
 */

const http = require('node:http');
const crypto = require('node:crypto');

const SERVICE_NAME = 'kakao-even-g2-relay';
const SERVICE_VERSION = '0.1.0';

const DEFAULT_WAIT_MS = 25_000;
const MAX_WAIT_MS = 25_000;
const ONLINE_WINDOW_MS = 40_000; // bridge long-polls 25s, allow generous margin
const MAX_QUEUE = 200;
const MAX_WIDGET_ROOMS = 8;
const WIDGET_SUMMARY_ROOMS = 6;
const MAX_BLOB_CHARS = 5 * 1024 * 1024;
const DEFAULT_MAX_BODY_BYTES = 6 * 1024 * 1024;

// v1.<salt b64url 22 chars>.<iv b64url 16 chars>.<ciphertext+tag b64url>
const ENVELOPE_RE = /^v1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-access-key, Authorization',
  'Access-Control-Max-Age': '600',
};

function isValidEnvelope(value) {
  return typeof value === 'string' && value.length <= MAX_BLOB_CHARS && ENVELOPE_RE.test(value);
}

function clampInt(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function toIsoLike(ms) {
  return Number.isFinite(ms) ? ms : 0;
}

function timingSafeKeyEquals(provided, expected) {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function sanitizeRoomForWidget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 40) : '';
  if (!name) return null;
  // Only these four fields survive. Any message text the bridge might send
  // (lastMessage, content, text, ...) is deliberately dropped here.
  const memberCountRaw = clampInt(raw.memberCount, 0, 9999, 0);
  return {
    name,
    unread: clampInt(raw.unread, 0, 999, 0),
    time: typeof raw.time === 'string' ? raw.time.trim().slice(0, 8) : '',
    memberCount: memberCountRaw > 0 ? memberCountRaw : null,
  };
}

function sanitizeWidgetBody(body, now) {
  const rooms = [];
  const rawRooms = Array.isArray(body.rooms) ? body.rooms : [];
  for (const raw of rawRooms) {
    if (rooms.length >= MAX_WIDGET_ROOMS) break;
    const room = sanitizeRoomForWidget(raw);
    if (room) rooms.push(room);
  }
  const computedUnread = rooms.reduce((sum, r) => sum + r.unread, 0);
  const totalUnread =
    body.totalUnread === undefined ? computedUnread : clampInt(body.totalUnread, 0, 9999, computedUnread);
  return {
    title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 20) : '카카오톡',
    totalUnread,
    rooms,
    updatedAt: toIsoLike(body.updatedAt) || now,
  };
}

function formatClock(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function buildWidgetSummary(widget, bridgeOnline) {
  if (!widget) {
    return `카카오톡 알림 대기 중\n\n${bridgeOnline ? '태블릿 연결됨' : '태블릿이 꺼져 있음'}`;
  }
  const lines = [`${widget.title} · 안 읽음 ${widget.totalUnread}`];
  lines.push('');
  const rooms = widget.rooms.slice(0, WIDGET_SUMMARY_ROOMS);
  if (rooms.length === 0) {
    lines.push('새 알림 없음');
  } else {
    for (const room of rooms) {
      const member = room.memberCount ? ` (${room.memberCount}명)` : '';
      const unread = room.unread > 0 ? `${room.unread}` : '';
      const time = room.time || formatClock(widget.updatedAt);
      const right = [unread, time].filter(Boolean).join(' · ');
      lines.push(`${room.name}${member}${right ? `  ${right}` : ''}`.trim());
    }
  }
  if (!bridgeOnline) {
    lines.push('');
    lines.push('태블릿이 꺼져 있음');
  }
  return lines.join('\n');
}

function createRelay(options = {}) {
  const accessKey = options.accessKey;
  if (typeof accessKey !== 'string' || accessKey.length === 0) {
    throw new Error('createRelay requires a non-empty accessKey');
  }
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  // Identifies this process instance. Free hosting sleeps/restarts, which resets
  // sequence counters and state; clients compare epoch to know when to reset cursors.
  const epoch = crypto.randomUUID();

  /** @type {{version:number, blob:string, updatedAt:number, receivedAt:number}|null} */
  let latestState = null;
  let stateVersion = 0;
  let seqCounter = 0;
  /** @type {{glasses: any[], bridge: any[]}} */
  const queues = { glasses: [], bridge: [] };
  /** @type {Map<string, Set<object>>} */
  const waiters = { glasses: new Set(), bridge: new Set() };
  const lastSeen = { glasses: 0, bridge: 0 };
  /** @type {ReturnType<typeof sanitizeWidgetBody> & {receivedAt:number}|null} */
  let widget = null;

  function touch(role) {
    lastSeen[role] = now();
  }

  function isOnline(role) {
    return lastSeen[role] > 0 && now() - lastSeen[role] <= ONLINE_WINDOW_MS;
  }

  function notify(role) {
    for (const waiter of [...waiters[role]]) {
      if (waiter.check()) waiter.resolve();
    }
  }

  function enqueue(role, item, idPrefix) {
    const seq = ++seqCounter;
    const entry = { seq, ...item };
    if (idPrefix) entry.cmdId = `${idPrefix}${seq}`;
    queues[role].push(entry);
    if (queues[role].length > MAX_QUEUE) queues[role].splice(0, queues[role].length - MAX_QUEUE);
    notify(role);
    return entry;
  }

  function glassesPayload(query) {
    const cursor = clampInt(query.get('cursor'), 0, Number.MAX_SAFE_INTEGER, 0);
    const stateVersionSeen = clampInt(query.get('stateVersion'), 0, Number.MAX_SAFE_INTEGER, 0);
    const events = queues.glasses.filter((e) => e.seq > cursor);
    const lastEventSeq = events.length ? events[events.length - 1].seq : cursor;
    const state =
      latestState && latestState.version > stateVersionSeen
        ? {
            version: latestState.version,
            blob: latestState.blob,
            updatedAt: latestState.updatedAt,
            receivedAt: latestState.receivedAt,
          }
        : null;
    return {
      ok: true,
      epoch,
      state,
      events,
      nextCursor: lastEventSeq,
      bridgeOnline: isOnline('bridge'),
      bridgeLastSeen: lastSeen.bridge || null,
      serverTime: now(),
    };
  }

  function bridgePayload(query) {
    const cursor = clampInt(query.get('cursor'), 0, Number.MAX_SAFE_INTEGER, 0);
    const commands = queues.bridge.filter((e) => e.seq > cursor);
    const lastCommandSeq = commands.length ? commands[commands.length - 1].seq : cursor;
    return {
      ok: true,
      epoch,
      commands,
      nextCursor: lastCommandSeq,
      serverTime: now(),
    };
  }

  function rolePayload(role, query) {
    return role === 'bridge' ? bridgePayload(query) : glassesPayload(query);
  }

  function hasFreshData(role, query) {
    const cursor = clampInt(query.get('cursor'), 0, Number.MAX_SAFE_INTEGER, 0);
    if (role === 'bridge') {
      return queues.bridge.some((e) => e.seq > cursor);
    }
    const stateVersionSeen = clampInt(query.get('stateVersion'), 0, Number.MAX_SAFE_INTEGER, 0);
    if (latestState && latestState.version > stateVersionSeen) return true;
    return queues.glasses.some((e) => e.seq > cursor);
  }

  function handleLongPoll(role, query, req, res) {
    touch(role);
    const waitRaw = query.has('wait') ? clampInt(query.get('wait'), 0, MAX_WAIT_MS, DEFAULT_WAIT_MS) : DEFAULT_WAIT_MS;
    const waitMs = Math.min(MAX_WAIT_MS, Math.max(0, waitRaw));

    if (waitMs === 0 || hasFreshData(role, query)) {
      return sendJson(res, 200, rolePayload(role, query));
    }

    let finished = false;
    const waiter = {
      check: () => hasFreshData(role, query),
      resolve: () => finish(),
    };
    let timer = null;

    function cleanup() {
      if (timer) clearTimeout(timer);
      timer = null;
      waiters[role].delete(waiter);
      req.removeListener('close', onClose);
    }

    function finish() {
      if (finished) return;
      finished = true;
      cleanup();
      if (!res.writableEnded) sendJson(res, 200, rolePayload(role, query));
    }

    function onClose() {
      if (finished) return;
      finished = true;
      cleanup();
    }

    waiters[role].add(waiter);
    req.on('close', onClose);
    timer = setTimeout(finish, waitMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function authenticate(req, url, allowWidgetQueryKey) {
    const headerKey = req.headers['x-access-key'];
    const headerValue = Array.isArray(headerKey) ? headerKey[0] : headerKey;
    if (timingSafeKeyEquals(headerValue, accessKey)) return true;
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
      const token = auth.replace(/^Bearer\s+/i, '').trim();
      if (timingSafeKeyEquals(token, accessKey)) return true;
    }
    if (allowWidgetQueryKey) {
      // The Even Widget runtime issues a plain GET and cannot attach custom
      // headers, so GET /kakao/widget additionally accepts ?accessKey=...
      const q = url.searchParams.get('accessKey') ?? url.searchParams.get('key');
      if (timingSafeKeyEquals(q, accessKey)) return true;
    }
    return false;
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let aborted = false;
      req.on('data', (chunk) => {
        if (aborted) return;
        total += chunk.length;
        if (total > maxBodyBytes) {
          aborted = true;
          const err = new Error('Payload too large');
          err.status = 413;
          reject(err);
          req.resume();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (aborted) return;
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          reject(Object.assign(new Error('Empty body'), { status: 400 }));
          return;
        }
        try {
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            reject(Object.assign(new Error('Body must be a JSON object'), { status: 400 }));
            return;
          }
          resolve(parsed);
        } catch {
          reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
        }
      });
      req.on('error', (err) => reject(Object.assign(err, { status: 400 })));
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://relay.local');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    if (path === '/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        epoch,
        time: now(),
        bridgeOnline: isOnline('bridge'),
        stateVersion,
      });
      return;
    }

    if (!path.startsWith('/kakao/')) {
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }

    const allowWidgetQueryKey = path === '/kakao/widget' && req.method === 'GET';
    if (!authenticate(req, url, allowWidgetQueryKey)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    try {
      // ---------------- GET /kakao/poll ----------------
      if (path === '/kakao/poll' && req.method === 'GET') {
        const roleParam = (url.searchParams.get('role') ?? 'glasses').toLowerCase();
        const role = roleParam === 'bridge' ? 'bridge' : 'glasses';
        handleLongPoll(role, url.searchParams, req, res);
        return;
      }

      // ---------------- GET /kakao/status ----------------
      if (path === '/kakao/status' && req.method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          epoch,
          bridgeOnline: isOnline('bridge'),
          bridgeLastSeen: lastSeen.bridge || null,
          glassesOnline: isOnline('glasses'),
          glassesLastSeen: lastSeen.glasses || null,
          stateVersion,
          hasState: latestState !== null,
          widgetUpdatedAt: widget ? widget.receivedAt : null,
          serverTime: now(),
        });
        return;
      }

      // ---------------- GET /kakao/widget ----------------
      if (path === '/kakao/widget' && req.method === 'GET') {
        const bridgeOnline = isOnline('bridge');
        const summary = buildWidgetSummary(widget, bridgeOnline);
        if (url.searchParams.get('format') === 'text') {
          res.writeHead(200, {
            ...CORS_HEADERS,
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(summary);
          return;
        }
        sendJson(res, 200, {
          ok: true,
          epoch,
          title: widget ? widget.title : '카카오톡',
          summary,
          totalUnread: widget ? widget.totalUnread : 0,
          rooms: widget ? widget.rooms : [],
          updatedAt: widget ? widget.updatedAt : null,
          bridgeOnline,
          bridgeLastSeen: lastSeen.bridge || null,
          serverTime: now(),
        });
        return;
      }

      const postPaths = new Set(['/kakao/state', '/kakao/event', '/kakao/widget', '/kakao/cmd']);
      if (!postPaths.has(path)) {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return;
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return;
      }

      const body = await readJsonBody(req);

      // ---------------- POST /kakao/state (bridge -> glasses, encrypted) ----------------
      if (path === '/kakao/state') {
        touch('bridge');
        if (!isValidEnvelope(body.blob)) {
          sendJson(res, 400, { ok: false, error: 'invalid_blob' });
          return;
        }
        stateVersion += 1;
        latestState = {
          version: stateVersion,
          blob: body.blob,
          updatedAt: toIsoLike(body.updatedAt) || now(),
          receivedAt: now(),
        };
        notify('glasses');
        sendJson(res, 200, { ok: true, version: stateVersion });
        return;
      }

      // ---------------- POST /kakao/event (command results -> glasses) ----------------
      if (path === '/kakao/event') {
        touch('bridge');
        if (typeof body.type !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(body.type)) {
          sendJson(res, 400, { ok: false, error: 'invalid_event_type' });
          return;
        }
        const target = body.to === 'bridge' ? 'bridge' : 'glasses';
        const entry = enqueue(target, {
          type: body.type,
          cmdId: typeof body.cmdId === 'string' ? body.cmdId.slice(0, 64) : null,
          ok: body.ok === undefined ? null : Boolean(body.ok),
          text: typeof body.text === 'string' ? body.text.slice(0, 2000) : undefined,
          error: typeof body.error === 'string' ? body.error.slice(0, 200) : undefined,
          createdAt: now(),
        });
        if (target === 'bridge') touch('glasses');
        sendJson(res, 202, { ok: true, seq: entry.seq, target });
        return;
      }

      // ---------------- POST /kakao/widget (bridge -> store, plaintext summary only) ----------------
      if (path === '/kakao/widget') {
        touch('bridge');
        const sanitized = sanitizeWidgetBody(body, now());
        widget = { ...sanitized, receivedAt: now() };
        sendJson(res, 200, { ok: true, receivedAt: widget.receivedAt });
        return;
      }

      // ---------------- POST /kakao/cmd (glasses -> bridge) ----------------
      if (path === '/kakao/cmd') {
        touch('glasses');
        const type = body.type;
        if (type !== 'send' && type !== 'stt') {
          sendJson(res, 400, { ok: false, error: 'unsupported_cmd' });
          return;
        }
        if (!isValidEnvelope(body.blob)) {
          sendJson(res, 400, { ok: false, error: 'invalid_blob' });
          return;
        }
        // The command id is derived from the global sequence so the glasses
        // app can match the later send_result / stt_result event to it. It is
        // set inside enqueue() before waiters are notified.
        const entry = enqueue(
          'bridge',
          {
            type,
            blob: body.blob,
            createdAt: now(),
          },
          'c_',
        );
        sendJson(res, 202, { ok: true, cmdId: entry.cmdId, seq: entry.seq, createdAt: entry.createdAt });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (err) {
      const status = err && Number.isInteger(err.status) ? err.status : 500;
      if (status === 413) {
        sendJson(res, 413, { ok: false, error: 'payload_too_large' });
        return;
      }
      if (status === 400) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', detail: err.message });
        return;
      }
      sendJson(res, 500, { ok: false, error: 'internal_error' });
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.writableEnded) sendJson(res, 500, { ok: false, error: 'internal_error' });
    });
  });

  // Make sure pending long-poll timers do not delay process shutdown.
  const originalClose = server.close.bind(server);
  server.close = (cb) => {
    for (const role of ['glasses', 'bridge']) {
      for (const waiter of [...waiters[role]]) {
        try {
          waiter.resolve();
        } catch {
          /* ignore */
        }
      }
    }
    return originalClose(cb);
  };

  return {
    server,
    /** test/introspection helpers */
    snapshot: () => ({
      stateVersion,
      hasState: latestState !== null,
      bridgeOnline: isOnline('bridge'),
      glassesOnline: isOnline('glasses'),
      queues: { glasses: queues.glasses.length, bridge: queues.bridge.length },
      widget,
    }),
  };
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const data = JSON.stringify(payload);
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

module.exports = {
  createRelay,
  buildWidgetSummary,
  sanitizeWidgetBody,
  isValidEnvelope,
  ENVELOPE_RE,
  MAX_WAIT_MS,
  ONLINE_WINDOW_MS,
  SERVICE_NAME,
  SERVICE_VERSION,
};
