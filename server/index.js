import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';

import { JoinRateLimiter } from './rateLimit.js';
import {
  MAX_UPLOAD_BYTES,
  cleanUploadDir,
  createUploadMiddleware,
  fetchYouTubeOEmbedTitle,
  inferAudioMime,
  parseYouTubeInput,
  parseYouTubeUrl,
  removeFileSafe,
  sanitizeTitle,
} from './media.js';
import {
  HOP_INTERVALS_MS,
  ORBIT_MODES,
  REVERB_MODES,
  RoomManager,
  SPEAKER_POSITIONS,
  clampDelayMs,
  isValidRoomCode,
  sanitizeDeviceName,
} from './rooms.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

export function createSoundroomServer(options = {}) {
  const trustProxy = options.trustProxy ?? process.env.TRUST_PROXY === '1';
  const app = express();
  if (trustProxy) {
    app.set('trust proxy', 1);
  }

  const rateLimiter = new JoinRateLimiter(options.rateLimit);
  const rooms = new RoomManager(options.rooms);
  const upload = createUploadMiddleware();

  if (options.cleanUploads !== false) {
    cleanUploadDir();
  }

  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  // Helpful security headers while allowing official YouTube embeds
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader(
      'Permissions-Policy',
      'autoplay=(self "https://www.youtube.com"), encrypted-media=(self "https://www.youtube.com"), wake-lock=(self)'
    );
    next();
  });

  function getClientIp(req) {
    if (trustProxy) {
      const fwd = req.headers['x-forwarded-for'];
      if (typeof fwd === 'string' && fwd.trim()) {
        return fwd.split(',')[0].trim();
      }
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  function getWsIp(req) {
    return getClientIp(req);
  }

  function getBaseUrl(req) {
    if (process.env.PUBLIC_URL) {
      return process.env.PUBLIC_URL.replace(/\/+$/, '');
    }
    const proto = trustProxy && req.headers['x-forwarded-proto']
      ? String(req.headers['x-forwarded-proto']).split(',')[0].trim()
      : req.protocol || 'http';
    const host = req.get('host');
    return `${proto}://${host}`;
  }

  function sendJson(ws, payload) {
    if (ws && ws.readyState === 1 /* WebSocket.OPEN */) {
      ws.send(JSON.stringify(payload));
    }
  }

  function broadcastRoomState(room, extra = {}) {
    const payload = JSON.stringify({
      type: 'room_state',
      room: rooms.serializeRoom(room),
      ...extra,
    });
    for (const ws of room.sockets.values()) {
      if (ws.readyState === 1) {
        ws.send(payload);
      }
    }
  }

  function broadcastToRoom(room, message) {
    const raw = JSON.stringify(message);
    for (const ws of room.sockets.values()) {
      if (ws.readyState === 1) {
        ws.send(raw);
      }
    }
  }

  // Best-effort background title resolution via official YouTube oEmbed API.
  // Updates queue entries (and active source if matching) without blocking playback.
  async function enrichQueueTitles(roomCode, entries) {
    const list = entries.filter((e) => e.title.startsWith('YouTube (')).slice(0, 40);
    if (list.length === 0) return;

    const concurrency = 3;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, list.length) }, async () => {
      while (cursor < list.length) {
        const entry = list[cursor++];
        const title = await fetchYouTubeOEmbedTitle(entry.videoId);
        if (!title) continue;
        const room = rooms.getRoom(roomCode);
        if (!room) return;
        const live = room.queue.find((q) => q.queueId === entry.queueId);
        if (live && live.title.startsWith('YouTube (')) {
          live.title = title;
        }
        if (
          room.playback.source?.type === 'youtube' &&
          room.playback.source.videoId === entry.videoId &&
          room.playback.source.title.startsWith('YouTube (')
        ) {
          room.playback.source.title = title;
        }
      }
    });

    await Promise.all(workers);
    const room = rooms.getRoom(roomCode);
    if (room && room.clients.size > 0) {
      broadcastRoomState(room, { event: 'queue_updated' });
    }
  }

  // ---- SEO: robots.txt & sitemap.xml (auto-uses current origin / PUBLIC_URL) ----

  app.get('/robots.txt', (req, res) => {
    const baseUrl = getBaseUrl(req);
    res.type('text/plain; charset=utf-8').send(
      `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${baseUrl}/sitemap.xml\n`
    );
  });

  app.get('/sitemap.xml', (req, res) => {
    const baseUrl = getBaseUrl(req);
    const escaped = baseUrl.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    res.type('application/xml; charset=utf-8').send(
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      `  <url>\n` +
      `    <loc>${escaped}/</loc>\n` +
      `    <changefreq>weekly</changefreq>\n` +
      `    <priority>1.0</priority>\n` +
      `  </url>\n` +
      `</urlset>\n`
    );
  });

  // ---- REST API ----

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      serverTime: Date.now(),
      ...rooms.getStats(),
    });
  });

  // Create a new room (server always generates random unique 6-digit code)
  app.post('/api/rooms', (req, res) => {
    try {
      const creatorClientId = typeof req.body?.clientId === 'string' ? req.body.clientId : null;
      const room = rooms.createRoom({ creatorClientId });
      const inviteUrl = `${getBaseUrl(req)}/?room=${room.code}`;
      res.status(201).json({
        code: room.code,
        inviteUrl,
        emptyTtlMs: rooms.emptyTtlMs,
      });
    } catch (err) {
      res.status(503).json({ error: err.message || 'Could not create room.' });
    }
  });

  // Check if a room exists (rate-limited just like join)
  app.post('/api/rooms/check', (req, res) => {
    const ip = getClientIp(req);
    const check = rateLimiter.check(ip);
    if (!check.allowed) {
      res.setHeader('Retry-After', Math.ceil(check.retryAfterMs / 1000));
      return res.status(429).json({
        error: check.reason,
        retryAfterMs: check.retryAfterMs,
      });
    }

    rateLimiter.recordAttempt(ip);
    const rawCode = typeof req.body?.code === 'string' ? req.body.code.replace(/\s+/g, '') : '';
    if (!isValidRoomCode(rawCode)) {
      const fail = rateLimiter.recordFailure(ip);
      return res.status(400).json({
        error: 'Enter all 6 digits of the room code.',
        lockedOut: fail.lockedOut,
        retryAfterMs: fail.retryAfterMs || 0,
      });
    }

    const room = rooms.getRoom(rawCode);
    if (!room) {
      const fail = rateLimiter.recordFailure(ip);
      return res.status(404).json({
        error: `No active room found for code ${rawCode}.`,
        lockedOut: fail.lockedOut,
        retryAfterMs: fail.retryAfterMs || 0,
      });
    }

    rateLimiter.recordSuccess(ip);
    return res.json({
      exists: true,
      code: room.code,
      deviceCount: room.clients.size,
      hasSource: Boolean(room.playback.source),
    });
  });

  // Generate QR code SVG for a room invite link (works fully offline on LAN)
  app.get('/api/rooms/:code/qr', async (req, res) => {
    const code = req.params.code;
    if (!isValidRoomCode(code) || !rooms.hasRoom(code)) {
      return res.status(404).json({ error: 'Room not found.' });
    }
    const baseUrl = req.query.origin && typeof req.query.origin === 'string'
      ? req.query.origin.replace(/\/+$/, '')
      : getBaseUrl(req);
    // Validate custom origin to http/https only
    let safeOrigin = getBaseUrl(req);
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        safeOrigin = parsed.origin;
      }
    } catch {
      // Keep server-derived origin
    }
    const inviteUrl = `${safeOrigin}/?room=${code}`;
    try {
      const svg = await QRCode.toString(inviteUrl, {
        type: 'svg',
        margin: 1,
        width: 240,
        color: {
          dark: '#18191c',
          light: '#ffffff',
        },
        errorCorrectionLevel: 'M',
      });
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(svg);
    } catch {
      res.status(500).json({ error: 'Failed to generate QR code.' });
    }
  });

  // Upload an audio file (50 MB max) to a room
  app.post('/api/rooms/:code/upload', (req, res) => {
    const code = req.params.code;
    const room = rooms.getRoom(code);
    if (!room) {
      return res.status(404).json({ error: 'Room not found.' });
    }

    const clientId = String(req.headers['x-client-id'] || req.query.clientId || '');
    if (!rooms.canControl(room, clientId)) {
      return res.status(403).json({ error: 'Only the host can change audio in this room.' });
    }

    upload.single('audio')(req, res, (err) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({ error: 'File is too large. Maximum size is 50 MB.' });
        }
        return res.status(400).json({ error: err.message || 'Upload failed.' });
      }
      if (!req.file) {
        return res.status(400).json({ error: 'No audio file provided.' });
      }
      if (req.file.size > MAX_UPLOAD_BYTES) {
        removeFileSafe(req.file.path);
        return res.status(413).json({ error: 'File is too large. Maximum size is 50 MB.' });
      }

      // Re-check room still exists (could have expired mid-upload)
      const currentRoom = rooms.getRoom(code);
      if (!currentRoom) {
        removeFileSafe(req.file.path);
        return res.status(404).json({ error: 'Room no longer exists.' });
      }

      const fileId = crypto.randomBytes(10).toString('hex');
      const ext = path.extname(req.file.originalname || '').toLowerCase();
      const mimeType = inferAudioMime(ext, req.file.mimetype);
      const title = sanitizeTitle(req.body?.title || req.file.originalname, 'Uploaded audio');

      rooms.registerUploadedFile(currentRoom, {
        fileId,
        filePath: req.file.path,
        fileName: path.basename(req.file.originalname || `audio${ext}`),
        mimeType,
        size: req.file.size,
      });

      const source = {
        type: 'file',
        id: fileId,
        title,
        fileName: path.basename(req.file.originalname || `audio${ext}`),
        url: `/api/rooms/${code}/audio/${fileId}`,
        mimeType,
        size: req.file.size,
        duration: 0,
        uploadedAt: Date.now(),
        uploadedBy: clientId,
      };

      rooms.queueIndex = -1;
      rooms.setSource(currentRoom, source);
      broadcastRoomState(currentRoom, {
        event: 'source_changed',
        source,
      });

      return res.status(201).json({ source });
    });
  });

  // Stream uploaded audio file to room devices (supports HTTP Range)
  app.get('/api/rooms/:code/audio/:fileId', (req, res) => {
    const { code, fileId } = req.params;
    const meta = rooms.getUploadedFile(code, fileId);
    if (!meta || !fs.existsSync(meta.filePath)) {
      return res.status(404).json({ error: 'Audio file not found.' });
    }

    const stat = fs.statSync(meta.filePath);
    const totalSize = stat.size;
    res.setHeader('Content-Type', meta.mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=3600');

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) {
        return res.status(416).set('Content-Range', `bytes */${totalSize}`).end();
      }
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? parseInt(match[2], 10) : totalSize - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= totalSize) {
        return res.status(416).set('Content-Range', `bytes */${totalSize}`).end();
      }
      const safeEnd = Math.min(end, totalSize - 1);
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${safeEnd}/${totalSize}`);
      res.setHeader('Content-Length', safeEnd - start + 1);
      fs.createReadStream(meta.filePath, { start, end: safeEnd }).pipe(res);
      return;
    }

    res.setHeader('Content-Length', totalSize);
    fs.createReadStream(meta.filePath).pipe(res);
  });

  // Static client files (always revalidate HTML/CSS/JS so deploys take effect immediately)
  app.use(express.static(PUBLIC_DIR, {
    etag: true,
    maxAge: 0,
    setHeaders: (res, filePath) => {
      if (/\.(html|js|css)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }));

  // SPA fallback for GET requests not matching /api/*
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api/')) {
      return next();
    }
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  // ---- HTTP + WebSocket Server ----

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 32 * 1024 });

  // Server-side heartbeat to detect dropped mobile connections
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }
  }, 25_000);
  if (typeof heartbeat.unref === 'function') {
    heartbeat.unref();
  }

  wss.on('connection', (ws, req) => {
    const ip = getWsIp(req);
    ws.isAlive = true;
    ws.roomCode = null;
    ws.clientId = null;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    sendJson(ws, {
      type: 'connected',
      serverTime: Date.now(),
    });

    function detachFromRoom() {
      if (!ws.roomCode || !ws.clientId) return;
      const room = rooms.getRoom(ws.roomCode);
      const oldClientId = ws.clientId;
      ws.roomCode = null;
      ws.clientId = null;
      if (!room) return;

      const result = rooms.removeSocket(room, oldClientId, ws);
      if (!result) return;

      const extra = {};
      if (result.newHostId) {
        extra.event = 'host_changed';
        extra.newHostId = result.newHostId;
      }

      if (room.clients.size > 0) {
        // If we were waiting for ready and the slow client left, auto-start!
        if (room.pendingPlay && result.readyNow) {
          const playback = rooms.consumePendingPlayIfReady(room);
          if (playback) {
            broadcastRoomState(room, {
              event: 'playback_scheduled',
              newHostId: result.newHostId || undefined,
            });
            return;
          }
        }
        if (result.hopRetargeted && !extra.event) {
          extra.event = 'hop_changed';
        }
        broadcastRoomState(room, extra);
      }
    }

    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return sendJson(ws, { type: 'error', message: 'Invalid JSON payload.' });
      }
      if (!msg || typeof msg.type !== 'string') return;

      // Clock sync ping/pong (always answered immediately for minimal jitter)
      if (msg.type === 'ping') {
        const t1 = Date.now();
        return sendJson(ws, {
          type: 'pong',
          id: msg.id,
          t0: msg.t0,
          t1,
          t2: Date.now(),
        });
      }

      if (msg.type === 'join_room') {
        const check = rateLimiter.check(ip);
        if (!check.allowed) {
          return sendJson(ws, {
            type: 'join_error',
            code: 'RATE_LIMITED',
            message: check.reason,
            retryAfterMs: check.retryAfterMs,
          });
        }

        rateLimiter.recordAttempt(ip);
        const rawCode = typeof msg.code === 'string' ? msg.code.replace(/\s+/g, '') : '';
        if (!isValidRoomCode(rawCode)) {
          const fail = rateLimiter.recordFailure(ip);
          return sendJson(ws, {
            type: 'join_error',
            code: fail.lockedOut ? 'RATE_LIMITED' : 'INVALID_CODE',
            message: fail.lockedOut
              ? 'Too many failed attempts. Please wait before trying again.'
              : 'Enter all 6 digits of the room code.',
            retryAfterMs: fail.retryAfterMs || 0,
          });
        }

        const room = rooms.getRoom(rawCode);
        if (!room) {
          const fail = rateLimiter.recordFailure(ip);
          return sendJson(ws, {
            type: 'join_error',
            code: fail.lockedOut ? 'RATE_LIMITED' : 'NOT_FOUND',
            message: fail.lockedOut
              ? 'Too many failed attempts. Please wait before trying again.'
              : `No active room found for code ${rawCode}.`,
            retryAfterMs: fail.retryAfterMs || 0,
          });
        }

        rateLimiter.recordSuccess(ip);

        // Leave previous room if switching
        if (ws.roomCode && ws.roomCode !== rawCode) {
          detachFromRoom();
        }

        const client = rooms.addOrUpdateClient(room, ws, {
          clientId: msg.clientId,
          name: msg.name,
          position: msg.position,
          delayMs: msg.delayMs,
          deviceType: msg.deviceType,
          isCreator: Boolean(msg.isCreator),
        });

        ws.roomCode = room.code;
        ws.clientId = client.clientId;

        sendJson(ws, {
          type: 'joined',
          clientId: client.clientId,
          room: rooms.serializeRoom(room),
        });

        broadcastRoomState(room, {
          event: 'device_joined',
          deviceName: client.name,
          clientId: client.clientId,
        });
        return;
      }

      if (msg.type === 'leave_room') {
        detachFromRoom();
        sendJson(ws, { type: 'left_room' });
        return;
      }

      // All remaining messages require being inside a room
      if (!ws.roomCode || !ws.clientId) return;
      const room = rooms.getRoom(ws.roomCode);
      if (!room) {
        ws.roomCode = null;
        ws.clientId = null;
        return sendJson(ws, { type: 'error', message: 'Room expired or closed.' });
      }
      const client = room.clients.get(ws.clientId);
      if (!client) return;
      client.lastSeen = Date.now();

      switch (msg.type) {
        case 'update_device': {
          let changed = false;
          if (typeof msg.name === 'string') {
            const nextName = sanitizeDeviceName(msg.name, client.name);
            if (nextName !== client.name) {
              client.name = nextName;
              changed = true;
            }
          }
          if (typeof msg.position === 'string' && SPEAKER_POSITIONS.has(msg.position)) {
            if (msg.position !== client.position) {
              client.position = msg.position;
              changed = true;
            }
          }
          if (msg.delayMs !== undefined) {
            const nextDelay = clampDelayMs(msg.delayMs);
            if (nextDelay !== client.delayMs) {
              client.delayMs = nextDelay;
              changed = true;
            }
          }
          if (typeof msg.soundEnabled === 'boolean' && msg.soundEnabled !== client.soundEnabled) {
            client.soundEnabled = msg.soundEnabled;
            changed = true;
          }
          if (changed) broadcastRoomState(room);
          break;
        }

        case 'client_telemetry': {
          if (Number.isFinite(msg.offsetMs)) client.offsetMs = Math.round(msg.offsetMs);
          if (Number.isFinite(msg.rttMs)) client.rttMs = Math.round(msg.rttMs);
          if (Number.isFinite(msg.driftMs)) client.driftMs = Math.round(msg.driftMs * 10) / 10;
          else if (msg.driftMs === null) client.driftMs = null;
          if (typeof msg.soundEnabled === 'boolean') client.soundEnabled = msg.soundEnabled;
          if (typeof msg.status === 'string' && ['idle', 'loading', 'ready', 'blocked', 'playing', 'error'].includes(msg.status)) {
            client.status = msg.status;
          }
          if (typeof msg.errorMessage === 'string' || msg.errorMessage === null) {
            client.errorMessage = msg.errorMessage ? String(msg.errorMessage).slice(0, 180) : null;
          }
          broadcastRoomState(room);
          break;
        }

        case 'client_ready': {
          const accepted = rooms.markClientReady(room, client.clientId, {
            sourceRevision: msg.sourceRevision,
            duration: msg.duration,
          });
          if (!accepted) return;

          // If host requested play and we were waiting for everyone to load, start now!
          const scheduled = rooms.consumePendingPlayIfReady(room);
          if (scheduled) {
            broadcastRoomState(room, { event: 'playback_scheduled' });
          } else {
            broadcastRoomState(room);
          }
          break;
        }

        case 'set_guest_control': {
          if (!rooms.isHost(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Only the host can change room permissions.' });
          }
          room.allowGuestControl = Boolean(msg.allow);
          broadcastRoomState(room, { event: 'permissions_changed' });
          break;
        }

        case 'set_source': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Only the host can change the audio source.' });
          }

          if (msg.sourceType === 'youtube') {
            const parsed = parseYouTubeUrl(msg.url);
            if (!parsed) {
              return sendJson(ws, { type: 'error', message: 'Please paste a valid YouTube video link.' });
            }
            const added = rooms.addQueueItems(
              room,
              [{ videoId: parsed.videoId, title: msg.title }],
              client.name
            );
            const targetIdx = added.length > 0 ? room.queue.length - 1 : -1;
            const source = targetIdx >= 0
              ? rooms.loadQueueItemAt(room, targetIdx, { autoPlay: false, requestedBy: client.clientId })
              : {
                  type: 'youtube',
                  id: parsed.videoId,
                  videoId: parsed.videoId,
                  url: parsed.canonicalUrl,
                  title: sanitizeTitle(msg.title || `YouTube (${parsed.videoId})`, 'YouTube video'),
                  duration: 0,
                  setAt: Date.now(),
                  setBy: client.clientId,
                };
            if (targetIdx < 0) {
              room.queueIndex = -1;
              rooms.setSource(room, source);
            }
            broadcastRoomState(room, { event: 'source_changed', source });
            if (added.length > 0) {
              enrichQueueTitles(room.code, added);
            }
            return;
          }

          if (msg.sourceType === 'none') {
            room.queueIndex = -1;
            rooms.setSource(room, null);
            broadcastRoomState(room, { event: 'source_changed', source: null });
            return;
          }

          return sendJson(ws, { type: 'error', message: 'Unsupported audio source type.' });
        }

        case 'queue_add': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Only the host can add songs to the queue.' });
          }
          const parsed = parseYouTubeInput(msg.url);
          if (!parsed || !parsed.videoId) {
            return sendJson(ws, { type: 'error', message: 'Please paste a valid YouTube video link.' });
          }
          const added = rooms.addQueueItems(
            room,
            [{ videoId: parsed.videoId, title: msg.title }],
            client.name
          );
          if (added.length === 0) {
            return sendJson(ws, { type: 'error', message: 'Queue is full (100 songs max).' });
          }
          const shouldStart = Boolean(msg.playNow) || !room.playback.source;
          if (shouldStart) {
            const idx = room.queue.length - 1;
            const source = rooms.loadQueueItemAt(room, idx, {
              autoPlay: Boolean(msg.autoPlay),
              requestedBy: client.clientId,
            });
            broadcastRoomState(room, { event: 'source_changed', source });
          } else {
            broadcastRoomState(room, { event: 'queue_updated' });
          }
          enrichQueueTitles(room.code, added);
          break;
        }

        case 'queue_add_batch': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Only the host can import playlists.' });
          }
          const rawIds = Array.isArray(msg.videoIds) ? msg.videoIds : [];
          const items = [];
          for (const raw of rawIds) {
            const id = typeof raw === 'string' ? raw.trim() : '';
            if (/^[A-Za-z0-9_-]{11}$/.test(id)) {
              items.push({ videoId: id });
            }
          }
          if (items.length === 0) {
            return sendJson(ws, { type: 'error', message: 'No playable videos found in that playlist.' });
          }
          const startIdx = room.queue.length;
          const added = rooms.addQueueItems(room, items, client.name);
          if (added.length === 0) {
            return sendJson(ws, { type: 'error', message: 'Queue is full (100 songs max).' });
          }
          const shouldStart = Boolean(msg.playNow) || !room.playback.source;
          if (shouldStart) {
            const source = rooms.loadQueueItemAt(room, startIdx, {
              autoPlay: false,
              requestedBy: client.clientId,
            });
            broadcastRoomState(room, {
              event: 'source_changed',
              source,
              importedCount: added.length,
            });
          } else {
            broadcastRoomState(room, {
              event: 'queue_updated',
              importedCount: added.length,
            });
          }
          enrichQueueTitles(room.code, added);
          break;
        }

        case 'queue_play': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Playback controls are locked to the host.' });
          }
          const idx = typeof msg.queueId === 'string'
            ? room.queue.findIndex((q) => q.queueId === msg.queueId)
            : Number(msg.index);
          if (!Number.isInteger(idx) || idx < 0 || idx >= room.queue.length) return;
          const source = rooms.loadQueueItemAt(room, idx, {
            autoPlay: true,
            requestedBy: client.clientId,
          });
          broadcastRoomState(room, { event: 'source_changed', source });
          break;
        }

        case 'queue_next': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Playback controls are locked to the host.' });
          }
          if (room.queue.length === 0) return;
          const nextIdx = room.queueIndex >= 0 ? room.queueIndex + 1 : 0;
          if (nextIdx >= room.queue.length) {
            return sendJson(ws, { type: 'error', message: 'Already at the end of the queue.' });
          }
          const source = rooms.loadQueueItemAt(room, nextIdx, {
            autoPlay: Boolean(msg.autoPlay ?? room.playback.isPlaying),
            requestedBy: client.clientId,
          });
          broadcastRoomState(room, { event: 'source_changed', source });
          break;
        }

        case 'queue_prev': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Playback controls are locked to the host.' });
          }
          if (room.queue.length === 0) return;
          const prevIdx = room.queueIndex > 0 ? room.queueIndex - 1 : 0;
          const source = rooms.loadQueueItemAt(room, prevIdx, {
            autoPlay: Boolean(msg.autoPlay ?? room.playback.isPlaying),
            requestedBy: client.clientId,
          });
          broadcastRoomState(room, { event: 'source_changed', source });
          break;
        }

        case 'queue_remove': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Only the host can edit the queue.' });
          }
          if (rooms.removeQueueItem(room, msg.queueId)) {
            broadcastRoomState(room, { event: 'queue_updated' });
          }
          break;
        }

        case 'queue_move': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Only the host can reorder the queue.' });
          }
          const dir = msg.direction === 'up' ? 'up' : 'down';
          if (rooms.moveQueueItem(room, msg.queueId, dir)) {
            broadcastRoomState(room, { event: 'queue_updated' });
          }
          break;
        }

        case 'queue_clear': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Only the host can clear the queue.' });
          }
          rooms.clearQueue(room);
          broadcastRoomState(room, { event: 'queue_updated' });
          break;
        }

        case 'track_ended': {
          // Host reports current YouTube video finished -> auto-advance queue in sync!
          if (!rooms.isHost(room, client.clientId)) return;
          if (!room.playback.source || msg.sourceRevision !== room.playback.revision) return;
          if (room.queueIndex >= 0 && room.queueIndex + 1 < room.queue.length) {
            const source = rooms.loadQueueItemAt(room, room.queueIndex + 1, {
              autoPlay: true,
              requestedBy: client.clientId,
            });
            broadcastRoomState(room, { event: 'source_changed', source });
          } else {
            rooms.pause(room, { position: room.playback.duration || undefined });
            broadcastRoomState(room, { event: 'playback_paused' });
          }
          break;
        }

        case 'set_spatial': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Only the host can change spatial audio settings.' });
          }
          let changed = false;
          if (typeof msg.orbitMode === 'string' && ORBIT_MODES.has(msg.orbitMode)) {
            if (room.spatial.orbitMode !== msg.orbitMode) {
              room.spatial.orbitMode = msg.orbitMode;
              room.spatial.orbitStartedAt = Date.now();
              // Turn off Speaker Hop when enabling Orbit so effects don't fight each other
              if (msg.orbitMode !== 'off' && room.hop.active) {
                rooms.stopHop(room);
              }
              changed = true;
            }
          }
          if (typeof msg.reverbMode === 'string' && REVERB_MODES.has(msg.reverbMode)) {
            if (room.spatial.reverbMode !== msg.reverbMode) {
              room.spatial.reverbMode = msg.reverbMode;
              changed = true;
            }
          }
          if (changed) {
            broadcastRoomState(room, { event: 'spatial_changed' });
          }
          break;
        }

        case 'set_hop': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Only the host can control Speaker Hop.' });
          }
          const notifyHop = (r) => broadcastRoomState(r, { event: 'hop_changed' });
          if (typeof msg.active === 'boolean') {
            if (msg.active) {
              // Turn off Orbit so Speaker Hop stays clean and unmistakable
              if (room.spatial.orbitMode !== 'off') {
                room.spatial.orbitMode = 'off';
              }
              rooms.startHop(room, { intervalMs: msg.intervalMs, onHop: notifyHop });
            } else {
              rooms.stopHop(room);
            }
            broadcastRoomState(room, { event: 'hop_changed' });
            break;
          }
          if (msg.intervalMs !== undefined && HOP_INTERVALS_MS.has(Number(msg.intervalMs))) {
            rooms.setHopInterval(room, Number(msg.intervalMs), notifyHop);
            broadcastRoomState(room, { event: 'hop_changed' });
          }
          break;
        }

        case 'update_source_meta': {
          // Allow ready clients (e.g. YouTube title & duration) to fill missing metadata
          if (!room.playback.source) return;
          if (msg.sourceRevision !== room.playback.revision) return;
          let updated = false;
          if (typeof msg.title === 'string' && msg.title.trim()) {
            const clean = msg.title.trim().slice(0, 120);
            if (room.playback.source.title.startsWith('YouTube (')) {
              room.playback.source.title = clean;
              updated = true;
            }
          }
          if (typeof msg.duration === 'number' && Number.isFinite(msg.duration) && msg.duration > 0) {
            if (!room.playback.duration || Math.abs(room.playback.duration - msg.duration) > 1) {
              room.playback.duration = msg.duration;
              room.playback.source.duration = msg.duration;
              updated = true;
            }
          }
          if (updated) broadcastRoomState(room);
          break;
        }

        case 'play': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Playback controls are locked to the host.' });
          }
          const result = rooms.requestPlay(room, {
            position: msg.position,
            force: Boolean(msg.force),
            requestedBy: client.clientId,
          });
          if (result.error) {
            return sendJson(ws, { type: 'error', message: result.error });
          }
          broadcastRoomState(room, {
            event: result.scheduled ? 'playback_scheduled' : 'waiting_for_ready',
          });
          break;
        }

        case 'pause': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Playback controls are locked to the host.' });
          }
          rooms.pause(room, { position: msg.position });
          broadcastRoomState(room, { event: 'playback_paused' });
          break;
        }

        case 'seek': {
          if (!rooms.canControl(room, client.clientId)) {
            return sendJson(ws, { type: 'error', message: 'Playback controls are locked to the host.' });
          }
          rooms.seek(room, msg.position);
          broadcastRoomState(room, { event: 'playback_seeked' });
          break;
        }

        case 'sync_beep': {
          // Schedule a room-wide 4-beat calibration beep on the exact server clock
          const startAt = Date.now() + 900;
          const intervalMs = 750;
          const count = 4;
          room.lastBeep = { startAt, intervalMs, count, by: client.name };
          broadcastToRoom(room, {
            type: 'sync_beep',
            startAt,
            intervalMs,
            count,
            by: client.name,
          });
          break;
        }

        default:
          break;
      }
    });

    ws.on('close', detachFromRoom);
    ws.on('error', detachFromRoom);
  });

  function close() {
    clearInterval(heartbeat);
    rateLimiter.destroy();
    rooms.destroy();
    return new Promise((resolve) => {
      for (const ws of wss.clients) {
        try {
          ws.terminate();
        } catch {
          // Ignore
        }
      }
      wss.close(() => {
        server.close(() => resolve());
      });
    });
  }

  return { app, server, wss, rooms, rateLimiter, close };
}

export function getLocalLanAddresses() {
  const results = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        results.push({ name, address: net.address });
      }
    }
  }
  return results;
}

// Start server when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const instance = createSoundroomServer();

  instance.server.listen(port, host, () => {
    console.log(`\n  Soundroom server listening on http://localhost:${port}`);
    const lan = getLocalLanAddresses();
    if (lan.length > 0) {
      console.log('  Local network URLs (open on phones on the same Wi-Fi):');
      for (const iface of lan) {
        console.log(`    • http://${iface.address}:${port}  (${iface.name})`);
      }
    }
    console.log('');
  });

  const shutdown = async () => {
    console.log('\n  Shutting down Soundroom...');
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
