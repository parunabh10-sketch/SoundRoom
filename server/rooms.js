import crypto from 'node:crypto';
import { removeFileSafe } from './media.js';

export const EMPTY_ROOM_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const SPEAKER_POSITIONS = new Set([
  'full',
  'front-left',
  'front-right',
  'rear',
  'bass',
]);

export const ORBIT_MODES = new Set(['off', 'slow', 'fast', 'pingpong']);
export const REVERB_MODES = new Set(['dry', 'room', 'hall', 'arena']);
export const HOP_INTERVALS_MS = new Set([5000, 7000, 10000]);
export const HOP_CROSSFADE_MS = 900; // Smooth but fast equal-power fade (~0.9s)

export const LEAD_TIME_FILE_MS = 850;
export const LEAD_TIME_EMBED_MS = 1200;
export const MAX_QUEUE_SIZE = 100;

export function isValidRoomCode(code) {
  return typeof code === 'string' && /^\d{6}$/.test(code);
}

export function sanitizeDeviceName(raw, fallback = 'Speaker') {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 32);
  return trimmed || fallback;
}

export function clampDelayMs(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.max(-500, Math.min(500, Math.round(num)));
}

export class RoomManager {
  constructor(options = {}) {
    this.emptyTtlMs = options.emptyTtlMs ?? EMPTY_ROOM_TTL_MS;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onRoomDeleted = options.onRoomDeleted ?? (() => {});
    /** @type {Map<string, object>} */
    this.rooms = new Map();
    /** @type {Map<string, object>} fileId -> { roomCode, filePath, mimeType, fileName, size } */
    this.files = new Map();
  }

  generateUniqueCode() {
    if (this.rooms.size >= 999_000) {
      throw new Error('Room capacity reached');
    }
    for (let i = 0; i < 1000; i++) {
      const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
      if (!this.rooms.has(code)) return code;
    }
    // Fallback linear scan (never realistically reached)
    for (let n = 0; n < 1_000_000; n++) {
      const code = n.toString().padStart(6, '0');
      if (!this.rooms.has(code)) return code;
    }
    throw new Error('Unable to generate room code');
  }

  createRoom(options = {}) {
    const now = this.nowFn();
    const code = this.generateUniqueCode();
    const creatorClientId = options.creatorClientId || null;
    const room = {
      code,
      createdAt: now,
      emptySince: now,
      deleteTimer: null,
      hostClientId: creatorClientId,
      allowGuestControl: false,
      /** @type {Map<string, object>} */
      clients: new Map(), // clientId -> client state
      /** @type {Map<string, object>} */
      sockets: new Map(), // clientId -> ws
      pendingPlay: null, // { requestedAt, requestedBy, position, leadTimeMs, timer }
      playback: {
        source: null,
        isPlaying: false,
        waitingForReady: false,
        anchorServerTime: null,
        anchorPosition: 0,
        scheduledStartAt: null,
        duration: 0,
        revision: 0,
      },
      spatial: {
        orbitMode: 'off',       // off | slow | fast | pingpong
        orbitStartedAt: now,
        reverbMode: 'dry',      // dry | room | hall | arena
      },
      hop: {
        active: false,
        fromClientId: null,
        toClientId: null,
        startedAt: null,
        crossfadeMs: HOP_CROSSFADE_MS,
        intervalMs: 7000,
      },
      hopTimer: null,
      queue: [],
      queueIndex: -1,
      lastBeep: null,
    };

    this.rooms.set(code, room);
    this._scheduleEmptyDelete(room);
    return room;
  }

  getRoom(code) {
    if (!isValidRoomCode(code)) return null;
    return this.rooms.get(code) || null;
  }

  hasRoom(code) {
    return this.getRoom(code) !== null;
  }

  _clearEmptyDelete(room) {
    if (room.deleteTimer) {
      clearTimeout(room.deleteTimer);
      room.deleteTimer = null;
    }
    room.emptySince = null;
  }

  _scheduleEmptyDelete(room) {
    this._clearEmptyDelete(room);
    room.emptySince = this.nowFn();
    room.deleteTimer = setTimeout(() => {
      this.deleteRoom(room.code);
    }, this.emptyTtlMs);
    if (typeof room.deleteTimer.unref === 'function') {
      room.deleteTimer.unref();
    }
  }

  deleteRoom(code) {
    const room = this.rooms.get(code);
    if (!room) return false;
    this._clearEmptyDelete(room);
    this._clearPendingPlay(room);
    this._clearHopTimer(room);

    // Delete any uploaded files owned by this room
    for (const [fileId, meta] of this.files.entries()) {
      if (meta.roomCode === code) {
        removeFileSafe(meta.filePath);
        this.files.delete(fileId);
      }
    }

    this.rooms.delete(code);
    this.onRoomDeleted(code);
    return true;
  }

  _clearPendingPlay(room) {
    if (room.pendingPlay?.timer) {
      clearTimeout(room.pendingPlay.timer);
    }
    room.pendingPlay = null;
    room.playback.waitingForReady = false;
  }

  registerUploadedFile(room, meta) {
    // Clean up any previous file belonging to this room
    for (const [fileId, existing] of this.files.entries()) {
      if (existing.roomCode === room.code) {
        removeFileSafe(existing.filePath);
        this.files.delete(fileId);
      }
    }
    this.files.set(meta.fileId, {
      ...meta,
      roomCode: room.code,
    });
  }

  getUploadedFile(roomCode, fileId) {
    const meta = this.files.get(fileId);
    if (!meta || meta.roomCode !== roomCode) return null;
    return meta;
  }

  addOrUpdateClient(room, ws, { clientId, name, position, delayMs, deviceType, isCreator }) {
    this._clearEmptyDelete(room);
    const now = this.nowFn();
    const id = typeof clientId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(clientId)
      ? clientId
      : crypto.randomBytes(12).toString('hex');

    const existingSocket = room.sockets.get(id);
    if (existingSocket && existingSocket !== ws) {
      try {
        existingSocket.close(4001, 'Replaced by newer connection');
      } catch {
        // Ignore close error
      }
    }

    let client = room.clients.get(id);
    if (client) {
      // Reconnecting client keeps its order and preferences
      client.name = name ? sanitizeDeviceName(name, client.name) : client.name;
      client.connected = true;
      client.lastSeen = now;
      if (position && SPEAKER_POSITIONS.has(position)) {
        client.position = position;
      }
      if (delayMs !== undefined) {
        client.delayMs = clampDelayMs(delayMs);
      }
      if (deviceType) {
        client.deviceType = deviceType === 'mobile' ? 'mobile' : 'desktop';
      }
      // Re-verify ready status against current source revision
      client.readySourceRevision = null;
      client.status = room.playback.source ? 'loading' : 'idle';
    } else {
      const idx = room.clients.size + 1;
      client = {
        clientId: id,
        name: sanitizeDeviceName(name, `Speaker ${idx}`),
        position: SPEAKER_POSITIONS.has(position) ? position : 'full',
        delayMs: clampDelayMs(delayMs ?? 0),
        deviceType: deviceType === 'mobile' ? 'mobile' : 'desktop',
        joinedAt: now,
        lastSeen: now,
        connected: true,
        status: room.playback.source ? 'loading' : 'idle', // idle | loading | ready | blocked | playing | error
        readySourceRevision: null,
        offsetMs: null,
        rttMs: null,
        driftMs: null,
        errorMessage: null,
        soundEnabled: true,
      };
      room.clients.set(id, client);
    }

    room.sockets.set(id, ws);

    // Assign host if room has no connected host (or creator reclaims empty room)
    const currentHost = room.hostClientId ? room.clients.get(room.hostClientId) : null;
    if (!currentHost || !currentHost.connected || (isCreator && room.clients.size === 1)) {
      room.hostClientId = id;
    }

    return client;
  }

  removeSocket(room, clientId, ws) {
    // Ignore stale socket close if replaced by a newer socket
    const activeWs = room.sockets.get(clientId);
    if (activeWs && activeWs !== ws) return null;

    room.sockets.delete(clientId);
    const client = room.clients.get(clientId);
    if (!client) return null;

    const wasHost = room.hostClientId === clientId;
    room.clients.delete(clientId);

    let newHostId = null;
    if (room.clients.size === 0) {
      room.hostClientId = null;
      this._clearPendingPlay(room);
      this._clearHopTimer(room);
      room.hop.active = false;
      room.hop.fromClientId = null;
      room.hop.toClientId = null;
      room.hop.startedAt = null;
      this._scheduleEmptyDelete(room);
    } else if (wasHost) {
      // Hand off host to the earliest-joined remaining client
      const sorted = Array.from(room.clients.values()).sort((a, b) => a.joinedAt - b.joinedAt);
      room.hostClientId = sorted[0].clientId;
      newHostId = room.hostClientId;
    }

    // If the active Speaker Hop target left, immediately jump to another connected device
    let hopRetargeted = false;
    if (room.hop.active && room.clients.size > 0 && (room.hop.toClientId === clientId || !room.clients.has(room.hop.toClientId))) {
      this._pickNextHopTarget(room, { fromClientId: null });
      hopRetargeted = true;
    }

    // If we were waiting for ready and the missing client just left, check if everyone remaining is ready
    const readyNow = this.areAllClientsReady(room);
    return { removed: true, wasHost, newHostId, readyNow, hopRetargeted };
  }

  canControl(room, clientId) {
    if (!room || !clientId) return false;
    if (!room.clients.has(clientId)) return false;
    return room.hostClientId === clientId || room.allowGuestControl;
  }

  isHost(room, clientId) {
    return Boolean(room && clientId && room.hostClientId === clientId);
  }

  getLeadTimeMs(room) {
    if (!room.playback.source) return LEAD_TIME_FILE_MS;
    return room.playback.source.type === 'file' ? LEAD_TIME_FILE_MS : LEAD_TIME_EMBED_MS;
  }

  getCurrentPosition(room, atServerTime = this.nowFn()) {
    const p = room.playback;
    if (!p.source) return 0;
    if (!p.isPlaying || p.scheduledStartAt === null) {
      return p.anchorPosition;
    }
    if (atServerTime < p.scheduledStartAt) {
      return p.anchorPosition;
    }
    const elapsedSec = (atServerTime - p.scheduledStartAt) / 1000;
    const pos = p.anchorPosition + elapsedSec;
    if (p.duration > 0) {
      return Math.min(p.duration, Math.max(0, pos));
    }
    return Math.max(0, pos);
  }

  setSource(room, source) {
    this._clearPendingPlay(room);
    room.playback.revision += 1;
    room.playback.source = source;
    room.playback.isPlaying = false;
    room.playback.waitingForReady = false;
    room.playback.anchorServerTime = this.nowFn();
    room.playback.anchorPosition = 0;
    room.playback.scheduledStartAt = null;
    room.playback.duration = source?.duration || 0;

    for (const client of room.clients.values()) {
      client.readySourceRevision = null;
      client.status = source ? 'loading' : 'idle';
      client.errorMessage = null;
      client.driftMs = null;
    }
    return room.playback;
  }

  markClientReady(room, clientId, { sourceRevision, duration } = {}) {
    const client = room.clients.get(clientId);
    if (!client) return false;
    if (room.playback.source && sourceRevision !== undefined && sourceRevision !== room.playback.revision) {
      return false;
    }
    client.readySourceRevision = room.playback.revision;
    client.status = room.playback.isPlaying ? 'playing' : 'ready';
    client.errorMessage = null;
    if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
      if (!room.playback.duration || room.playback.duration < duration) {
        room.playback.duration = duration;
      }
    }
    return true;
  }

  getReadySummary(room) {
    const total = room.clients.size;
    let ready = 0;
    const notReady = [];
    for (const c of room.clients.values()) {
      if (c.readySourceRevision === room.playback.revision && room.playback.source) {
        ready += 1;
      } else {
        notReady.push(c.name);
      }
    }
    return { ready, total, notReady, allReady: total > 0 && ready === total };
  }

  areAllClientsReady(room) {
    return this.getReadySummary(room).allReady;
  }

  /**
   * Schedule playback slightly in the future on the server clock.
   * Returns { scheduled: true, playback } or { waiting: true, readySummary }.
   */
  requestPlay(room, { position, force = false, requestedBy = null } = {}) {
    if (!room.playback.source) {
      return { error: 'No audio source loaded.' };
    }
    const targetPos = typeof position === 'number' && Number.isFinite(position)
      ? Math.max(0, position)
      : this.getCurrentPosition(room);

    const readySummary = this.getReadySummary(room);
    if (!force && !readySummary.allReady) {
      this._clearPendingPlay(room);
      room.playback.waitingForReady = true;
      room.playback.anchorPosition = targetPos;
      room.playback.isPlaying = false;
      room.playback.scheduledStartAt = null;
      room.pendingPlay = {
        requestedAt: this.nowFn(),
        requestedBy,
        position: targetPos,
        leadTimeMs: this.getLeadTimeMs(room),
      };
      return { waiting: true, readySummary };
    }

    return {
      scheduled: true,
      playback: this._scheduleStart(room, targetPos),
    };
  }

  _scheduleStart(room, position) {
    this._clearPendingPlay(room);
    const now = this.nowFn();
    const leadTimeMs = this.getLeadTimeMs(room);
    const clampedPos = room.playback.duration > 0
      ? Math.min(room.playback.duration, Math.max(0, position))
      : Math.max(0, position);

    room.playback.isPlaying = true;
    room.playback.waitingForReady = false;
    room.playback.anchorPosition = clampedPos;
    room.playback.anchorServerTime = now;
    room.playback.scheduledStartAt = now + leadTimeMs;
    return room.playback;
  }

  consumePendingPlayIfReady(room) {
    if (!room.pendingPlay) return null;
    if (!this.areAllClientsReady(room)) return null;
    const pos = room.pendingPlay.position;
    return this._scheduleStart(room, pos);
  }

  pause(room, { position } = {}) {
    this._clearPendingPlay(room);
    const now = this.nowFn();
    const currentPos = typeof position === 'number' && Number.isFinite(position)
      ? Math.max(0, position)
      : this.getCurrentPosition(room, now);
    room.playback.isPlaying = false;
    room.playback.waitingForReady = false;
    room.playback.anchorPosition = room.playback.duration > 0
      ? Math.min(room.playback.duration, currentPos)
      : currentPos;
    room.playback.anchorServerTime = now;
    room.playback.scheduledStartAt = null;
    for (const client of room.clients.values()) {
      if (client.status === 'playing') {
        client.status = 'ready';
      }
    }
    return room.playback;
  }

  seek(room, position) {
    if (!room.playback.source) return null;
    const now = this.nowFn();
    const clamped = room.playback.duration > 0
      ? Math.min(room.playback.duration, Math.max(0, Number(position) || 0))
      : Math.max(0, Number(position) || 0);

    if (room.playback.isPlaying) {
      return this._scheduleStart(room, clamped);
    }

    room.playback.anchorPosition = clamped;
    room.playback.anchorServerTime = now;
    room.playback.scheduledStartAt = null;
    if (room.pendingPlay) {
      room.pendingPlay.position = clamped;
    }
    return room.playback;
  }

  addQueueItems(room, items, addedByName = 'Guest') {
    const added = [];
    for (const item of items) {
      if (room.queue.length >= MAX_QUEUE_SIZE) break;
      if (!item || !/^[A-Za-z0-9_-]{11}$/.test(item.videoId)) continue;
      const entry = {
        queueId: crypto.randomBytes(6).toString('hex'),
        type: 'youtube',
        videoId: item.videoId,
        url: `https://www.youtube.com/watch?v=${item.videoId}`,
        title: sanitizeDeviceName(item.title, '') || `YouTube (${item.videoId})`,
        addedBy: sanitizeDeviceName(addedByName, 'Guest'),
      };
      // Allow longer song titles (up to 120 chars)
      if (typeof item.title === 'string' && item.title.trim()) {
        entry.title = item.title.trim().slice(0, 120);
      }
      room.queue.push(entry);
      added.push(entry);
    }
    return added;
  }

  removeQueueItem(room, queueId) {
    const idx = room.queue.findIndex((q) => q.queueId === queueId);
    if (idx < 0) return false;
    room.queue.splice(idx, 1);
    if (room.queueIndex === idx) {
      room.queueIndex = -1;
    } else if (room.queueIndex > idx) {
      room.queueIndex -= 1;
    }
    return true;
  }

  moveQueueItem(room, queueId, direction) {
    const idx = room.queue.findIndex((q) => q.queueId === queueId);
    if (idx < 0) return false;
    const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (swapIdx < 0 || swapIdx >= room.queue.length) return false;
    const tmp = room.queue[idx];
    room.queue[idx] = room.queue[swapIdx];
    room.queue[swapIdx] = tmp;
    if (room.queueIndex === idx) room.queueIndex = swapIdx;
    else if (room.queueIndex === swapIdx) room.queueIndex = idx;
    return true;
  }

  clearQueue(room) {
    room.queue = [];
    room.queueIndex = -1;
  }

  loadQueueItemAt(room, idx, { autoPlay = false, requestedBy = null } = {}) {
    if (idx < 0 || idx >= room.queue.length) return null;
    const item = room.queue[idx];
    room.queueIndex = idx;
    const source = {
      type: 'youtube',
      id: item.videoId,
      videoId: item.videoId,
      url: item.url,
      title: item.title,
      queueId: item.queueId,
      duration: 0,
      setAt: this.nowFn(),
      setBy: requestedBy,
    };
    this.setSource(room, source);
    if (autoPlay) {
      // Hold in waiting_for_ready so every device loads & starts the next song in sync!
      this.requestPlay(room, { position: 0, force: false, requestedBy });
    }
    return source;
  }

  _clearHopTimer(room) {
    if (room.hopTimer) {
      clearTimeout(room.hopTimer);
      room.hopTimer = null;
    }
  }

  _pickNextHopTarget(room, { fromClientId = room.hop.toClientId } = {}) {
    const ids = Array.from(room.clients.keys());
    if (ids.length === 0) {
      room.hop.fromClientId = null;
      room.hop.toClientId = null;
      room.hop.startedAt = this.nowFn();
      return null;
    }
    const candidates = ids.length > 1 && fromClientId
      ? ids.filter((id) => id !== fromClientId)
      : ids;
    const chosen = candidates[crypto.randomInt(0, candidates.length)];
    room.hop.fromClientId = fromClientId && room.clients.has(fromClientId) ? fromClientId : null;
    room.hop.toClientId = chosen;
    room.hop.startedAt = this.nowFn();
    return chosen;
  }

  startHop(room, { intervalMs, onHop } = {}) {
    const safeInterval = HOP_INTERVALS_MS.has(Number(intervalMs))
      ? Number(intervalMs)
      : room.hop.intervalMs || 7000;
    room.hop.active = true;
    room.hop.intervalMs = safeInterval;
    room.hop.crossfadeMs = HOP_CROSSFADE_MS;
    // Choose a fresh random starting device
    this._pickNextHopTarget(room, { fromClientId: null });
    this._scheduleNextHop(room, onHop);
    return room.hop;
  }

  _scheduleNextHop(room, onHop) {
    this._clearHopTimer(room);
    if (!room.hop.active || !this.rooms.has(room.code)) return;
    room.hopTimer = setTimeout(() => {
      if (!room.hop.active || !this.rooms.has(room.code)) return;
      if (room.clients.size >= 2) {
        this._pickNextHopTarget(room);
        onHop?.(room);
      } else if (room.clients.size === 1) {
        // Keep solo device active; will pick another as soon as 2nd joins
        const only = Array.from(room.clients.keys())[0];
        if (room.hop.toClientId !== only) {
          room.hop.fromClientId = null;
          room.hop.toClientId = only;
          room.hop.startedAt = this.nowFn();
          onHop?.(room);
        }
      }
      this._scheduleNextHop(room, onHop);
    }, room.hop.intervalMs);
    if (typeof room.hopTimer.unref === 'function') {
      room.hopTimer.unref();
    }
  }

  setHopInterval(room, intervalMs, onHop) {
    const safeInterval = HOP_INTERVALS_MS.has(Number(intervalMs)) ? Number(intervalMs) : 7000;
    room.hop.intervalMs = safeInterval;
    if (room.hop.active) {
      this._scheduleNextHop(room, onHop);
    }
    return room.hop;
  }

  stopHop(room) {
    this._clearHopTimer(room);
    room.hop.active = false;
    room.hop.fromClientId = null;
    room.hop.toClientId = null;
    room.hop.startedAt = this.nowFn();
    return room.hop;
  }

  serializeRoom(room) {
    const now = this.nowFn();
    const clients = Array.from(room.clients.values())
      .sort((a, b) => a.joinedAt - b.joinedAt)
      .map((c) => ({
        clientId: c.clientId,
        name: c.name,
        position: c.position,
        delayMs: c.delayMs,
        deviceType: c.deviceType,
        isHost: c.clientId === room.hostClientId,
        status: c.status,
        ready: Boolean(room.playback.source && c.readySourceRevision === room.playback.revision),
        offsetMs: c.offsetMs,
        rttMs: c.rttMs,
        driftMs: c.driftMs,
        errorMessage: c.errorMessage,
        soundEnabled: c.soundEnabled,
      }));

    return {
      code: room.code,
      serverTime: now,
      hostClientId: room.hostClientId,
      allowGuestControl: room.allowGuestControl,
      clients,
      readySummary: this.getReadySummary(room),
      playback: {
        ...room.playback,
        currentPosition: this.getCurrentPosition(room, now),
      },
      spatial: { ...room.spatial },
      hop: { ...room.hop },
      queue: room.queue.map((q) => ({ ...q })),
      queueIndex: room.queueIndex,
    };
  }

  getStats() {
    let totalClients = 0;
    for (const r of this.rooms.values()) {
      totalClients += r.clients.size;
    }
    return {
      activeRooms: this.rooms.size,
      totalClients,
      storedFiles: this.files.size,
    };
  }

  destroy() {
    for (const code of Array.from(this.rooms.keys())) {
      this.deleteRoom(code);
    }
  }
}
