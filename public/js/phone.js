/**
 * Mobile audio unlock, autoplay detection, Screen Wake Lock, and background recovery.
 */
export class PhoneGuard {
  constructor({ onWakeLockChange, onResumeFromBackground } = {}) {
    this.onWakeLockChange = onWakeLockChange || (() => {});
    this.onResumeFromBackground = onResumeFromBackground || (() => {});

    this.wakeLockSentinel = null;
    this.wakeLockWanted = false;
    this.wakeLockSupported = 'wakeLock' in navigator;
    this.wakeLockActive = false;
    this.lastHiddenAt = null;

    this._onVisibility = this._handleVisibilityChange.bind(this);
    this._onPageShow = this._handlePageShow.bind(this);
    this._onOnline = this._handleOnline.bind(this);

    document.addEventListener('visibilitychange', this._onVisibility);
    window.addEventListener('pageshow', this._onPageShow);
    window.addEventListener('online', this._onOnline);
  }

  getWakeLockStatus() {
    if (!this.wakeLockSupported) return 'unsupported';
    if (this.wakeLockActive) return 'active';
    if (this.wakeLockWanted) return 'blocked';
    return 'off';
  }

  async enableWakeLock() {
    this.wakeLockWanted = true;
    if (!this.wakeLockSupported) {
      this.wakeLockActive = false;
      this.onWakeLockChange(this.getWakeLockStatus());
      return false;
    }
    if (document.visibilityState !== 'visible') {
      this.onWakeLockChange(this.getWakeLockStatus());
      return false;
    }
    if (this.wakeLockSentinel && !this.wakeLockSentinel.released) {
      this.wakeLockActive = true;
      this.onWakeLockChange('active');
      return true;
    }
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      this.wakeLockSentinel = sentinel;
      this.wakeLockActive = true;
      sentinel.addEventListener('release', () => {
        if (this.wakeLockSentinel === sentinel) {
          this.wakeLockActive = false;
          this.onWakeLockChange(this.getWakeLockStatus());
        }
      });
      this.onWakeLockChange('active');
      return true;
    } catch {
      this.wakeLockActive = false;
      this.onWakeLockChange('blocked');
      return false;
    }
  }

  async disableWakeLock() {
    this.wakeLockWanted = false;
    const sentinel = this.wakeLockSentinel;
    this.wakeLockSentinel = null;
    this.wakeLockActive = false;
    if (sentinel) {
      try {
        await sentinel.release();
      } catch {
        // Ignore release errors
      }
    }
    this.onWakeLockChange('off');
  }

  async _handleVisibilityChange() {
    if (document.visibilityState === 'hidden') {
      this.lastHiddenAt = Date.now();
      return;
    }
    const awayMs = this.lastHiddenAt ? Date.now() - this.lastHiddenAt : 0;
    this.lastHiddenAt = null;
    if (this.wakeLockWanted) {
      await this.enableWakeLock();
    }
    this.onResumeFromBackground({ reason: 'visibility', awayMs });
  }

  async _handlePageShow(event) {
    if (event.persisted) {
      if (this.wakeLockWanted) {
        await this.enableWakeLock();
      }
      this.onResumeFromBackground({ reason: 'pageshow', awayMs: 0 });
    }
  }

  _handleOnline() {
    this.onResumeFromBackground({ reason: 'online', awayMs: 0 });
  }

  destroy() {
    document.removeEventListener('visibilitychange', this._onVisibility);
    window.removeEventListener('pageshow', this._onPageShow);
    window.removeEventListener('online', this._onOnline);
    this.disableWakeLock();
  }
}
