/**
 * Official Spotify iFrame API wrapper.
 * Loads https://open.spotify.com/embed/iframe-api/v1 and never downloads or extracts audio.
 *
 * Per Spotify's official documentation:
 * - Listeners not signed into Spotify in this browser hear a 30-second preview clip.
 * - Programmatic seek() is primarily intended for episodes and may be constrained on music tracks.
 */

let spotifyApiPromise = null;

function loadSpotifyApi() {
  if (window._spotifyIFrameApi) {
    return Promise.resolve(window._spotifyIFrameApi);
  }
  if (spotifyApiPromise) return spotifyApiPromise;

  spotifyApiPromise = new Promise((resolve, reject) => {
    const prev = window.onSpotifyIframeApiReady;
    const timeout = setTimeout(() => {
      reject(new Error('Spotify iFrame API timed out. Check your internet connection.'));
    }, 15_000);

    window.onSpotifyIframeApiReady = (IFrameAPI) => {
      clearTimeout(timeout);
      window._spotifyIFrameApi = IFrameAPI;
      if (typeof prev === 'function') {
        try {
          prev(IFrameAPI);
        } catch {
          // Ignore
        }
      }
      resolve(IFrameAPI);
    };

    const existing = document.querySelector('script[src="https://open.spotify.com/embed/iframe-api/v1"]');
    if (!existing) {
      const tag = document.createElement('script');
      tag.src = 'https://open.spotify.com/embed/iframe-api/v1';
      tag.async = true;
      tag.onerror = () => {
        clearTimeout(timeout);
        spotifyApiPromise = null;
        reject(new Error('Could not load Spotify iFrame API script.'));
      };
      document.head.appendChild(tag);
    }
  });

  return spotifyApiPromise;
}

export class SpotifySyncPlayer {
  constructor(mountEl, { onReady, onError, onAutoplayBlocked, onMeta, onPlaybackUpdate } = {}) {
    this.mountEl = mountEl;
    this.onReady = onReady || (() => {});
    this.onError = onError || (() => {});
    this.onAutoplayBlocked = onAutoplayBlocked || (() => {});
    this.onMeta = onMeta || (() => {});
    this.onPlaybackUpdate = onPlaybackUpdate || (() => {});

    this.controller = null;
    this.ready = false;
    this.currentUri = null;
    this.currentRevision = null;
    this.manualDelayMs = 0;

    this.lastPositionSec = 0;
    this.lastDurationSec = 0;
    this.lastIsPaused = true;
    this.lastUpdateAt = 0;
    this.lastDriftMs = null;

    this.scheduledTimer = null;
    this.autoplayTimer = null;
    this.lastSeekAt = 0;
    this.desiredPlaying = false;
    this.readyEmittedForRevision = null;
  }

  setManualDelayMs(ms) {
    this.manualDelayMs = Math.max(-500, Math.min(500, Math.round(Number(ms) || 0)));
  }

  async load(uri, revision) {
    this.currentUri = uri;
    this.currentRevision = revision;
    this.readyEmittedForRevision = null;
    this.desiredPlaying = false;
    this.lastPositionSec = 0;
    this.lastDurationSec = 0;
    this.lastIsPaused = true;
    this.lastDriftMs = null;
    this._clearTimers();

    const IFrameAPI = await loadSpotifyApi();

    if (!this.controller) {
      this.mountEl.innerHTML = '<div id="spotify-player-frame"></div>';
      const el = document.getElementById('spotify-player-frame');
      this.ready = false;

      await new Promise((resolve) => {
        IFrameAPI.createController(
          el,
          {
            width: '100%',
            height: 152,
            uri,
          },
          (controller) => {
            this.controller = controller;
            controller.addListener('ready', () => {
              this.ready = true;
              this._emitReadyOnce();
              resolve();
            });
            controller.addListener('playback_started', () => {
              clearTimeout(this.autoplayTimer);
            });
            controller.addListener('playback_update', (event) => {
              this._handlePlaybackUpdate(event?.data || {});
            });
            // Safety resolve in case embed omits ready in some browsers
            setTimeout(() => {
              if (!this.ready) {
                this.ready = true;
                this._emitReadyOnce();
              }
              resolve();
            }, 3500);
          }
        );
      });
      return;
    }

    // Reuse existing controller via loadEntity (preferred) or loadUri fallback
    try {
      if (typeof this.controller.loadEntity === 'function') {
        this.controller.loadEntity(uri);
      } else if (typeof this.controller.loadUri === 'function') {
        this.controller.loadUri(uri);
      }
      this._emitReadyOnce();
    } catch (err) {
      this.onError(err?.message || 'Could not load Spotify track.');
    }
  }

  _emitReadyOnce() {
    if (this.readyEmittedForRevision === this.currentRevision) return;
    this.readyEmittedForRevision = this.currentRevision;
    this.onReady({ duration: this.lastDurationSec });
  }

  _handlePlaybackUpdate(data) {
    const posMs = Number(data.position);
    const durMs = Number(data.duration);
    if (Number.isFinite(posMs)) this.lastPositionSec = posMs / 1000;
    if (Number.isFinite(durMs) && durMs > 0) {
      const durSec = durMs / 1000;
      if (Math.abs(durSec - this.lastDurationSec) > 0.5) {
        this.lastDurationSec = durSec;
        this.onMeta({ duration: durSec });
      }
    }
    this.lastIsPaused = Boolean(data.isPaused);
    this.lastUpdateAt = Date.now();
    if (!this.lastIsPaused) {
      clearTimeout(this.autoplayTimer);
    }
    this.onPlaybackUpdate({
      position: this.lastPositionSec,
      duration: this.lastDurationSec,
      isPaused: this.lastIsPaused,
      isBuffering: Boolean(data.isBuffering),
    });
  }

  _clearTimers() {
    clearTimeout(this.scheduledTimer);
    this.scheduledTimer = null;
    clearTimeout(this.autoplayTimer);
    this.autoplayTimer = null;
  }

  unlockAndPlay() {
    if (!this.controller || !this.ready) return;
    try {
      this.controller.play?.();
    } catch {
      // Ignore
    }
  }

  syncToPlayback(playback, serverNowMs) {
    this._clearTimers();
    if (!this.controller || !this.ready) return;

    const manualDelaySec = this.manualDelayMs / 1000;

    if (!playback.isPlaying || playback.scheduledStartAt === null) {
      this.desiredPlaying = false;
      this.lastDriftMs = null;
      try {
        this.controller.pause?.();
        const pos = Math.max(0, playback.anchorPosition || 0);
        if (Math.abs(this.lastPositionSec - pos) > 1.2) {
          this.controller.seek?.(Math.floor(pos));
          this.lastSeekAt = Date.now();
        }
      } catch {
        // Ignore
      }
      return;
    }

    this.desiredPlaying = true;
    const delayToStartMs = playback.scheduledStartAt - serverNowMs + manualDelaySec * 1000;

    if (delayToStartMs > 60) {
      const startPos = Math.max(0, playback.anchorPosition || 0);
      try {
        if (startPos > 0.5) {
          this.controller.seek?.(Math.floor(startPos));
          this.lastSeekAt = Date.now();
        }
      } catch {
        // Ignore
      }
      this.scheduledTimer = setTimeout(() => {
        if (!this.desiredPlaying || !this.controller) return;
        this._triggerPlay();
      }, delayToStartMs);
      return;
    }

    const elapsedSec = (serverNowMs - playback.scheduledStartAt) / 1000;
    const targetPos = Math.max(0, (playback.anchorPosition || 0) + elapsedSec - manualDelaySec);
    try {
      if (Math.abs(this.lastPositionSec - targetPos) > 1.2 && Date.now() - this.lastSeekAt > 1800) {
        this.controller.seek?.(Math.floor(targetPos));
        this.lastSeekAt = Date.now();
      }
    } catch {
      // Ignore
    }
    this._triggerPlay();
  }

  _triggerPlay() {
    try {
      this.controller.play?.();
    } catch {
      // Ignore
    }
    clearTimeout(this.autoplayTimer);
    this.autoplayTimer = setTimeout(() => {
      if (this.desiredPlaying && this.lastIsPaused) {
        this.onAutoplayBlocked();
      }
    }, 1800);
  }

  correctDrift(playback, serverNowMs) {
    if (!this.controller || !this.ready || !playback.isPlaying || playback.scheduledStartAt === null) {
      this.lastDriftMs = null;
      return null;
    }
    if (this.lastIsPaused) return null;

    const elapsedSec = (serverNowMs - playback.scheduledStartAt) / 1000;
    if (elapsedSec < 1.2) return { driftMs: 0, rate: 1, action: 'scheduled' };

    const manualDelaySec = this.manualDelayMs / 1000;
    const expected = Math.max(0, (playback.anchorPosition || 0) + elapsedSec - manualDelaySec);
    // Estimate live position between playback_update events
    const sinceUpdateSec = this.lastUpdateAt ? Math.min(2, (Date.now() - this.lastUpdateAt) / 1000) : 0;
    const estCurrent = this.lastPositionSec + sinceUpdateSec;
    const driftMs = (estCurrent - expected) * 1000;
    this.lastDriftMs = driftMs;

    // Conservative seek threshold because Spotify embed seeks on tracks can be restricted/slow
    if (Math.abs(driftMs) > 1400 && Date.now() - this.lastSeekAt > 4000) {
      this.lastSeekAt = Date.now();
      try {
        this.controller.seek?.(Math.floor(expected));
      } catch {
        // Ignore
      }
      return { driftMs, rate: 1, action: 'resync' };
    }
    return { driftMs, rate: 1, action: Math.abs(driftMs) < 250 ? 'locked' : 'tracking' };
  }

  getCurrentPosition() {
    if (!this.lastIsPaused && this.lastUpdateAt) {
      const sinceSec = Math.min(2, (Date.now() - this.lastUpdateAt) / 1000);
      return this.lastPositionSec + sinceSec;
    }
    return this.lastPositionSec;
  }

  destroy() {
    this._clearTimers();
    this.desiredPlaying = false;
    this.ready = false;
    this.currentUri = null;
    if (this.controller) {
      try {
        this.controller.destroy?.();
      } catch {
        // Ignore
      }
      this.controller = null;
    }
    this.mountEl.innerHTML = '';
  }
}
