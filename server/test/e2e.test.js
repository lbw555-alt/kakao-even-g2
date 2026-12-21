'use strict';

/**
 * End-to-end protocol test with real PBKDF2-SHA256(150000) + AES-256-GCM
 * envelopes (Node's node:crypto implementation, independent of the browser
 * WebCrypto used by the glasses app and the JCE used by the Android app).
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createRelay } = require('../src/relay');

const KEY = 'e2e-access-key-123456';
const SERVER_PASS = KEY;
const CONTENT_PASS = 'content-pass-123';
const VECTOR_ENVELOPE =
  'v1.AAECAwQFBgcICQoLDA0ODw.EBESExQVFhcYGRob.EoEoEEm4y2jyyHsta2qpIZm9N_6VHcNWBoDtCH2dvRxq8dCrNVNm';

function b64u(buf) {
  return Buffer.from(buf).toString('base64url');
}

function encrypt(plaintext, password, fixedSalt, fixedIv) {
  const salt = fixedSalt ?? crypto.randomBytes(16);
  const iv = fixedIv ?? crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 150000, 32, 'sha256');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${b64u(salt)}.${b64u(iv)}.${b64u(Buffer.concat([body, tag]))}`;
}

function decrypt(envelope, password) {
  const [version, saltB64, ivB64, dataB64] = envelope.split('.');
  assert.equal(version, 'v1');
  const salt = Buffer.from(saltB64, 'base64url');
  const iv = Buffer.from(ivB64, 'base64url');
  const data = Buffer.from(dataB64, 'base64url');
  const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 150000, 32, 'sha256');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8');
}

function startServer() {
  const relay = createRelay({ accessKey: KEY });
  return new Promise((resolve) => {
    relay.server.listen(0, '127.0.0.1', () => {
      const { port } = relay.server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => relay.server.close(() => r())),
      });
    });
  });
}

async function api(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-access-key': KEY },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

describe('end-to-end: glasses <-> relay <-> tablet bridge', () => {
  let ctx;
  before(async () => {
    ctx = await startServer();
  });
  after(async () => {
    await ctx.close();
  });

  test('shared test vector reproduces and decrypts with node:crypto', () => {
    const salt = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
    const iv = Buffer.from('101112131415161718191a1b', 'hex');
    assert.equal(encrypt('안녕 G2 카카오톡!', 'test-password-123', salt, iv), VECTOR_ENVELOPE);
    assert.equal(decrypt(VECTOR_ENVELOPE, 'test-password-123'), '안녕 G2 카카오톡!');
  });

  test('encrypted state flows bridge -> relay -> glasses and decrypts to rooms', async () => {
    const statePlain = JSON.stringify({
      v: 1,
      updatedAt: 1766184600000,
      rooms: [
        {
          id: '모임방',
          name: '모임방',
          memberCount: 15,
          unread: 2,
          updatedAt: 1766184590000,
          canReply: true,
          messages: [
            { sender: '민수', text: '밥 먹자', time: 1766184580000 },
            { sender: '지영', text: '좋아 😂', time: 1766184590000 },
          ],
        },
      ],
    });
    const stateBlob = encrypt(statePlain, CONTENT_PASS);
    const posted = await api(ctx.base, 'POST', '/kakao/state', { blob: stateBlob, updatedAt: 1766184600000 });
    assert.equal(posted.status, 200);

    const polled = await api(ctx.base, 'GET', '/kakao/poll?role=glasses&wait=0&stateVersion=0');
    assert.equal(polled.status, 200);
    assert.ok(polled.json.state);
    assert.equal(polled.json.state.blob, stateBlob);
    assert.ok(!JSON.stringify(polled.json).includes('밥 먹자'), 'relay must never see plaintext');
    const decoded = JSON.parse(decrypt(polled.json.state.blob, CONTENT_PASS));
    assert.equal(decoded.rooms[0].name, '모임방');
    assert.equal(decoded.rooms[0].messages[1].text, '좋아 😂');
  });

  test('quick reply command flows glasses -> relay -> bridge, result returns to glasses', async () => {
    // Bridge starts a long-poll waiting for commands.
    const bridgePoll = api(ctx.base, 'GET', '/kakao/poll?role=bridge&wait=5000&cursor=0');
    await new Promise((r) => setTimeout(r, 80));

    const commandPlain = JSON.stringify({ roomId: '모임방', roomName: '모임방', text: '네' });
    const cmdBlob = encrypt(commandPlain, CONTENT_PASS);
    const posted = await api(ctx.base, 'POST', '/kakao/cmd', { type: 'send', blob: cmdBlob });
    assert.equal(posted.status, 202);
    assert.match(posted.json.cmdId, /^c_\d+$/);

    const bridgeResult = await bridgePoll;
    assert.equal(bridgeResult.json.commands.length, 1);
    const cmd = bridgeResult.json.commands[0];
    assert.equal(cmd.cmdId, posted.json.cmdId);
    assert.equal(cmd.type, 'send');
    const decryptedCmd = JSON.parse(decrypt(cmd.blob, CONTENT_PASS));
    assert.deepEqual(decryptedCmd, { roomId: '모임방', roomName: '모임방', text: '네' });

    // Tablet bridge answers with a result event.
    const eventPost = await api(ctx.base, 'POST', '/kakao/event', {
      type: 'send_result',
      cmdId: cmd.cmdId,
      ok: true,
    });
    assert.equal(eventPost.status, 202);

    const glassesPoll = await api(
      ctx.base,
      'GET',
      '/kakao/poll?role=glasses&wait=0&stateVersion=999&cursor=0',
    );
    const resultEvent = glassesPoll.json.events.find((e) => e.cmdId === cmd.cmdId);
    assert.ok(resultEvent, 'send_result event must reach the glasses');
    assert.equal(resultEvent.type, 'send_result');
    assert.equal(resultEvent.ok, true);
  });

  test('voice STT command carries encrypted PCM JSON and stt_result returns the transcript', async () => {
    const pcm = Buffer.alloc(3200, 7);
    const sttPlain = JSON.stringify({
      format: 'pcm_s16le',
      sampleRate: 16000,
      channels: 1,
      audioBase64: pcm.toString('base64'),
    });
    const sttBlob = encrypt(sttPlain, CONTENT_PASS);
    const posted = await api(ctx.base, 'POST', '/kakao/cmd', { type: 'stt', blob: sttBlob });
    assert.equal(posted.status, 202);

    const bridgePoll = await api(ctx.base, 'GET', '/kakao/poll?role=bridge&wait=0&cursor=0');
    const cmd = bridgePoll.json.commands.find((c) => c.cmdId === posted.json.cmdId);
    assert.ok(cmd);
    const decoded = JSON.parse(decrypt(cmd.blob, CONTENT_PASS));
    assert.equal(decoded.format, 'pcm_s16le');
    assert.equal(Buffer.from(decoded.audioBase64, 'base64').equals(pcm), true);

    await api(ctx.base, 'POST', '/kakao/event', {
      type: 'stt_result',
      cmdId: cmd.cmdId,
      ok: true,
      text: '내일 열 시에 봐요',
    });
    const glassesPoll = await api(ctx.base, 'GET', '/kakao/poll?role=glasses&wait=0&stateVersion=999');
    const ev = glassesPoll.json.events.find((e) => e.cmdId === cmd.cmdId);
    assert.equal(ev.type, 'stt_result');
    assert.equal(ev.text, '내일 열 시에 봐요');
  });

  test('relay responses include a stable process epoch for cursor reset detection', async () => {
    const a = await api(ctx.base, 'GET', '/kakao/poll?role=bridge&wait=0');
    const b = await api(ctx.base, 'GET', '/kakao/status');
    assert.equal(typeof a.json.epoch, 'string');
    assert.ok(a.json.epoch.length > 8);
    assert.equal(a.json.epoch, b.json.epoch);
  });
});
