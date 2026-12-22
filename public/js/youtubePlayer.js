/**
 * Official YouTube IFrame Player API wrapper.
 * Loads https://www.youtube.com/iframe_api and never downloads or extracts audio.
 */

let ytApiPromise = null;

function loadYouTubeApi() {
  if (window.YT && typeof window.YT.Player === 'function') {
    return Promise.resolve(window.YT);
  }
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    const timeout = setTimeout(() => {
      reject(new Error('YouTube Player API timed out. Check your internet connection.'));
    }, 15_000);

    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timeout);
      if (typeof prev === 'function') {
        try {
          prev();
        } catch {
          // Ignore
        }
      }
      resolve(window.YT);
    };

    const existing = document.querySelector('script[src="https://www.youtube.com/iframe_api"]');
    if (!existing) {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.async = true;
      tag.onerror = () => {
        clearTimeout(timeout);
        ytApiPromise = null;
        reject(new Error('Could not load YouTube IFrame API script.'));
      };
      document.head.appendChild(tag);
    }
  });

  return ytApiPromise;
}

const YT_ERROR_MESSAGES = {
  2: 'Invalid YouTube video ID.',
  5: 'This video cannot be played in the HTML5 player.',
  100: 'YouTube video was not found or is private.',
  101: 'The video owner disabled playback in embedded players.',
  150: 'The video owner disabled playback in embedded players.',
};

export class YouTubeSyncPlayer {
  constructor(mountEl, { onReady, onError, onAutoplayBlocked, onMeta, onStateChange, onEnded } = {}) {
    this.mountEl = mountEl;
    this.onReady = onReady || (() => {});
    this.onError = onError || (() => {});
    this.onAutoplayBlocked = onAutoplayBlocked || (() => {});
    this.onMeta = onMeta || (() => {});
    this.onStateChange = onStateChange || (() => {});
    this.onEnded = onEnded || (() => {});

    this.player = null;
    this.playerReady = false;
    this.currentVideoId = null;
    this.currentRevision = null;
    this.manualDelayMs = 0;
    this.availableRates = [1];
    this.lastDriftMs = null;
    this.playbackRate = 1.0;

    this.scheduledTimer = null;
    this.autoplayCheckTimer = null;
    this.lastSeekAt = 0;
    this.desiredPlaying = false;
    this.readyEmittedForRevision = null;
  }

  setManualDelayMs(ms) {
    this.manualDelayMs = Math.max(-500, Math.min(500, Math.round(Number(ms) || 0)));
  }

  async load(videoId, revision) {
    this.currentVideoId = videoId;
    this.currentRevision = revision;
    this.readyEmittedForRevision = null;
    this.desiredPlaying = false;
    this._clearTimers();

    const YT = await loadYouTubeApi();

    if (!this.player) {
      this.mountEl.innerHTML = '<div id="yt-player-frame"></div>';
      this.playerReady = false;

      this.player = new YT.Player('yt-player-frame', {
        width: '100%',
        height: '100%',
        videoId,
        playerVars: {
          playsinline: 1,
          enablejsapi: 1,
          rel: 0,
          modestbranding: 1,
          controls: 1,
          origin: window.location.origin,
        },
        events: {
          onReady: () => {
            this.playerReady = true;
            try {
              const rates = this.player.getAvailablePlaybackRates?.();
              if (Array.isArray(rates) && rates.length > 0) {
                this.availableRates = rates;
              }
            } catch {
              this.availableRates = [1];
            }
            // Cue the current video so it is ready without starting unexpectedly
            if (this.currentVideoId) {
              this.player.cueVideoById(this.currentVideoId, 0);
            }
            this._emitReadyOnce();
          },
          onStateChange: (event) => this._handleStateChange(event.data),
          onError: (event) => {
            const msg = YT_ERROR_MESSAGES[event.data] || `YouTube player error (${event.data}).`;
            this.onError(msg);
          },
        },
      });
      return;
    }

    if (this.playerReady) {
      this.player.cueVideoById(videoId, 0);
      this._emitReadyOnce();
    }
  }

  _emitReadyOnce() {
    if (this.readyEmittedForRevision === this.currentRevision) return;
    this.readyEmittedForRevision = this.currentRevision;
    let duration = 0;
    let title = '';
    try {
      duration = Number(this.player?.getDuration?.()) || 0;
      const data = this.player?.getVideoData?.();
      if (data?.title) title = data.title;
    } catch {
      // Ignore
    }
    this.onReady({ duration, title });
  }

  _handleStateChange(state) {
    // -1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued
    this.onStateChange(state);

    if (state === 1) {
      clearTimeout(this.autoplayCheckTimer);
      try {
        const duration = Number(this.player?.getDuration?.()) || 0;
        const data = this.player?.getVideoData?.();
        if (duration > 0 || data?.title) {
          this.onMeta({ duration, title: data?.title || '' });
        }
      } catch {
        // Ignore
      }
      if (!this.desiredPlaying) {
        // Keep aligned with room state if user didn't initiate playback
        this.player.pauseVideo?.();
      }
    }

    if (state === 5) {
      this._emitReadyOnce();
    }

    if (state === 0 && this.desiredPlaying) {
      this.desiredPlaying = false;
      this.onEnded({ revision: this.currentRevision });
    }
  }

  _clearTimers() {
    clearTimeout(this.scheduledTimer);
    this.scheduledTimer = null;
    clearTimeout(this.autoplayCheckTimer);
    this.autoplayCheckTimer = null;
  }

  _resetRate() {
    if (this.playbackRate !== 1.0 && this.playerReady) {
      try {
        this.player.setPlaybackRate(1);
      } catch {
        // Ignore
      }
      this.playbackRate = 1.0;
    }
  }

  unlockAndPlay(targetPos) {
    if (!this.player || !this.playerReady) return;
    try {
      if (typeof targetPos === 'number' && Number.isFinite(targetPos)) {
        this.player.seekTo(Math.max(0, targetPos), true);
      }
      this.player.unMute?.();
      this.player.playVideo?.();
    } catch {
      // Ignore
    }
  }

  syncToPlayback(playback, serverNowMs) {
    this._clearTimers();
    if (!this.player || !this.playerReady) return;

    const manualDelaySec = this.manualDelayMs / 1000;

    if (!playback.isPlaying || playback.scheduledStartAt === null) {
      this.desiredPlaying = false;
      this._resetRate();
      this.lastDriftMs = null;
      const pos = Math.max(0, playback.anchorPosition || 0);
      try {
        this.player.pauseVideo();
        const cur = Number(this.player.getCurrentTime?.()) || 0;
        if (Math.abs(cur - pos) > 0.35) {
          this.player.seekTo(pos, true);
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
        this.player.seekTo(startPos, true);
        this.player.pauseVideo();
      } catch {
        // Ignore
      }
      this.scheduledTimer = setTimeout(() => {
        if (!this.desiredPlaying || !this.playerReady) return;
        this._triggerPlay();
      }, delayToStartMs);
      return;
    }

    const elapsedSec = (serverNowMs - playback.scheduledStartAt) / 1000;
    const targetPos = Math.max(0, (playback.anchorPosition || 0) + elapsedSec - manualDelaySec);
    try {
      this.player.seekTo(targetPos, true);
      this.lastSeekAt = Date.now();
    } catch {
      // Ignore
    }
    this._triggerPlay();
  }

  _triggerPlay() {
    try {
      this.player.playVideo();
    } catch {
      // Ignore
    }
    // Check if autoplay was blocked by the browser after a short grace period
    clearTimeout(this.autoplayCheckTimer);
    this.autoplayCheckTimer = setTimeout(() => {
      if (!this.desiredPlaying || !this.playerReady) return;
      try {
        const state = this.player.getPlayerState?.();
        if (state === -1 || state === 2 || state === 5) {
          this.onAutoplayBlocked();
        }
      } catch {
        // Ignore
      }
    }, 1500);
  }

  correctDrift(playback, serverNowMs) {
    if (!this.player || !this.playerReady || !playback.isPlaying || playback.scheduledStartAt === null) {
      this.lastDriftMs = null;
      return null;
    }

    const elapsedSec = (serverNowMs - playback.scheduledStartAt) / 1000;
    if (elapsedSec < 0.8) {
      return { driftMs: 0, rate: 1, action: 'scheduled' };
    }

    let state = -1;
    let current = 0;
    try {
      state = this.player.getPlayerState?.();
      current = Number(this.player.getCurrentTime?.()) || 0;
    } catch {
      return null;
    }

    if (state === 3 /* buffering */) {
      return { driftMs: this.lastDriftMs, rate: this.playbackRate, action: 'buffering' };
    }

    if (state !== 1 /* playing */) {
      if (this.desiredPlaying && state !== 0) {
        this._triggerPlay();
      }
      return null;
    }

    const manualDelaySec = this.manualDelayMs / 1000;
    const expected = Math.max(0, (playback.anchorPosition || 0) + elapsedSec - manualDelaySec);
    const driftSec = current - expected;
    const driftMs = driftSec * 1000;
    this.lastDriftMs = driftMs;

    // Cooldown between seeks so YouTube doesn't enter a buffering loop
    const now = Date.now();
    if (Math.abs(driftMs) > 650 && now - this.lastSeekAt > 2500) {
      this.lastSeekAt = now;
      this._resetRate();
      try {
        this.player.seekTo(expected, true);
      } catch {
        // Ignore
      }
      return { driftMs, rate: 1, action: 'resync' };
    }

    // Use smallest supported playbackRate step if available (> 180 ms drift)
    if (Math.abs(driftMs) > 180 && this.availableRates.length > 1) {
      const target = driftMs > 0
        ? this.availableRates.filter((r) => r < 1).sort((a, b) => b - a)[0] || 1
        : this.availableRates.filter((r) => r > 1).sort((a, b) => a - b)[0] || 1;
      // Only nudge gently if rate is within ±25% (avoid jarring 0.5x/2x audio)
      if (target >= 0.75 && target <= 1.25 && target !== this.playbackRate) {
        try {
          this.player.setPlaybackRate(target);
          this.playbackRate = target;
          return { driftMs, rate: target, action: 'nudge' };
        } catch {
          // Ignore
        }
      }
    }

    this._resetRate();
    return { driftMs, rate: 1, action: Math.abs(driftMs) < 120 ? 'locked' : 'tracking' };
  }

  getCurrentPosition() {
    if (!this.player || !this.playerReady) return 0;
    try {
      return Number(this.player.getCurrentTime?.()) || 0;
    } catch {
      return 0;
    }
  }

  destroy() {
    this._clearTimers();
    this.desiredPlaying = false;
    this.playerReady = false;
    this.currentVideoId = null;
    if (this.player) {
      try {
        this.player.destroy();
      } catch {
        // Ignore
      }
      this.player = null;
    }
    this.mountEl.innerHTML = '';
  }
}

/**
 * Use the official YouTube IFrame Player API to expand a public playlist URL/ID
 * into an ordered array of video IDs. Never scrapes HTML or downloads media.
 */
export async function fetchYouTubePlaylistIds(listId) {
  const YT = await loadYouTubeApi();
  return new Promise((resolve, reject) => {
    const hostDiv = document.createElement('div');
    hostDiv.style.position = 'fixed';
    hostDiv.style.width = '1px';
    hostDiv.style.height = '1px';
    hostDiv.style.opacity = '0';
    hostDiv.style.pointerEvents = 'none';
    hostDiv.style.left = '-9999px';
    const child = document.createElement('div');
    hostDiv.appendChild(child);
    document.body.appendChild(hostDiv);

    let settled = false;
    let tempPlayer = null;
    const cleanup = () => {
      clearTimeout(timer);
      if (tempPlayer) {
        try { tempPlayer.destroy(); } catch {}
        tempPlayer = null;
      }
      hostDiv.remove();
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Could not read playlist (it may be private, unavailable, or embed-blocked).'));
    }, 10_000);

    const tryRead = () => {
      if (settled || !tempPlayer) return;
      try {
        const list = tempPlayer.getPlaylist?.();
        if (Array.isArray(list) && list.length > 0) {
          settled = true;
          cleanup();
          resolve(list);
        }
      } catch {
        // Wait for cued state or timeout
      }
    };

    tempPlayer = new YT.Player(child, {
      width: '1',
      height: '1',
      playerVars: {
        listType: 'playlist',
        list: listId,
        enablejsapi: 1,
        origin: window.location.origin,
      },
      events: {
        onReady: () => {
          try {
            tempPlayer.cuePlaylist({ listType: 'playlist', list: listId, index: 0, startSeconds: 0 });
          } catch {}
          setTimeout(tryRead, 400);
        },
        onStateChange: (e) => {
          if (e.data === 5 || e.data === 1 || e.data === 2) {
            setTimeout(tryRead, 150);
          }
        },
        onError: (e) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Playlist cannot be loaded (YouTube error ${e.data}). Make sure it is public or unlisted.`));
        },
      },
    });
  });
}
