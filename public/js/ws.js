/**
 * WebSocket transport with auto-reconnect and NTP-style clock sync.
 * Keeps the lowest-latency samples from a rolling window to accurately
 * estimate serverTime - clientTime (clock offset).
 */
export class SoundroomSocket {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.ws = null;
    this.closedIntentionally = false;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;

    // Clock sync state
    this.pingSeq = 0;
    this.pendingPings = new Map();
    this.samples = []; // { rtt, offset, ts }
    this.maxSamples = 16;
    this.offsetMs = 0;
    this.rttMs = null;
    this.jitterMs = null;
    this.hasSync = false;
    this.syncInterval = null;
    this.burstTimers = [];

    this.connectionState = 'disconnected'; // disconnected | connecting | connected
  }

  connect() {
    this.closedIntentionally = false;
    clearTimeout(this.reconnectTimer);

    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws`;
    this._setConnectionState('connecting');

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this._setConnectionState('connected');
      this.startClockSync();
      this.handlers.onOpen?.();
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'pong') {
        this._handlePong(msg);
        return;
      }
      this.handlers.onMessage?.(msg);
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopClockSync();
      this._setConnectionState('disconnected');
      this.handlers.onClose?.();
      if (!this.closedIntentionally) {
        this._scheduleReconnect();
      }
    });

    ws.addEventListener('error', () => {
      // Close event handles reconnect
    });
  }

  _setConnectionState(state) {
    if (this.connectionState === state) return;
    this.connectionState = state;
    this.handlers.onStateChange?.(state);
  }

  _scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    const delay = Math.min(8000, 400 * Math.pow(1.6, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      if (!this.closedIntentionally) {
        this.connect();
      }
    }, delay);
  }

  ensureConnected() {
    if (this.closedIntentionally) return;
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      this.reconnectAttempt = 0;
      this.connect();
    } else if (this.ws.readyState === WebSocket.OPEN) {
      this.runSyncBurst(6);
    }
  }

  send(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  startClockSync() {
    this.stopClockSync();
    this.runSyncBurst(8);
    this.syncInterval = setInterval(() => {
      this._sendPing();
    }, 3000);
  }

  stopClockSync() {
    clearInterval(this.syncInterval);
    this.syncInterval = null;
    for (const t of this.burstTimers) clearTimeout(t);
    this.burstTimers = [];
    this.pendingPings.clear();
  }

  /**
   * Send a rapid burst of pings (e.g. on connect or after resuming from background).
   */
  runSyncBurst(count = 6) {
    for (const t of this.burstTimers) clearTimeout(t);
    this.burstTimers = [];
    for (let i = 0; i < count; i++) {
      const timer = setTimeout(() => this._sendPing(), i * 160);
      this.burstTimers.push(timer);
    }
  }

  _sendPing() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const id = ++this.pingSeq;
    const t0 = Date.now();
    this.pendingPings.set(id, t0);
    // Keep map bounded
    if (this.pendingPings.size > 32) {
      const firstKey = this.pendingPings.keys().next().value;
      this.pendingPings.delete(firstKey);
    }
    this.ws.send(JSON.stringify({ type: 'ping', id, t0 }));
  }

  _handlePong(msg) {
    const t3 = Date.now();
    const t0 = this.pendingPings.get(msg.id);
    if (t0 === undefined) return;
    this.pendingPings.delete(msg.id);

    const t1 = Number(msg.t1);
    const t2 = Number(msg.t2);
    if (!Number.isFinite(t1) || !Number.isFinite(t2)) return;

    const rtt = Math.max(0, (t3 - t0) - Math.max(0, t2 - t1));
    const offset = ((t1 - t0) + (t2 - t3)) / 2;

    this.samples.push({ rtt, offset, ts: t3 });
    if (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }

    // Keep the lowest-latency ~37.5% of samples (min 1, max 6)
    const sorted = [...this.samples].sort((a, b) => a.rtt - b.rtt);
    const keepCount = Math.max(1, Math.min(6, Math.ceil(sorted.length * 0.375)));
    const best = sorted.slice(0, keepCount);

    // Weighted average favoring lowest RTT samples
    let weightSum = 0;
    let offsetSum = 0;
    let rttSum = 0;
    for (const s of best) {
      const w = 1 / (s.rtt + 5);
      weightSum += w;
      offsetSum += s.offset * w;
      rttSum += s.rtt * w;
    }

    this.offsetMs = offsetSum / weightSum;
    this.rttMs = rttSum / weightSum;
    this.hasSync = true;

    // Jitter = mean absolute deviation of offsets among best samples
    if (best.length >= 2) {
      let dev = 0;
      for (const s of best) dev += Math.abs(s.offset - this.offsetMs);
      this.jitterMs = dev / best.length;
    } else {
      this.jitterMs = 0;
    }

    this.handlers.onClockSync?.(this.getClockStats());
  }

  getClockStats() {
    return {
      offsetMs: this.offsetMs,
      rttMs: this.rttMs,
      jitterMs: this.jitterMs,
      sampleCount: this.samples.length,
      bestSampleCount: Math.max(1, Math.min(6, Math.ceil(this.samples.length * 0.375))),
      hasSync: this.hasSync,
    };
  }

  getServerNow() {
    return Date.now() + this.offsetMs;
  }

  close() {
    this.closedIntentionally = true;
    clearTimeout(this.reconnectTimer);
    this.stopClockSync();
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client closed');
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    this._setConnectionState('disconnected');
  }
}
