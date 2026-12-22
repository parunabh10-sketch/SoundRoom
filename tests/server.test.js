import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createSoundroomServer } from '../server/index.js';
import { parseYouTubeUrl, parseSpotifyTrackUrl } from '../server/media.js';
import { RoomManager } from '../server/rooms.js';
import { JoinRateLimiter } from '../server/rateLimit.js';

function startServer(options = {}) {
  const srv = createSoundroomServer({ cleanUploads: false, ...options });
  return new Promise((resolve) => {
    srv.server.listen(0, '127.0.0.1', () => {
      const addr = srv.server.address();
      resolve({
        ...srv,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
      });
    });
  });
}

function connectWs(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const messages = [];
    const waiters = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(msg)) {
          const [w] = waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    });

    ws.waitFor = (predicate, timeoutMs = 4000) => {
      const idx = messages.findIndex(predicate);
      if (idx >= 0) {
        const [found] = messages.splice(idx, 1);
        return Promise.resolve(found);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          rej(new Error(`Timed out waiting for WS message. Received: ${JSON.stringify(messages)}`));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, timer });
      });
    };

    ws.sendJson = (obj) => ws.send(JSON.stringify(obj));
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

describe('URL parsers (official YouTube & Spotify only)', () => {
  test('parses valid YouTube URLs and rejects invalid ones', () => {
    assert.equal(parseYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')?.videoId, 'dQw4w9WgXcQ');
    assert.equal(parseYouTubeUrl('https://youtu.be/M7lc1UVf-VE?t=42')?.videoId, 'M7lc1UVf-VE');
    assert.equal(parseYouTubeUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ')?.videoId, 'dQw4w9WgXcQ');
    assert.equal(parseYouTubeUrl('https://music.youtube.com/watch?v=dQw4w9WgXcQ')?.videoId, 'dQw4w9WgXcQ');
    assert.equal(parseYouTubeUrl('https://example.com/watch?v=dQw4w9WgXcQ'), null);
    assert.equal(parseYouTubeUrl('not-a-url'), null);
  });

  test('parses valid Spotify track URLs and URIs', () => {
    assert.equal(
      parseSpotifyTrackUrl('https://open.spotify.com/track/3n3Ppam7vgaVa1iaRUc9Lp?si=abc')?.uri,
      'spotify:track:3n3Ppam7vgaVa1iaRUc9Lp'
    );
    assert.equal(
      parseSpotifyTrackUrl('https://open.spotify.com/intl-fr/track/4cOdK2wGLETKBW3PvgPWqT')?.trackId,
      '4cOdK2wGLETKBW3PvgPWqT'
    );
    assert.equal(
      parseSpotifyTrackUrl('spotify:track:3n3Ppam7vgaVa1iaRUc9Lp')?.trackId,
      '3n3Ppam7vgaVa1iaRUc9Lp'
    );
    assert.equal(parseSpotifyTrackUrl('https://open.spotify.com/album/3n3Ppam7vgaVa1iaRUc9Lp'), null);
    assert.equal(parseSpotifyTrackUrl('https://example.com/track/3n3Ppam7vgaVa1iaRUc9Lp'), null);
  });
});

describe('RoomManager', () => {
  test('generates 6-digit codes preserving leading zeros and deletes empty rooms after TTL', async () => {
    const deleted = [];
    const manager = new RoomManager({
      emptyTtlMs: 60,
      onRoomDeleted: (code) => deleted.push(code),
    });

    const room = manager.createRoom();
    assert.match(room.code, /^\d{6}$/);
    assert.equal(manager.hasRoom(room.code), true);

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(manager.hasRoom(room.code), false);
    assert.deepEqual(deleted, [room.code]);
    manager.destroy();
  });

  test('preserves leading zeros when serialized', () => {
    const manager = new RoomManager();
    const room = manager.createRoom();
    room.code = '004219';
    manager.rooms.set('004219', room);
    const found = manager.getRoom('004219');
    assert.equal(found?.code, '004219');
    assert.equal(manager.getRoom('4219'), null);
    manager.destroy();
  });
});

describe('JoinRateLimiter', () => {
  test('locks out after repeated failed join attempts', () => {
    let now = 1000;
    const limiter = new JoinRateLimiter({
      maxFailuresPerWindow: 3,
      failureWindowMs: 60_000,
      baseLockoutMs: 10_000,
      nowFn: () => now,
    });

    assert.equal(limiter.check('1.2.3.4').allowed, true);
    limiter.recordFailure('1.2.3.4');
    limiter.recordFailure('1.2.3.4');
    const lock = limiter.recordFailure('1.2.3.4');
    assert.equal(lock.lockedOut, true);
    assert.equal(limiter.check('1.2.3.4').allowed, false);

    // Other IP unaffected
    assert.equal(limiter.check('5.6.7.8').allowed, true);

    now += 10_500;
    assert.equal(limiter.check('1.2.3.4').allowed, true);
    limiter.destroy();
  });
});

describe('HTTP + WebSocket integration', () => {
  let srv = null;
  const sockets = [];

  afterEach(async () => {
    while (sockets.length) {
      const ws = sockets.pop();
      try { ws.close(); } catch {}
    }
    if (srv) {
      await srv.close();
      srv = null;
    }
  });

  test('creates room, generates QR SVG, joins multiple devices, hands off host, and enforces permissions', async () => {
    srv = await startServer();

    // Health check
    const health = await fetch(`${srv.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    // Create room
    const created = await fetch(`${srv.baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'host_client_1' }),
    }).then((r) => r.json());
    assert.match(created.code, /^\d{6}$/);

    // QR endpoint returns valid SVG
    const qrRes = await fetch(`${srv.baseUrl}/api/rooms/${created.code}/qr`);
    assert.equal(qrRes.status, 200);
    const svg = await qrRes.text();
    assert.match(svg, /<svg/);

    // Host joins via WS
    const hostWs = await connectWs(srv.wsUrl);
    sockets.push(hostWs);
    hostWs.sendJson({
      type: 'join_room',
      code: created.code,
      clientId: 'host_client_1',
      name: 'Host Laptop',
      isCreator: true,
    });
    const hostJoined = await hostWs.waitFor((m) => m.type === 'joined');
    assert.equal(hostJoined.room.hostClientId, 'host_client_1');

    // Guest joins via WS
    const guestWs = await connectWs(srv.wsUrl);
    sockets.push(guestWs);
    guestWs.sendJson({
      type: 'join_room',
      code: created.code,
      clientId: 'guest_client_2',
      name: 'Phone Two',
      position: 'front-left',
      delayMs: -120,
    });
    const guestJoined = await guestWs.waitFor((m) => m.type === 'joined');
    assert.equal(guestJoined.room.clients.length, 2);
    assert.equal(guestJoined.room.clients[1].position, 'front-left');
    assert.equal(guestJoined.room.clients[1].delayMs, -120);

    // Clock sync ping/pong
    guestWs.sendJson({ type: 'ping', id: 7, t0: Date.now() });
    const pong = await guestWs.waitFor((m) => m.type === 'pong' && m.id === 7);
    assert.equal(typeof pong.t1, 'number');
    assert.equal(typeof pong.t2, 'number');

    // Guest cannot change source while host-only
    guestWs.sendJson({
      type: 'set_source',
      sourceType: 'youtube',
      url: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
    });
    const errMsg = await guestWs.waitFor((m) => m.type === 'error');
    assert.match(errMsg.message, /host/i);

    // Host sets YouTube source & enables guest control
    hostWs.sendJson({
      type: 'set_source',
      sourceType: 'youtube',
      url: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
    });
    const ytState = await guestWs.waitFor((m) => m.type === 'room_state' && m.event === 'source_changed');
    assert.equal(ytState.room.playback.source.videoId, 'M7lc1UVf-VE');

    // Host leaves -> role hands off to guest
    hostWs.close();
    const handoff = await guestWs.waitFor((m) => m.type === 'room_state' && m.event === 'host_changed');
    assert.equal(handoff.room.hostClientId, 'guest_client_2');
  });

  test('uploads audio file, waits for all ready, schedules future start, and serves Range requests', async () => {
    srv = await startServer();

    const created = await fetch(`${srv.baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'host_upload_1' }),
    }).then((r) => r.json());

    const ws1 = await connectWs(srv.wsUrl);
    const ws2 = await connectWs(srv.wsUrl);
    sockets.push(ws1, ws2);

    ws1.sendJson({ type: 'join_room', code: created.code, clientId: 'host_upload_1', name: 'Host' });
    await ws1.waitFor((m) => m.type === 'joined');
    ws2.sendJson({ type: 'join_room', code: created.code, clientId: 'guest_upload_2', name: 'Guest' });
    await ws2.waitFor((m) => m.type === 'joined');

    // Upload a tiny valid WAV header (44 bytes + 160 samples)
    const wav = Buffer.alloc(44 + 320);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + 320, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(320, 40);

    const form = new FormData();
    form.append('audio', new Blob([wav], { type: 'audio/wav' }), 'test-tone.wav');

    const upRes = await fetch(`${srv.baseUrl}/api/rooms/${created.code}/upload`, {
      method: 'POST',
      headers: { 'x-client-id': 'host_upload_1' },
      body: form,
    });
    assert.equal(upRes.status, 201);
    const { source } = await upRes.json();
    assert.equal(source.type, 'file');
    assert.equal(source.title, 'test-tone');

    // Range request returns 206 Partial Content
    const rangeRes = await fetch(`${srv.baseUrl}${source.url}`, {
      headers: { Range: 'bytes=0-43' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 44);

    // Host hits play before clients are ready -> enters waiting state
    ws1.sendJson({ type: 'play' });
    const waitingMsg = await ws1.waitFor((m) => m.type === 'room_state' && m.event === 'waiting_for_ready');
    assert.equal(waitingMsg.room.playback.waitingForReady, true);

    // Both report ready -> server automatically schedules future play!
    ws1.sendJson({ type: 'client_ready', sourceRevision: 1, duration: 20 });
    ws2.sendJson({ type: 'client_ready', sourceRevision: 1, duration: 20 });
    const scheduled = await ws2.waitFor((m) => m.type === 'room_state' && m.event === 'playback_scheduled');
    assert.equal(scheduled.room.playback.isPlaying, true);
    assert.ok(scheduled.room.playback.scheduledStartAt > Date.now() - 200);
  });

  test('rate limits repeated invalid room code checks', async () => {
    srv = await startServer({
      rateLimit: {
        maxFailuresPerWindow: 3,
        baseLockoutMs: 15_000,
      },
    });

    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${srv.baseUrl}/api/rooms/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '999999' }),
      });
      assert.equal(r.status, 404);
    }

    const blocked = await fetch(`${srv.baseUrl}/api/rooms/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '888888' }),
    });
    assert.equal(blocked.status, 429);
  });
});
