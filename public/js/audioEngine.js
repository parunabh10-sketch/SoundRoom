import { computeDeviceSpatialGain, computeHopGain, computeOrbitOrb } from './utils.js?v=3';

/**
 * Web Audio API playback engine for uploaded audio files.
 *
 * Key design choices:
 * 1. Sample-accurate future scheduling via AudioBufferSourceNode.start(whenCtx, offset).
 * 2. Continuous drift correction via gentle playbackRate nudging (12–150 ms) and
 *    clean hard resync when drift exceeds 150 ms.
 * 3. EVERY speaker on the device stays active for every position mode:
 *      - full:        Stereo L→L, R→R
 *      - front-left:  L routed to BOTH L & R speakers of this device (dual-mono)
 *      - front-right: R routed to BOTH L & R speakers of this device (dual-mono)
 *      - rear:        Surround signal (L−R, HPF 180 Hz, LPF 7 kHz, 18 ms Haas delay;
 *                     blends filtered full mix when source is mono so rear is never silent)
 *                     routed to BOTH L & R speakers of this device
 *      - bass:        Mono sum (L+R)*0.5 → 24 dB/oct Linkwitz-Riley-style LPF @ 120 Hz
 *                     routed to BOTH L & R speakers of this device
 * 4. Smooth gain crossfading when switching speaker positions live (no pops/clicks).
 * 5. Spatial Audio (multi-device synced 8D orbit + air-absorption LPF + procedural
 *    stereo ConvolverNode room reverb: Dry / Living Room / Concert Hall / Arena).
 * 6. Scheduled calibration beep on the same server clock and speaker routing chain.
 */
export class FileAudioEngine {
  constructor({ onStateChange, onAutoplayBlocked, onEnded } = {}) {
    this.onStateChange = onStateChange || (() => {});
    this.onAutoplayBlocked = onAutoplayBlocked || (() => {});
    this.onEnded = onEnded || (() => {});

    this.ctx = null;
    this.unlocked = false;

    // Routing graph nodes
    this.inputBus = null;
    this.modeGains = {};
    this.spatialGain = null;
    this.airFilter = null;
    this.dryGain = null;
    this.wetGain = null;
    this.convolver = null;
    this.reverbBuffers = new Map();
    this.reverbMode = 'dry';
    this.hopGain = null;
    this.masterGain = null;
    this.limiter = null;
    this.rearStereoGain = null;
    this.rearMonoFallbackGain = null;
    this.isNearMono = false;

    // Current audio buffer & source
    this.loadedUrl = null;
    this.loadedRevision = null;
    this.buffer = null;
    this.sourceNode = null;

    // User settings
    this.position = 'full';
    this.manualDelayMs = 0; // -500 = earlier (compensate BT lag), +500 = later (delay output)
    this.volume = 1;

    // Playback tracking
    this.isPlaying = false;
    this.anchorCtxTime = 0;
    this.anchorTrackPos = 0;
    this.playbackRate = 1.0;
    this.lastDriftMs = null;
    this.scheduledTimer = null;
    this.abortController = null;
  }

  _ensureContext() {
    if (this.ctx) return this.ctx;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Web Audio API is not supported in this browser.');
    }
    this.ctx = new AudioCtx({ latencyHint: 'interactive' });
    this.ctx.addEventListener('statechange', () => {
      this.onStateChange(this.getAudioState());
      if (this.ctx.state !== 'running' && this.isPlaying) {
        this.onAutoplayBlocked();
      }
    });
    this._buildRoutingGraph();
    this.applyPosition(this.position, { immediate: true });
    this.setReverbMode(this.reverbMode);
    return this.ctx;
  }

  _buildRoutingGraph() {
    const ctx = this.ctx;

    // Input bus (stereo). Every BufferSource feeds into this.
    this.inputBus = ctx.createGain();
    this.inputBus.gain.value = 1;
    this.inputBus.channelCount = 2;
    this.inputBus.channelCountMode = 'explicit';
    this.inputBus.channelInterpretation = 'speakers';

    // Split input into virtual L (0) and R (1)
    const splitter = ctx.createChannelSplitter(2);
    this.inputBus.connect(splitter);

    // Spatial bus: mode buses → spatialGain → airFilter → (dry + ConvolverNode reverb) → masterGain → limiter → destination
    this.spatialGain = ctx.createGain();
    this.spatialGain.gain.value = 1.0;

    this.airFilter = ctx.createBiquadFilter();
    this.airFilter.type = 'lowpass';
    this.airFilter.frequency.value = 20000;
    this.airFilter.Q.value = 0.5;

    this.dryGain = ctx.createGain();
    this.dryGain.gain.value = 1.0;

    this.wetGain = ctx.createGain();
    this.wetGain.gain.value = 0.0;

    this.convolver = ctx.createConvolver();
    this.convolver.normalize = true;

    this.hopGain = ctx.createGain();
    this.hopGain.gain.value = 1.0;

    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = this.volume;

    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -1.5;
    this.limiter.knee.value = 8;
    this.limiter.ratio.value = 12;
    this.limiter.attack.value = 0.003;
    this.limiter.release.value = 0.08;

    this.spatialGain.connect(this.airFilter);
    this.airFilter.connect(this.dryGain);
    this.airFilter.connect(this.convolver);
    this.convolver.connect(this.wetGain);
    this.dryGain.connect(this.hopGain);
    this.wetGain.connect(this.hopGain);
    this.hopGain.connect(this.masterGain);
    this.masterGain.connect(this.limiter);
    this.limiter.connect(ctx.destination);

    // Helper: create a dual-mono output branch (sends monoNode to BOTH L & R speakers equally)
    const makeDualMonoBranch = (monoSourceNode, gainName, extraGain = 1.0) => {
      const branchGain = ctx.createGain();
      branchGain.gain.value = 0;

      const makeup = ctx.createGain();
      makeup.gain.value = extraGain;

      const merger = ctx.createChannelMerger(2);
      monoSourceNode.connect(makeup);
      makeup.connect(merger, 0, 0); // Left speaker
      makeup.connect(merger, 0, 1); // Right speaker
      merger.connect(branchGain);
      branchGain.connect(this.spatialGain);

      this.modeGains[gainName] = branchGain;
      return branchGain;
    };

    // 1. FULL MIX — Stereo L→L, R→R (all speakers active)
    const fullGain = ctx.createGain();
    fullGain.gain.value = 0;
    const fullMerger = ctx.createChannelMerger(2);
    splitter.connect(fullMerger, 0, 0);
    splitter.connect(fullMerger, 1, 1);
    fullMerger.connect(fullGain);
    fullGain.connect(this.spatialGain);
    this.modeGains.full = fullGain;

    // 2. FRONT LEFT — Left channel routed to ALL speakers of this device (dual-mono)
    const flTap = ctx.createGain();
    flTap.gain.value = 1;
    splitter.connect(flTap, 0);
    makeDualMonoBranch(flTap, 'front-left', 1.0);

    // 3. FRONT RIGHT — Right channel routed to ALL speakers of this device (dual-mono)
    const frTap = ctx.createGain();
    frTap.gain.value = 1;
    splitter.connect(frTap, 1);
    makeDualMonoBranch(frTap, 'front-right', 1.0);

    // 4. REAR — Real surround extraction: (L - R) band-limited + 18 ms Haas delay
    //    If track is mono (no L-R energy), automatically blends in filtered delayed mono mix
    //    so rear speakers are never silent. Routed to ALL speakers of this device.
    const invR = ctx.createGain();
    invR.gain.value = -1;
    splitter.connect(invR, 1);

    const diffSum = ctx.createGain();
    diffSum.gain.value = 0.85;
    splitter.connect(diffSum, 0);
    invR.connect(diffSum);

    const rearStereoGain = ctx.createGain();
    rearStereoGain.gain.value = 1;
    diffSum.connect(rearStereoGain);
    this.rearStereoGain = rearStereoGain;

    const monoSumForRear = ctx.createGain();
    monoSumForRear.gain.value = 0.5;
    splitter.connect(monoSumForRear, 0);
    splitter.connect(monoSumForRear, 1);

    const rearMonoFallbackGain = ctx.createGain();
    rearMonoFallbackGain.gain.value = 0;
    monoSumForRear.connect(rearMonoFallbackGain);
    this.rearMonoFallbackGain = rearMonoFallbackGain;

    const rearMix = ctx.createGain();
    rearMix.gain.value = 1;
    rearStereoGain.connect(rearMix);
    rearMonoFallbackGain.connect(rearMix);

    const rearHpf = ctx.createBiquadFilter();
    rearHpf.type = 'highpass';
    rearHpf.frequency.value = 180;
    rearHpf.Q.value = 0.707;

    const rearLpf = ctx.createBiquadFilter();
    rearLpf.type = 'lowpass';
    rearLpf.frequency.value = 7000;
    rearLpf.Q.value = 0.707;

    const rearDelay = ctx.createDelay(0.1);
    rearDelay.delayTime.value = 0.018; // 18 ms rear ambient depth

    rearMix.connect(rearHpf);
    rearHpf.connect(rearLpf);
    rearLpf.connect(rearDelay);
    makeDualMonoBranch(rearDelay, 'rear', 1.15);

    // 5. BASS — Mono sum (L+R)*0.5 → 24 dB/oct low-pass @ 120 Hz → ALL speakers (dual-mono)
    const bassSum = ctx.createGain();
    bassSum.gain.value = 0.5;
    splitter.connect(bassSum, 0);
    splitter.connect(bassSum, 1);

    const bassLpf1 = ctx.createBiquadFilter();
    bassLpf1.type = 'lowpass';
    bassLpf1.frequency.value = 120;
    bassLpf1.Q.value = 0.707;

    const bassLpf2 = ctx.createBiquadFilter();
    bassLpf2.type = 'lowpass';
    bassLpf2.frequency.value = 120;
    bassLpf2.Q.value = 0.707;

    bassSum.connect(bassLpf1);
    bassLpf1.connect(bassLpf2);
    makeDualMonoBranch(bassLpf2, 'bass', 1.25);
  }

  _analyzeStereoWidth(audioBuffer) {
    if (!audioBuffer || audioBuffer.numberOfChannels < 2) {
      return { isNearMono: true, sideRatio: 0 };
    }
    const left = audioBuffer.getChannelData(0);
    const right = audioBuffer.getChannelData(1);
    const step = Math.max(1, Math.floor(left.length / 24000));
    let midEnergy = 0;
    let sideEnergy = 0;
    for (let i = 0; i < left.length; i += step) {
      const m = (left[i] + right[i]) * 0.5;
      const s = (left[i] - right[i]) * 0.5;
      midEnergy += m * m;
      sideEnergy += s * s;
    }
    const ratio = midEnergy > 1e-8 ? Math.sqrt(sideEnergy / midEnergy) : 0;
    return { isNearMono: ratio < 0.14, sideRatio: ratio };
  }

  _updateRearFallback() {
    if (!this.rearStereoGain || !this.rearMonoFallbackGain || !this.ctx) return;
    const now = this.ctx.currentTime;
    if (this.isNearMono) {
      this.rearStereoGain.gain.setTargetAtTime(0.25, now, 0.03);
      this.rearMonoFallbackGain.gain.setTargetAtTime(0.75, now, 0.03);
    } else {
      this.rearStereoGain.gain.setTargetAtTime(1.0, now, 0.03);
      this.rearMonoFallbackGain.gain.setTargetAtTime(0.12, now, 0.03);
    }
  }

  getAudioState() {
    if (!this.ctx) return 'idle';
    return this.ctx.state; // 'suspended' | 'running' | 'closed' | 'interrupted'
  }

  isBlocked() {
    return Boolean(this.ctx && this.ctx.state !== 'running');
  }

  /**
   * Unlock AudioContext from a user gesture (handles iOS Safari silent buffer quirk).
   */
  async unlock() {
    const ctx = this._ensureContext();
    try {
      if (ctx.state !== 'running') {
        await ctx.resume();
      }
      // Play a 1-sample silent buffer to unlock hardware output on iOS Safari
      const silent = ctx.createBuffer(1, 1, ctx.sampleRate);
      const src = ctx.createBufferSource();
      src.buffer = silent;
      src.connect(ctx.destination);
      src.start(0);
      this.unlocked = ctx.state === 'running';
      this.onStateChange(ctx.state);
      return this.unlocked;
    } catch {
      this.onStateChange(this.getAudioState());
      return false;
    }
  }

  applyPosition(position, { immediate = false } = {}) {
    const valid = ['full', 'front-left', 'front-right', 'rear', 'bass'];
    const target = valid.includes(position) ? position : 'full';
    this.position = target;
    if (!this.ctx || !this.modeGains.full) return;

    const now = this.ctx.currentTime;
    for (const [mode, node] of Object.entries(this.modeGains)) {
      const value = mode === target ? 1 : 0;
      node.gain.cancelScheduledValues(now);
      if (immediate) {
        node.gain.setValueAtTime(value, now);
      } else {
        node.gain.setTargetAtTime(value, now, 0.025);
      }
    }
  }

  setManualDelayMs(ms) {
    this.manualDelayMs = Math.max(-500, Math.min(500, Math.round(Number(ms) || 0)));
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1.5, Number(vol)));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.02);
    }
  }

  /**
   * Procedurally synthesize a natural stereo room impulse response (no external files).
   */
  _getReverbImpulse(mode) {
    if (this.reverbBuffers.has(mode)) return this.reverbBuffers.get(mode);
    const ctx = this.ctx;
    const presets = {
      room:  { duration: 0.6, decay: 2.8, damp: 0.45, preDelay: 0.008 },
      hall:  { duration: 1.5, decay: 2.3, damp: 0.35, preDelay: 0.022 },
      arena: { duration: 2.6, decay: 1.9, damp: 0.25, preDelay: 0.038 },
    };
    const cfg = presets[mode];
    if (!cfg || !ctx) return null;

    const length = Math.floor(ctx.sampleRate * cfg.duration);
    const preSamples = Math.floor(ctx.sampleRate * cfg.preDelay);
    const buf = ctx.createBuffer(2, length, ctx.sampleRate);

    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      let lp = 0;
      for (let i = preSamples; i < length; i++) {
        const t = (i - preSamples) / Math.max(1, length - preSamples);
        const env = Math.pow(1 - t, cfg.decay);
        const white = Math.random() * 2 - 1;
        // Gentle one-pole high-frequency air damping
        lp = lp + (cfg.damp * (1 - t * 0.5) + 0.1) * (white - lp);
        data[i] = lp * env;
      }
      // Early reflection taps for room character
      const taps = [0.012, 0.021, 0.034, 0.049];
      taps.forEach((sec, idx) => {
        const idxSample = preSamples + Math.floor(sec * ctx.sampleRate * (ch === 0 ? 1 : 1.07));
        if (idxSample < length) {
          data[idxSample] += (0.45 - idx * 0.08) * (idx % 2 === 0 ? 1 : -1);
        }
      });
    }

    this.reverbBuffers.set(mode, buf);
    return buf;
  }

  /**
   * Apply acoustic room reverb preset: 'dry' | 'room' | 'hall' | 'arena'.
   */
  setReverbMode(mode) {
    const valid = ['dry', 'room', 'hall', 'arena'];
    const target = valid.includes(mode) ? mode : 'dry';
    this.reverbMode = target;
    if (!this.ctx || !this.dryGain || !this.wetGain || !this.convolver) return;

    const now = this.ctx.currentTime;
    const mixMap = {
      dry:   { dry: 1.0,  wet: 0.0 },
      room:  { dry: 0.88, wet: 0.24 },
      hall:  { dry: 0.78, wet: 0.42 },
      arena: { dry: 0.68, wet: 0.56 },
    };
    const mix = mixMap[target];

    if (target !== 'dry') {
      const ir = this._getReverbImpulse(target);
      if (ir && this.convolver.buffer !== ir) {
        this.convolver.buffer = ir;
      }
    }
    this.dryGain.gain.setTargetAtTime(mix.dry, now, 0.06);
    this.wetGain.gain.setTargetAtTime(mix.wet, now, 0.06);
  }

  /**
   * Smoothly update this device's spatial gain + air-absorption LPF from the
   * server-clock-synced virtual orbiting sound orb. Keeps ALL speakers active.
   */
  updateSpatialOrbit(spatial, serverNowMs) {
    if (!this.ctx || !this.spatialGain || !this.airFilter) return;
    const now = this.ctx.currentTime;
    const orb = computeOrbitOrb(spatial, serverNowMs);
    const { gain, lpfHz } = computeDeviceSpatialGain(this.position, orb);
    this.spatialGain.gain.setTargetAtTime(gain, now, 0.08);
    this.airFilter.frequency.setTargetAtTime(lpfHz, now, 0.08);
  }

  /**
   * Smoothly crossfade this device's output for Speaker Hop mode.
   * Uses equal-power cos/sin curves (default 900 ms) so room loudness stays even.
   */
  updateSpeakerHop(hop, myClientId, serverNowMs) {
    if (!this.ctx || !this.hopGain) return;
    const target = computeHopGain(hop, myClientId, serverNowMs);
    const tc = hop?.active ? 0.025 : 0.09; // Fast tracking during hop, silky release when turned off
    this.hopGain.gain.setTargetAtTime(target, this.ctx.currentTime, tc);
  }

  async load(url, revision) {
    if (this.loadedUrl === url && this.loadedRevision === revision && this.buffer) {
      return { duration: this.buffer.duration, isNearMono: this.isNearMono };
    }

    this.stop();
    if (this.abortController) {
      this.abortController.abort();
    }
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    const ctx = this._ensureContext();
    const res = await fetch(url, { signal, cache: 'no-cache' });
    if (!res.ok) {
      throw new Error(`Could not download audio file (${res.status}).`);
    }
    const arrayBuffer = await res.arrayBuffer();
    if (signal.aborted) {
      throw new DOMException('Load aborted', 'AbortError');
    }

    const decoded = await ctx.decodeAudioData(arrayBuffer);
    if (signal.aborted) {
      throw new DOMException('Load aborted', 'AbortError');
    }

    this.buffer = decoded;
    this.loadedUrl = url;
    this.loadedRevision = revision;

    const analysis = this._analyzeStereoWidth(decoded);
    this.isNearMono = analysis.isNearMono;
    this._updateRearFallback();

    return {
      duration: decoded.duration,
      channels: decoded.numberOfChannels,
      sampleRate: decoded.sampleRate,
      isNearMono: analysis.isNearMono,
      sideRatio: analysis.sideRatio,
    };
  }

  unload() {
    this.stop();
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.buffer = null;
    this.loadedUrl = null;
    this.loadedRevision = null;
    this.lastDriftMs = null;
    this.playbackRate = 1.0;
  }

  _getOutputLatencySec() {
    if (!this.ctx) return 0;
    const base = Number.isFinite(this.ctx.baseLatency) ? this.ctx.baseLatency : 0;
    const out = Number.isFinite(this.ctx.outputLatency) ? this.ctx.outputLatency : 0;
    return Math.min(0.25, Math.max(0, base + out));
  }

  _stopSourceNode() {
    clearTimeout(this.scheduledTimer);
    this.scheduledTimer = null;
    if (this.sourceNode) {
      try {
        this.sourceNode.onended = null;
        this.sourceNode.stop();
        this.sourceNode.disconnect();
      } catch {
        // Already stopped
      }
      this.sourceNode = null;
    }
  }

  stop() {
    this._stopSourceNode();
    this.isPlaying = false;
    this.playbackRate = 1.0;
    this.lastDriftMs = null;
  }

  getCurrentPosition() {
    if (!this.buffer) return 0;
    if (!this.isPlaying || !this.ctx) return this.anchorTrackPos;
    const elapsedCtx = this.ctx.currentTime - this.anchorCtxTime;
    if (elapsedCtx < 0) return this.anchorTrackPos;
    const pos = this.anchorTrackPos + elapsedCtx * this.playbackRate;
    return Math.min(this.buffer.duration, Math.max(0, pos));
  }

  /**
   * Synchronize playback precisely against the authoritative server playback state.
   */
  syncToPlayback(playback, serverNowMs) {
    if (!this.buffer || !this.ctx) return;

    if (!playback.isPlaying || playback.scheduledStartAt === null) {
      this.stop();
      this.anchorTrackPos = Math.max(0, Math.min(this.buffer.duration, playback.anchorPosition || 0));
      return;
    }

    // Attempt resume if suspended (will trigger autoplay banner if blocked)
    if (this.ctx.state !== 'running') {
      this.ctx.resume().catch(() => {});
      if (this.ctx.state !== 'running') {
        this.onAutoplayBlocked();
      }
    }

    // Desired position right now:
    // manualDelayMs < 0 => advance target (play earlier to compensate Bluetooth lag)
    // manualDelayMs > 0 => retard target (delay output)
    const manualDelaySec = this.manualDelayMs / 1000;
    const outputLatencySec = this._getOutputLatencySec();
    const delayToStartMs = playback.scheduledStartAt - serverNowMs;

    if (delayToStartMs > 25) {
      // Scheduled in the future — schedule sample-accurately on AudioContext clock!
      const waitSec = delayToStartMs / 1000 + manualDelaySec - outputLatencySec;
      const startCtxTime = this.ctx.currentTime + Math.max(0.02, waitSec);
      const offset = waitSec < 0
        ? Math.max(0, (playback.anchorPosition || 0) - waitSec)
        : Math.max(0, playback.anchorPosition || 0);
      this._startAt(startCtxTime, offset);
      return;
    }

    // Already playing — compute exact live position
    const elapsedSec = (serverNowMs - playback.scheduledStartAt) / 1000;
    const targetPos = (playback.anchorPosition || 0) + elapsedSec - manualDelaySec + outputLatencySec;

    if (targetPos >= this.buffer.duration - 0.02) {
      this.stop();
      this.anchorTrackPos = this.buffer.duration;
      return;
    }

    if (targetPos < 0) {
      const startCtxTime = this.ctx.currentTime + (-targetPos);
      this._startAt(startCtxTime, 0);
      return;
    }

    // Schedule tiny 40 ms lookahead for click-free start
    const lookahead = 0.04;
    this._startAt(this.ctx.currentTime + lookahead, targetPos + lookahead);
  }

  _startAt(whenCtxTime, offsetSec) {
    this._stopSourceNode();
    if (!this.buffer || !this.ctx) return;
    if (offsetSec >= this.buffer.duration) {
      this.isPlaying = false;
      this.anchorTrackPos = this.buffer.duration;
      return;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer;
    src.playbackRate.value = 1.0;
    src.connect(this.inputBus);
    src.onended = () => {
      if (this.sourceNode === src && this.isPlaying) {
        const pos = this.getCurrentPosition();
        if (pos >= this.buffer.duration - 0.15) {
          this.isPlaying = false;
          this.sourceNode = null;
          this.lastDriftMs = 0;
          this.onEnded();
        }
      }
    };

    const safeWhen = Math.max(this.ctx.currentTime + 0.005, whenCtxTime);
    const safeOffset = Math.max(0, Math.min(this.buffer.duration - 0.01, offsetSec));
    src.start(safeWhen, safeOffset);

    this.sourceNode = src;
    this.isPlaying = true;
    this.anchorCtxTime = safeWhen;
    this.anchorTrackPos = safeOffset;
    this.playbackRate = 1.0;
    this.lastDriftMs = 0;
  }

  /**
   * Measure drift continuously and correct with gentle playbackRate nudging
   * or a hard resync if drift exceeds 150 ms.
   */
  correctDrift(playback, serverNowMs) {
    if (!this.buffer || !this.ctx || !this.isPlaying || !playback.isPlaying || playback.scheduledStartAt === null) {
      this.lastDriftMs = null;
      return null;
    }
    if (this.ctx.state !== 'running') {
      this.onAutoplayBlocked();
      return null;
    }

    const manualDelaySec = this.manualDelayMs / 1000;
    const outputLatencySec = this._getOutputLatencySec();
    const elapsedSec = (serverNowMs - playback.scheduledStartAt) / 1000;
    if (elapsedSec < 0) {
      // Waiting for scheduled future start
      this.lastDriftMs = 0;
      return { driftMs: 0, rate: 1.0, action: 'scheduled' };
    }

    const expectedPos = (playback.anchorPosition || 0) + elapsedSec - manualDelaySec + outputLatencySec;
    if (expectedPos >= this.buffer.duration - 0.05) {
      return { driftMs: 0, rate: 1.0, action: 'ending' };
    }
    if (expectedPos < 0) {
      return { driftMs: 0, rate: 1.0, action: 'waiting' };
    }

    const actualPos = this.getCurrentPosition();
    const driftSec = actualPos - expectedPos; // positive = we are ahead of server
    const driftMs = driftSec * 1000;
    this.lastDriftMs = driftMs;

    // Hard resync if way off (> 150 ms)
    if (Math.abs(driftMs) > 150) {
      this.syncToPlayback(playback, serverNowMs);
      return { driftMs, rate: 1.0, action: 'resync' };
    }

    // Re-anchor tracking before updating rate so getCurrentPosition stays exact
    const nowCtx = this.ctx.currentTime;
    const newAnchorPos = this.getCurrentPosition();
    this.anchorCtxTime = nowCtx;
    this.anchorTrackPos = newAnchorPos;

    // Deadband (< 12 ms): keep exact 1.0x speed
    if (Math.abs(driftMs) < 12) {
      this.playbackRate = 1.0;
      if (this.sourceNode) {
        this.sourceNode.playbackRate.setTargetAtTime(1.0, nowCtx, 0.05);
      }
      return { driftMs, rate: 1.0, action: 'locked' };
    }

    // Proportional gentle pitch-preserving micro-nudge
    const targetRate = Math.max(0.96, Math.min(1.04, 1.0 - driftSec * 0.65));
    this.playbackRate = targetRate;
    if (this.sourceNode) {
      this.sourceNode.playbackRate.setTargetAtTime(targetRate, nowCtx, 0.04);
    }
    return { driftMs, rate: targetRate, action: 'nudge' };
  }

  /**
   * Play a crisp calibration beep immediately (local device test)
   * or at an exact server timestamp (room-wide sync beep test).
   */
  async playTestBeep({ atServerMs = null, serverNowMs = Date.now(), frequency = 980, accent = false } = {}) {
    await this.unlock();
    if (!this.ctx || this.ctx.state !== 'running') {
      this.onAutoplayBlocked();
      return false;
    }

    const manualDelaySec = this.manualDelayMs / 1000;
    const outputLatencySec = this._getOutputLatencySec();
    let whenCtx = this.ctx.currentTime + 0.015;
    if (atServerMs !== null) {
      const waitSec = (atServerMs - serverNowMs) / 1000 + manualDelaySec - outputLatencySec;
      if (waitSec < -0.1) return false;
      whenCtx = this.ctx.currentTime + Math.max(0.01, waitSec);
    }

    const osc = this.ctx.createOscillator();
    const env = this.ctx.createGain();
    osc.type = accent ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(frequency, whenCtx);

    const dur = accent ? 0.085 : 0.055;
    const peak = accent ? 0.42 : 0.32;
    env.gain.setValueAtTime(0.0001, whenCtx);
    env.gain.exponentialRampToValueAtTime(peak, whenCtx + 0.004);
    env.gain.exponentialRampToValueAtTime(0.0001, whenCtx + dur);

    osc.connect(env);
    // Feed straight into limiter so test beep respects master volume & hits ALL speakers
    env.connect(this.limiter || this.ctx.destination);
    osc.start(whenCtx);
    osc.stop(whenCtx + dur + 0.01);
    return true;
  }
}
