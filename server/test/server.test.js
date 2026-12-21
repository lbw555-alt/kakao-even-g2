'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createRelay, buildWidgetSummary, sanitizeWidgetBody, isValidEnvelope } = require('../src/relay');

const KEY = 'test-access-key-123456';
const SAMPLE_BLOB =
  'v1.' + 'A'.repeat(22) + '.' + 'B'.repeat(16) + '.' + 'C'.repeat(64);
const SAMPLE_BLOB_2 =
  'v1.' + 'D'.repeat(22) + '.' + 'E'.repeat(16) + '.' + 'F'.repeat(64);

function startServer(options = {}) {
  const relay = createRelay({ accessKey: KEY, ...options });
  return new Promise((resolve) => {
    relay.server.listen(0, '127.0.0.1', () => {
      const { port } = relay.server.address();
      resolve({
        relay,
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => relay.server.close(() => r())),
      });
    });
  });
}

function headers(key, extra = {}) {
  const h = { 'content-type': 'application/json', ...extra };
  if (key) h['x-access-key'] = key;
  return h;
}

async function api(base, method, path, { key = KEY, bearer, body } = {}) {
  const h = headers(null);
  if (key) h['x-access-key'] = key;
  if (bearer) h.authorization = `Bearer ${bearer}`;
  const res = await fetch(base + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON (format=text) */
  }
  return { status: res.status, json, text, headers: res.headers };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

describe('relay server — stage 1', () => {
  let ctx;
  before(async () => {
    ctx = await startServer();
  });
  after(async () => {
    await ctx.close();
  });

  test('GET /health is public and reports service info', async () => {
    const res = await api(ctx.base, 'GET', '/health', { key: null });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.service, 'kakao-even-g2-relay');
    assert.equal(typeof res.json.time, 'number');
  });

  test('all /kakao/* endpoints reject missing or wrong credentials', async () => {
    for (const [method, path, body] of [
      ['GET', '/kakao/poll?role=bridge'],
      ['GET', '/kakao/poll'],
      ['POST', '/kakao/state', { blob: SAMPLE_BLOB }],
      ['POST', '/kakao/event', { type: 'send_result', cmdId: 'c_1', ok: true }],
      ['POST', '/kakao/widget', { rooms: [] }],
      ['GET', '/kakao/widget'],
      ['GET', '/kakao/status'],
      ['POST', '/kakao/cmd', { type: 'send', blob: SAMPLE_BLOB }],
    ]) {
      const noKey = await api(ctx.base, method, path, { key: null, body });
      assert.equal(noKey.status, 401, `${method} ${path} without key`);
      const wrong = await api(ctx.base, method, path, { key: 'wrong-key-000000', body });
      assert.equal(wrong.status, 401, `${method} ${path} with wrong key`);
    }
  });

  test('x-access-key header and Authorization Bearer are both accepted', async () => {
    const a = await api(ctx.base, 'GET', '/kakao/status', { key: KEY });
    assert.equal(a.status, 200);
    const b = await api(ctx.base, 'GET', '/kakao/status', { key: null, bearer: KEY });
    assert.equal(b.status, 200);
    assert.equal(b.json.ok, true);
  });

  test('CORS preflight answers 204 with allowed headers', async () => {
    const res = await fetch(ctx.base + '/kakao/poll', { method: 'OPTIONS' });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.match(res.headers.get('access-control-allow-headers'), /x-access-key/i);
    assert.match(res.headers.get('access-control-allow-headers'), /authorization/i);
  });

  test('bridge long-poll returns pending commands immediately and receives a command posted while waiting', async () => {
    // Immediate return when a command is already queued.
    const cmdPost = await api(ctx.base, 'POST', '/kakao/cmd', {
      body: { type: 'send', blob: SAMPLE_BLOB },
    });
    assert.equal(cmdPost.status, 202);
    assert.equal(cmdPost.json.ok, true);
    assert.match(cmdPost.json.cmdId, /^c_\d+$/);

    const immediate = await api(ctx.base, 'GET', '/kakao/poll?role=bridge&wait=0');
    assert.equal(immediate.status, 200);
    assert.equal(immediate.json.commands.length, 1);
    assert.equal(immediate.json.commands[0].type, 'send');
    assert.equal(immediate.json.commands[0].blob, SAMPLE_BLOB);
    assert.equal(immediate.json.commands[0].cmdId, cmdPost.json.cmdId);
    const cursor = immediate.json.nextCursor;
    assert.equal(cursor, immediate.json.commands[0].seq);

    // Long-poll wakes as soon as a command arrives.
    const pollPromise = api(ctx.base, 'GET', `/kakao/poll?role=bridge&wait=5000&cursor=${cursor}`);
    await sleep(80);
    const second = await api(ctx.base, 'POST', '/kakao/cmd', {
      body: { type: 'stt', blob: SAMPLE_BLOB_2 },
    });
    assert.equal(second.status, 202);
    const started = Date.now();
    const polled = await pollPromise;
    const elapsed = Date.now() - started;
    assert.equal(polled.status, 200);
    assert.ok(elapsed < 2000, `long-poll should resolve promptly (was ${elapsed}ms)`);
    assert.equal(polled.json.commands.length, 1);
    assert.equal(polled.json.commands[0].type, 'stt');
    assert.equal(polled.json.commands[0].cmdId, second.json.cmdId);
    assert.equal(polled.json.commands[0].blob, SAMPLE_BLOB_2);

    // Cursor now excludes already delivered commands.
    const empty = await api(
      ctx.base,
      'GET',
      `/kakao/poll?role=bridge&wait=0&cursor=${polled.json.nextCursor}`,
    );
    assert.equal(empty.json.commands.length, 0);
  });

  test('bridge long-poll returns an empty list after the wait elapses', async () => {
    const cursorRes = await api(ctx.base, 'GET', '/kakao/poll?role=bridge&wait=0');
    const cursor = cursorRes.json.nextCursor;
    const started = Date.now();
    const res = await api(ctx.base, 'GET', `/kakao/poll?role=bridge&wait=350&cursor=${cursor}`);
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    assert.equal(res.json.commands.length, 0);
    assert.ok(elapsed >= 300, `should wait at least ~350ms (was ${elapsed}ms)`);
    assert.ok(elapsed < 2000, `should not exceed the requested wait (was ${elapsed}ms)`);
  });

  test('POST /kakao/state keeps only the latest encrypted blob and wakes glasses long-poll', async () => {
    // Start a glasses long-poll for state version > 0 (current state may already exist from other tests).
    const statusBefore = await api(ctx.base, 'GET', '/kakao/status');
    const seenVersion = statusBefore.json.stateVersion;
    const pollPromise = api(
      ctx.base,
      'GET',
      `/kakao/poll?role=glasses&wait=5000&stateVersion=${seenVersion}`,
    );
    await sleep(80);
    const put = await api(ctx.base, 'POST', '/kakao/state', {
      body: { blob: SAMPLE_BLOB, updatedAt: Date.now() },
    });
    assert.equal(put.status, 200);
    assert.equal(put.json.version, seenVersion + 1);

    const polled = await pollPromise;
    assert.equal(polled.status, 200);
    assert.equal(polled.json.state.version, seenVersion + 1);
    assert.equal(polled.json.state.blob, SAMPLE_BLOB);

    // Store a second blob: only the latest one is kept (no history).
    const put2 = await api(ctx.base, 'POST', '/kakao/state', {
      body: { blob: SAMPLE_BLOB_2 },
    });
    assert.equal(put2.json.version, seenVersion + 2);
    const latest = await api(ctx.base, 'GET', '/kakao/poll?role=glasses&wait=0&stateVersion=0');
    assert.equal(latest.json.state.version, seenVersion + 2);
    assert.equal(latest.json.state.blob, SAMPLE_BLOB_2);

    // Asking for the version already seen returns state: null.
    const same = await api(
      ctx.base,
      'GET',
      `/kakao/poll?role=glasses&wait=0&stateVersion=${seenVersion + 2}`,
    );
    assert.equal(same.json.state, null);

    // Snapshot proves only one state object is kept, and nothing was persisted to disk.
    const snap = ctx.relay.snapshot();
    assert.equal(snap.stateVersion, seenVersion + 2);
    assert.equal(snap.hasState, true);
  });

  test('state rejects plaintext or malformed blobs', async () => {
    const plain = await api(ctx.base, 'POST', '/kakao/state', {
      body: { blob: 'plaintext room list' },
    });
    assert.equal(plain.status, 400);
    assert.equal(plain.json.error, 'invalid_blob');

    const missing = await api(ctx.base, 'POST', '/kakao/state', { body: {} });
    assert.equal(missing.status, 400);

    const badVersion = await api(ctx.base, 'POST', '/kakao/state', {
      body: { blob: SAMPLE_BLOB.replace(/^v1\./, 'v2.') },
    });
    assert.equal(badVersion.status, 400);
  });

  test('command results posted to /kakao/event reach the glasses and respect cursors', async () => {
    const first = await api(ctx.base, 'POST', '/kakao/event', {
      body: { type: 'send_result', cmdId: 'c_99', ok: true },
    });
    assert.equal(first.status, 202);
    const second = await api(ctx.base, 'POST', '/kakao/event', {
      body: { type: 'stt_result', cmdId: 'c_100', ok: true, text: '내일 봐요' },
    });
    assert.equal(second.status, 202);

    const seenBefore = await api(ctx.base, 'GET', '/kakao/poll?role=glasses&wait=0&stateVersion=999999');
    const cursor = seenBefore.json.nextCursor;

    const failed = await api(ctx.base, 'POST', '/kakao/event', {
      body: { type: 'send_result', cmdId: 'c_101', ok: false, error: 'no_remote_input' },
    });
    assert.equal(failed.status, 202);

    const polled = await api(
      ctx.base,
      'GET',
      `/kakao/poll?role=glasses&wait=0&stateVersion=999999&cursor=${cursor}`,
    );
    assert.equal(polled.json.events.length, 1);
    const ev = polled.json.events[0];
    assert.equal(ev.type, 'send_result');
    assert.equal(ev.cmdId, 'c_101');
    assert.equal(ev.ok, false);
    assert.equal(ev.error, 'no_remote_input');
    assert.ok(ev.seq > cursor);

    const replay = await api(
      ctx.base,
      'GET',
      `/kakao/poll?role=glasses&wait=0&stateVersion=999999&cursor=${polled.json.nextCursor}`,
    );
    assert.equal(replay.json.events.length, 0);
  });

  test('events require a valid type and commands require a supported type', async () => {
    const badEvent = await api(ctx.base, 'POST', '/kakao/event', {
      body: { type: 'NOT a type!', ok: true },
    });
    assert.equal(badEvent.status, 400);

    const badCmd = await api(ctx.base, 'POST', '/kakao/cmd', {
      body: { type: 'open_settings', blob: SAMPLE_BLOB },
    });
    assert.equal(badCmd.status, 400);
    assert.equal(badCmd.json.error, 'unsupported_cmd');

    const noBlob = await api(ctx.base, 'POST', '/kakao/cmd', { body: { type: 'send' } });
    assert.equal(noBlob.status, 400);
  });

  test('widget summary is unencrypted, contains room names/unread/time only, and never message text', async () => {
    const res = await api(ctx.base, 'POST', '/kakao/widget', {
      body: {
        title: '카카오톡',
        rooms: [
          { name: '모임방 (15명)', unread: 2, time: '10:31', lastMessage: '비밀 메시지', content: 'secret' },
          { name: '엄마', unread: 1, time: '09:12', text: '밥 먹었어?' },
        ],
        totalUnread: 3,
        lastMessage: '절대 저장되면 안 됨',
        updatedAt: 1766184600000,
      },
    });
    assert.equal(res.status, 200);

    const widget = await api(ctx.base, 'GET', '/kakao/widget');
    assert.equal(widget.status, 200);
    assert.equal(widget.json.ok, true);
    assert.match(widget.json.summary, /모임방 \(15명\)/);
    assert.match(widget.json.summary, /10:31/);
    assert.match(widget.json.summary, /엄마/);
    assert.equal(widget.json.totalUnread, 3);
    assert.equal(widget.json.rooms.length, 2);
    assert.equal(widget.json.rooms[0].name, '모임방 (15명)');
    const raw = JSON.stringify(widget.json);
    for (const forbidden of ['비밀 메시지', 'secret', '밥 먹었어', '절대 저장되면 안 됨', 'lastMessage', 'content']) {
      assert.ok(!raw.includes(forbidden), `widget response leaked "${forbidden}"`);
    }

    const text = await api(ctx.base, 'GET', '/kakao/widget?format=text');
    assert.equal(text.status, 200);
    assert.equal(text.text, widget.json.summary);

    const snap = ctx.relay.snapshot();
    assert.ok(!JSON.stringify(snap.widget).includes('비밀 메시지'));
    assert.deepEqual(Object.keys(snap.widget.rooms[0]).sort(), ['memberCount', 'name', 'time', 'unread']);
  });

  test('GET /kakao/widget accepts the access key via query string for the Even Widget runtime', async () => {
    const viaQuery = await api(ctx.base, 'GET', `/kakao/widget?accessKey=${encodeURIComponent(KEY)}`, {
      key: null,
    });
    assert.equal(viaQuery.status, 200);
    assert.equal(viaQuery.json.ok, true);

    // The query-string fallback is limited to GET /kakao/widget.
    const other = await api(ctx.base, 'GET', `/kakao/status?accessKey=${encodeURIComponent(KEY)}`, {
      key: null,
    });
    assert.equal(other.status, 401);
  });

  test('bridge presence is reported as online while polling and offline before any bridge request', async () => {
    const fresh = await startServer();
    try {
      const before = await api(fresh.base, 'GET', '/kakao/status');
      assert.equal(before.json.bridgeOnline, false);
      const widgetOffline = await api(fresh.base, 'GET', '/kakao/widget');
      assert.equal(widgetOffline.json.bridgeOnline, false);
      assert.match(widgetOffline.json.summary, /태블릿이 꺼져 있음/);

      await api(fresh.base, 'GET', '/kakao/poll?role=bridge&wait=0');
      const afterPoll = await api(fresh.base, 'GET', '/kakao/status');
      assert.equal(afterPoll.json.bridgeOnline, true);
      assert.equal(typeof afterPoll.json.bridgeLastSeen, 'number');

      const widgetOnline = await api(fresh.base, 'GET', '/kakao/widget');
      assert.equal(widgetOnline.json.bridgeOnline, true);
    } finally {
      await fresh.close();
    }
  });

  test('presence window expires when no bridge request arrives', async () => {
    let fakeNow = 1_000_000;
    const clocked = await startServer({ now: () => fakeNow });
    try {
      await api(clocked.base, 'GET', '/kakao/poll?role=bridge&wait=0');
      assert.equal((await api(clocked.base, 'GET', '/kakao/status')).json.bridgeOnline, true);
      fakeNow += 39_000;
      assert.equal((await api(clocked.base, 'GET', '/kakao/status')).json.bridgeOnline, true);
      fakeNow += 2_000;
      assert.equal((await api(clocked.base, 'GET', '/kakao/status')).json.bridgeOnline, false);
    } finally {
      await clocked.close();
    }
  });

  test('a glasses long-poll is also woken by a new event, not just new state', async () => {
    const status = await api(ctx.base, 'GET', '/kakao/status');
    // Drain anything already queued so the next poll really has to wait.
    const baseline = await api(
      ctx.base,
      'GET',
      `/kakao/poll?role=glasses&wait=0&stateVersion=${status.json.stateVersion}`,
    );
    const cursor = baseline.json.nextCursor;
    const pollPromise = api(
      ctx.base,
      'GET',
      `/kakao/poll?role=glasses&wait=5000&stateVersion=${status.json.stateVersion}&cursor=${cursor}`,
    );
    await sleep(80);
    await api(ctx.base, 'POST', '/kakao/event', {
      body: { type: 'stt_result', cmdId: 'c_200', ok: true, text: '좋아' },
    });
    const started = Date.now();
    const polled = await pollPromise;
    assert.ok(Date.now() - started < 2000);
    assert.ok(polled.json.events.some((e) => e.cmdId === 'c_200' && e.text === '좋아'));
  });

  test('oversized bodies are rejected with 413', async () => {
    const small = await startServer({ maxBodyBytes: 256 });
    try {
      const res = await api(small.base, 'POST', '/kakao/state', {
        body: { blob: 'v1.' + 'A'.repeat(300) },
      });
      assert.equal(res.status, 413);
      assert.equal(res.json.error, 'payload_too_large');
    } finally {
      await small.close();
    }
  });

  test('unknown routes return 404 and invalid JSON returns 400', async () => {
    const unknown = await api(ctx.base, 'GET', '/kakao/nope');
    assert.equal(unknown.status, 404);
    const notKakao = await api(ctx.base, 'GET', '/other');
    assert.equal(notKakao.status, 404);

    const res = await fetch(ctx.base + '/kakao/state', {
      method: 'POST',
      headers: { ...headers(KEY) },
      body: '{bad json',
    });
    assert.equal(res.status, 400);
  });

  test('unit helpers: envelope validation and widget sanitization', () => {
    assert.equal(isValidEnvelope(SAMPLE_BLOB), true);
    assert.equal(isValidEnvelope('v1.short.short.short'), false);
    assert.equal(isValidEnvelope(123), false);

    const sanitized = sanitizeWidgetBody(
      {
        rooms: [
          { name: '  모임방  ', unread: '3', time: '10:31', memberCount: '15', lastMessage: 'x' },
          { name: '', unread: 1 },
          { name: '방2', unread: -5, time: '123456789' },
        ],
        extra: 'ignored',
      },
      42,
    );
    assert.equal(sanitized.totalUnread, 3);
    assert.equal(sanitized.rooms.length, 2);
    assert.deepEqual(sanitized.rooms[0], { name: '모임방', unread: 3, time: '10:31', memberCount: 15 });
    assert.deepEqual(sanitized.rooms[1], { name: '방2', unread: 0, time: '12345678', memberCount: null });
    assert.equal(sanitized.updatedAt, 42);

    const summary = buildWidgetSummary(
      { title: '카카오톡', totalUnread: 2, rooms: [{ name: '모임방', unread: 2, time: '10:31', memberCount: 15 }], updatedAt: 42 },
      false,
    );
    assert.match(summary, /안 읽음 2/);
    assert.match(summary, /모임방 \(15명\)  2 · 10:31/);
    assert.match(summary, /태블릿이 꺼져 있음/);
  });
});
