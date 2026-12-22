/**
 * In-memory per-IP rate limiter for room join attempts.
 * Prevents brute-forcing 6-digit numeric room codes.
 */
export class JoinRateLimiter {
  constructor(options = {}) {
    this.maxFailuresPerWindow = options.maxFailuresPerWindow ?? 8;
    this.failureWindowMs = options.failureWindowMs ?? 60_000;
    this.maxAttemptsPerWindow = options.maxAttemptsPerWindow ?? 25;
    this.attemptWindowMs = options.attemptWindowMs ?? 60_000;
    this.baseLockoutMs = options.baseLockoutMs ?? 30_000;
    this.maxLockoutMs = options.maxLockoutMs ?? 15 * 60_000;
    this.nowFn = options.nowFn ?? (() => Date.now());

    /** @type {Map<string, { attempts: number[], failures: number[], lockoutUntil: number, lockoutCount: number }>} */
    this.records = new Map();

    // Periodic cleanup of stale IP records
    this.cleanupTimer = setInterval(() => this.prune(), 5 * 60_000);
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }
  }

  _getRecord(ip) {
    let rec = this.records.get(ip);
    if (!rec) {
      rec = { attempts: [], failures: [], lockoutUntil: 0, lockoutCount: 0 };
      this.records.set(ip, rec);
    }
    return rec;
  }

  _trim(list, windowMs, now) {
    const cutoff = now - windowMs;
    while (list.length > 0 && list[0] <= cutoff) {
      list.shift();
    }
  }

  /**
   * Check whether an IP is allowed to attempt joining a room right now.
   * Returns { allowed: boolean, retryAfterMs: number, reason?: string }.
   */
  check(ip) {
    const now = this.nowFn();
    const key = ip || 'unknown';
    const rec = this._getRecord(key);

    if (rec.lockoutUntil > now) {
      return {
        allowed: false,
        retryAfterMs: rec.lockoutUntil - now,
        reason: 'Too many failed attempts. Please wait before trying again.',
      };
    }

    this._trim(rec.attempts, this.attemptWindowMs, now);
    this._trim(rec.failures, this.failureWindowMs, now);

    if (rec.attempts.length >= this.maxAttemptsPerWindow) {
      const retryAfterMs = Math.max(1000, this.attemptWindowMs - (now - rec.attempts[0]));
      return {
        allowed: false,
        retryAfterMs,
        reason: 'Too many join requests. Please slow down.',
      };
    }

    return { allowed: true, retryAfterMs: 0 };
  }

  recordAttempt(ip) {
    const now = this.nowFn();
    const rec = this._getRecord(ip || 'unknown');
    this._trim(rec.attempts, this.attemptWindowMs, now);
    rec.attempts.push(now);
  }

  recordFailure(ip) {
    const now = this.nowFn();
    const rec = this._getRecord(ip || 'unknown');
    this._trim(rec.failures, this.failureWindowMs, now);
    rec.failures.push(now);

    if (rec.failures.length >= this.maxFailuresPerWindow) {
      rec.lockoutCount += 1;
      const duration = Math.min(
        this.maxLockoutMs,
        this.baseLockoutMs * Math.pow(2, rec.lockoutCount - 1)
      );
      rec.lockoutUntil = now + duration;
      rec.failures = [];
      return { lockedOut: true, retryAfterMs: duration };
    }
    return {
      lockedOut: false,
      remaining: this.maxFailuresPerWindow - rec.failures.length,
    };
  }

  recordSuccess(ip) {
    const rec = this.records.get(ip || 'unknown');
    if (!rec) return;
    rec.failures = [];
    rec.lockoutCount = 0;
    rec.lockoutUntil = 0;
  }

  prune() {
    const now = this.nowFn();
    for (const [ip, rec] of this.records.entries()) {
      this._trim(rec.attempts, this.attemptWindowMs, now);
      this._trim(rec.failures, this.failureWindowMs, now);
      if (
        rec.lockoutUntil <= now &&
        rec.attempts.length === 0 &&
        rec.failures.length === 0
      ) {
        this.records.delete(ip);
      }
    }
  }

  destroy() {
    clearInterval(this.cleanupTimer);
  }
}
