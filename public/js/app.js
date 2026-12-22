import {
  SPEAKER_POSITION_META,
  computeOrbitOrb,
  defaultDeviceName,
  detectDeviceType,
  escapeHtml,
  formatBytes,
  formatCode,
  formatMs,
  formatTime,
  getOrCreateClientId,
  getSavedPref,
  parseYouTubeLinkClient,
  savePref,
} from './utils.js?v=3';
import { PhoneGuard } from './phone.js?v=3';
import { SoundroomSocket } from './ws.js?v=3';
import { FileAudioEngine } from './audioEngine.js?v=3';
import { YouTubeSyncPlayer, fetchYouTubePlaylistIds } from './youtubePlayer.js?v=3';
import { RoomDiagram } from './roomDiagram.js?v=3';

// ---- Persistent Client Identity & Preferences ----
const clientId = getOrCreateClientId();
const deviceType = detectDeviceType();

const state = {
  view: 'home', // home | join | room
  roomCode: null,
  room: null,
  isCreator: false,
  joinedCodeInput: '',
  lockoutUntil: 0,
  lockoutTimer: null,

  myName: getSavedPref('deviceName', defaultDeviceName()),
  myPosition: getSavedPref('speakerPos', 'full'),
  myDelayMs: Number(getSavedPref('manualDelayMs', '0')) || 0,
  myVolume: Number(getSavedPref('volume', '100')) || 100,

  activeSourceKey: null, // `${type}:${id}:${revision}`
  activeSourceRev: null,
  audioBlocked: false,
  lastDriftAction: 'idle',
  isNearMonoFile: false,
  isSeeking: false,
  lastHostId: null,
  debugVisible: getSavedPref('debugVisible', 'true') !== 'false',
  theme: getSavedPref('theme', window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'),
  beepTimers: [],
};

// ---- DOM References ----
const $ = (id) => document.getElementById(id);

const els = {
  metaTheme: $('meta-theme-color'),
  btnTopbarBack: $('btn-topbar-back'),
  btnHomeLogo: $('btn-home-logo'),
  connPill: $('conn-pill'),
  connLabel: $('conn-label'),
  btnToggleDebug: $('btn-toggle-debug'),
  btnToggleTheme: $('btn-toggle-theme'),

  viewHome: $('view-home'),
  viewJoin: $('view-join'),
  viewRoom: $('view-room'),

  btnCreateRoom: $('btn-create-room'),
  btnOpenJoin: $('btn-open-join'),
  homeError: $('home-error'),

  btnJoinBack: $('btn-join-back'),
  digitSlots: Array.from(document.querySelectorAll('#digit-slots .digit-slot')),
  keypad: $('keypad'),
  joinError: $('join-error'),
  btnSubmitJoin: $('btn-submit-join'),

  soundBanner: $('sound-banner'),
  btnEnableSound: $('btn-enable-sound'),

  myRoleBadge: $('my-role-badge'),
  deviceCountBadge: $('device-count-badge'),
  btnWakeLock: $('btn-wake-lock'),
  roomCodeDisplay: $('room-code-display'),
  btnCopyCode: $('btn-copy-code'),
  btnShareRoom: $('btn-share-room'),
  btnLeaveRoom: $('btn-leave-room'),

  diagramSub: $('diagram-sub'),
  syncStatusPill: $('sync-status-pill'),
  roomDiagramMount: $('room-diagram'),

  sourceSubtitle: $('source-subtitle'),
  readyCountBadge: $('ready-count-badge'),
  sourceControls: $('source-controls'),
  segBtns: Array.from(document.querySelectorAll('[data-src-tab]')),
  panelFile: $('panel-file'),
  panelYoutube: $('panel-youtube'),
  uploadDrop: $('upload-drop'),
  audioFileInput: $('audio-file-input'),
  uploadLabel: $('upload-label'),
  uploadProgress: $('upload-progress'),
  uploadProgressFill: $('upload-progress-fill'),
  uploadProgressText: $('upload-progress-text'),

  formYoutube: $('form-youtube'),
  inputYoutubeUrl: $('input-youtube-url'),
  guestLockNote: $('guest-lock-note'),

  nowPlaying: $('now-playing'),
  nowTypeBadge: $('now-type-badge'),
  nowTitle: $('now-title'),
  nowDetail: $('now-detail'),

  ytWrap: $('yt-wrap'),
  ytMount: $('yt-mount'),

  transport: $('transport'),
  waitingBar: $('waiting-bar'),
  waitingText: $('waiting-text'),
  btnForcePlay: $('btn-force-play'),
  timeCurrent: $('time-current'),
  timeDuration: $('time-duration'),
  seekSlider: $('seek-slider'),
  btnPrevTrack: $('btn-prev-track'),
  btnRestart: $('btn-restart'),
  btnPlayPause: $('btn-play-pause'),
  btnNextTrack: $('btn-next-track'),
  btnRoomBeep: $('btn-room-beep'),

  queueCard: $('queue-card'),
  queueSub: $('queue-sub'),
  btnClearQueue: $('btn-clear-queue'),
  queueList: $('queue-list'),

  embedPosBanner: $('embed-position-banner'),
  positionGrid: $('position-grid'),
  posButtons: Array.from(document.querySelectorAll('#position-grid .pos-btn')),
  monoFallbackNote: $('mono-fallback-note'),

  spatialStatusBadge: $('spatial-status-badge'),
  btnToggleHop: $('btn-toggle-hop'),
  hopSub: $('hop-sub'),
  hopIntervalButtons: Array.from(document.querySelectorAll('#hop-intervals [data-hop-ms]')),
  orbitButtons: Array.from(document.querySelectorAll('#orbit-grid [data-orbit]')),
  reverbButtons: Array.from(document.querySelectorAll('#reverb-grid [data-reverb]')),

  inputDeviceName: $('input-device-name'),
  btnSaveName: $('btn-save-name'),
  delaySlider: $('delay-slider'),
  delayReadout: $('delay-readout'),
  delayPresets: Array.from(document.querySelectorAll('[data-delay]')),
  btnLocalBeep: $('btn-local-beep'),
  volumeRow: $('volume-row'),
  volumeSlider: $('volume-slider'),
  volumeReadout: $('volume-readout'),

  devicesSub: $('devices-sub'),
  guestControlRow: $('guest-control-row'),
  toggleGuestControl: $('toggle-guest-control'),
  deviceList: $('device-list'),

  debugHud: $('debug-hud'),
  dbgOffset: $('dbg-offset'),
  dbgRtt: $('dbg-rtt'),
  dbgJitter: $('dbg-jitter'),
  dbgDrift: $('dbg-drift'),
  dbgRate: $('dbg-rate'),
  dbgDelay: $('dbg-delay'),
  dbgSamples: $('dbg-samples'),
  dbgAudio: $('dbg-audio'),

  shareModal: $('share-modal'),
  btnCloseShare: $('btn-close-share'),
  modalRoomCode: $('modal-room-code'),
  qrImage: $('qr-image'),
  shareUrlText: $('share-url-text'),
  btnNativeShare: $('btn-native-share'),
  btnCopyLink: $('btn-copy-link'),
  btnCopyCodeModal: $('btn-copy-code-modal'),

  toastStack: $('toast-stack'),
};

// ---- Helpers ----
function toast(message, { error = false, duration = 2800 } = {}) {
  const el = document.createElement('div');
  el.className = `toast${error ? ' is-error' : ''}`;
  el.textContent = message;
  els.toastStack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s';
    setTimeout(() => el.remove(), 220);
  }, duration);
}

function showView(name) {
  state.view = name;
  els.viewHome.classList.toggle('active', name === 'home');
  els.viewJoin.classList.toggle('active', name === 'join');
  els.viewRoom.classList.toggle('active', name === 'room');
  els.btnTopbarBack.hidden = name === 'home';
  if (name === 'join') {
    updateKeypadDisplay();
  }
}

function applyTheme(theme) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', state.theme);
  els.metaTheme.setAttribute('content', state.theme === 'light' ? '#f4f1ea' : '#111315');
  savePref('theme', state.theme);
}

function applyDebugVisibility() {
  els.debugHud.hidden = !state.debugVisible;
  els.btnToggleDebug.setAttribute('aria-pressed', String(state.debugVisible));
  savePref('debugVisible', String(state.debugVisible));
}

function setAutoplayBlocked(blocked) {
  state.audioBlocked = Boolean(blocked);
  els.soundBanner.hidden = !state.audioBlocked;
  updateDebugHud();
  sendTelemetry();
}

function getInviteUrl(code) {
  return `${window.location.origin}/?room=${code}`;
}

function canIControl() {
  if (!state.room) return false;
  return state.room.hostClientId === clientId || state.room.allowGuestControl;
}

function amIHost() {
  return Boolean(state.room && state.room.hostClientId === clientId);
}

async function copyText(text, label) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast(`${label} copied`);
  } catch {
    toast(`Could not copy ${label.toLowerCase()}`, { error: true });
  }
}

// ---- Core Subsystems ----
const phoneGuard = new PhoneGuard({
  onWakeLockChange: (status) => updateWakeLockBadge(status),
  onResumeFromBackground: ({ reason, awayMs }) => {
    if (state.view !== 'room' || !state.roomCode) return;
    socket.ensureConnected();
    // Unlock audio context if interrupted during backgrounding
    const src = state.room?.playback?.source;
    if (src?.type === 'file' && audioEngine.ctx && audioEngine.ctx.state !== 'running') {
      audioEngine.ctx.resume().then(() => {
        if (audioEngine.ctx.state === 'running') {
          setAutoplayBlocked(false);
          audioEngine.syncToPlayback(state.room.playback, socket.getServerNow());
        } else {
          setAutoplayBlocked(true);
        }
      }).catch(() => setAutoplayBlocked(true));
    } else if (state.room?.playback) {
      // Re-sync live position immediately after waking up
      syncActivePlayer();
    }
    if (awayMs > 1500) {
      toast('Re-syncing after returning to tab…');
    } else if (reason === 'online') {
      toast('Back online — re-syncing…');
    }
  },
});

const audioEngine = new FileAudioEngine({
  onStateChange: (audioState) => {
    updateDebugHud();
    if (audioState === 'running' && state.audioBlocked) {
      setAutoplayBlocked(false);
    }
  },
  onAutoplayBlocked: () => {
    if (state.room?.playback?.source?.type === 'file' && state.room?.playback?.isPlaying) {
      setAutoplayBlocked(true);
    }
  },
  onEnded: () => {
    if (amIHost() && state.room?.playback?.isPlaying && state.room?.playback?.source?.type === 'file') {
      socket.send({
        type: 'pause',
        position: state.room.playback.duration || audioEngine.getCurrentPosition(),
      });
    }
  },
});

const ytPlayer = new YouTubeSyncPlayer(els.ytMount, {
  onReady: ({ duration, title }) => {
    if (!state.room || state.room.playback?.source?.type !== 'youtube') return;
    socket.send({
      type: 'client_ready',
      sourceRevision: state.room.playback.revision,
      duration,
    });
    if (title || duration > 0) {
      socket.send({
        type: 'update_source_meta',
        sourceRevision: state.room.playback.revision,
        title,
        duration,
      });
    }
    // Late joiner / reconnect: jump straight to current position if playing
    if (state.room.playback.isPlaying) {
      ytPlayer.syncToPlayback(state.room.playback, socket.getServerNow());
    }
  },
  onError: (message) => {
    toast(message, { error: true, duration: 4500 });
    socket.send({
      type: 'client_telemetry',
      status: 'error',
      errorMessage: message,
    });
  },
  onAutoplayBlocked: () => {
    setAutoplayBlocked(true);
  },
  onMeta: ({ duration, title }) => {
    if (!state.room || state.room.playback?.source?.type !== 'youtube') return;
    socket.send({
      type: 'update_source_meta',
      sourceRevision: state.room.playback.revision,
      title,
      duration,
    });
  },
  onStateChange: (ytState) => {
    if (ytState === 1 && state.audioBlocked) {
      setAutoplayBlocked(false);
    }
  },
  onEnded: ({ revision }) => {
    if (amIHost() && state.room?.playback?.source?.type === 'youtube') {
      socket.send({
        type: 'track_ended',
        sourceRevision: revision,
      });
    }
  },
});

const diagram = new RoomDiagram(els.roomDiagramMount, {
  onSelectPosition: (zone) => {
    if (state.room?.playback?.source && state.room.playback.source.type !== 'file') {
      toast('YouTube plays the full mix on every device.');
      return;
    }
    setMyPosition(zone);
  },
});

const socket = new SoundroomSocket({
  onStateChange: (connState) => {
    els.connPill.dataset.state = connState;
    els.connLabel.textContent =
      connState === 'connected' ? 'Live'
        : connState === 'connecting' ? 'Connecting…'
          : 'Offline';
  },
  onOpen: () => {
    if (state.roomCode) {
      socket.send({
        type: 'join_room',
        code: state.roomCode,
        clientId,
        name: state.myName,
        position: state.myPosition,
        delayMs: state.myDelayMs,
        deviceType,
        isCreator: state.isCreator,
      });
    }
  },
  onMessage: handleServerMessage,
  onClockSync: () => {
    updateDebugHud();
  },
});

// ---- Initial UI Values ----
applyTheme(state.theme);
applyDebugVisibility();
audioEngine.applyPosition(state.myPosition, { immediate: true });
audioEngine.setManualDelayMs(state.myDelayMs);
audioEngine.setVolume(state.myVolume / 100);
ytPlayer.setManualDelayMs(state.myDelayMs);

els.inputDeviceName.value = state.myName;
els.delaySlider.value = String(state.myDelayMs);
els.delayReadout.textContent = formatMs(state.myDelayMs, { signed: true });
els.volumeSlider.value = String(state.myVolume);
els.volumeReadout.textContent = `${state.myVolume}%`;
updatePositionButtonsUI();
updateWakeLockBadge(phoneGuard.getWakeLockStatus());

// ---- Wake Lock UI ----
function updateWakeLockBadge(status) {
  if (status === 'active') {
    els.btnWakeLock.textContent = 'Screen awake: On';
    els.btnWakeLock.classList.add('is-active');
  } else if (status === 'unsupported') {
    els.btnWakeLock.textContent = 'Wake lock N/A';
    els.btnWakeLock.classList.remove('is-active');
  } else {
    els.btnWakeLock.textContent = 'Screen awake: Off';
    els.btnWakeLock.classList.remove('is-active');
  }
}

// ---- WebSocket Message Handling ----
function handleServerMessage(msg) {
  switch (msg.type) {
    case 'joined': {
      state.roomCode = msg.room.code;
      state.room = msg.room;
      state.lastHostId = msg.room.hostClientId;
      state.isCreator = false;
      history.replaceState(null, '', `/?room=${msg.room.code}`);
      showView('room');
      clearJoinError();
      phoneGuard.enableWakeLock();
      socket.runSyncBurst(8);
      applyRoomState(msg.room, { event: 'joined' });
      break;
    }

    case 'join_error': {
      els.btnSubmitJoin.disabled = false;
      showJoinError(msg.message || 'Could not join room.', msg.retryAfterMs || 0);
      break;
    }

    case 'room_state': {
      if (!state.roomCode || msg.room.code !== state.roomCode) return;
      const prevHostId = state.lastHostId;
      state.room = msg.room;
      state.lastHostId = msg.room.hostClientId;

      if (msg.event === 'host_changed' && msg.newHostId === clientId && prevHostId !== clientId) {
        toast('Previous host left — you are now the host.');
      } else if (msg.event === 'device_joined' && msg.clientId !== clientId) {
        toast(`${msg.deviceName} joined the room.`);
      } else if (msg.event === 'permissions_changed') {
        toast(msg.room.allowGuestControl ? 'Everyone can now control playback.' : 'Playback is now host-only.');
      } else if (msg.importedCount > 0) {
        toast(`Imported ${msg.importedCount} song${msg.importedCount === 1 ? '' : 's'} into the queue.`);
      }
      applyRoomState(msg.room, { event: msg.event });
      break;
    }

    case 'sync_beep': {
      scheduleRoomBeep(msg);
      break;
    }

    case 'error': {
      if (msg.message) toast(msg.message, { error: true });
      break;
    }

    case 'left_room':
      break;

    default:
      break;
  }
}

function scheduleRoomBeep({ startAt, intervalMs = 750, count = 4, by }) {
  for (const t of state.beepTimers) clearTimeout(t);
  state.beepTimers = [];

  const serverNow = socket.getServerNow();
  diagram.pulseBeep(intervalMs * count + 400);
  toast(by ? `Sync beep test (${by})` : 'Sync beep test…');

  for (let i = 0; i < count; i++) {
    const targetMs = startAt + i * intervalMs;
    const accent = i === 0;
    audioEngine.playTestBeep({
      atServerMs: targetMs,
      serverNowMs: serverNow,
      frequency: accent ? 1175 : 880,
      accent,
    });
  }
}

// ---- Apply Room State & Source Loading ----
function applyRoomState(room, { event } = {}) {
  const playback = room.playback || {};
  const source = playback.source || null;

  renderRoomUI(room);

  const nextKey = source ? `${source.type}:${source.id}:${playback.revision}` : null;
  if (nextKey !== state.activeSourceKey) {
    state.activeSourceKey = nextKey;
    state.activeSourceRev = playback.revision;
    state.isNearMonoFile = false;
    setAutoplayBlocked(false);
    loadSource(source, playback.revision);
    return;
  }

  if (
    event === 'playback_scheduled' ||
    event === 'playback_paused' ||
    event === 'playback_seeked' ||
    event === 'joined'
  ) {
    syncActivePlayer();
  }
}

async function loadSource(source, revision) {
  // Teardown inactive engines
  if (!source) {
    audioEngine.unload();
    ytPlayer.destroy();
    renderEmbedVisibility(null);
    return;
  }

  renderEmbedVisibility(source.type);

  if (source.type === 'file') {
    ytPlayer.destroy();
    try {
      const info = await audioEngine.load(source.url, revision);
      if (state.activeSourceRev !== revision) return;
      state.isNearMonoFile = Boolean(info.isNearMono);
      els.monoFallbackNote.hidden = !(state.isNearMonoFile && state.myPosition === 'rear');
      if (state.room?.spatial?.reverbMode) {
        audioEngine.setReverbMode(state.room.spatial.reverbMode);
      }
      socket.send({
        type: 'client_ready',
        sourceRevision: revision,
        duration: info.duration,
      });
      // Late joiner / reconnect: jump straight to live position
      if (state.room?.playback?.isPlaying) {
        audioEngine.syncToPlayback(state.room.playback, socket.getServerNow());
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
      toast(err?.message || 'Failed to load audio file.', { error: true, duration: 4500 });
      socket.send({
        type: 'client_telemetry',
        status: 'error',
        errorMessage: err?.message || 'Decode error',
      });
    }
    return;
  }

  if (source.type === 'youtube') {
    audioEngine.unload();
    try {
      await ytPlayer.load(source.videoId, revision);
    } catch (err) {
      toast(err?.message || 'Failed to load YouTube player.', { error: true, duration: 4500 });
      socket.send({
        type: 'client_telemetry',
        status: 'error',
        errorMessage: err?.message || 'YouTube load failed',
      });
    }
  }
}

function renderEmbedVisibility(type) {
  els.ytWrap.hidden = type !== 'youtube';
  els.volumeRow.hidden = type !== 'file' && type !== null;
}

function syncActivePlayer() {
  const playback = state.room?.playback;
  if (!playback?.source) return;
  const now = socket.getServerNow();
  const type = playback.source.type;
  if (type === 'file') {
    audioEngine.syncToPlayback(playback, now);
  } else if (type === 'youtube') {
    ytPlayer.syncToPlayback(playback, now);
  }
}

// ---- Render Room UI ----
function renderRoomUI(room) {
  const isHost = amIHost();
  const allowCtrl = canIControl();
  const playback = room.playback || {};
  const source = playback.source || null;
  const sourceType = source?.type || null;
  const isFileSource = sourceType === 'file';
  const isEmbedSource = sourceType === 'youtube';
  const spatial = room.spatial || { orbitMode: 'off', reverbMode: 'dry' };
  const hop = room.hop || { active: false, fromClientId: null, toClientId: null, startedAt: null, crossfadeMs: 900, intervalMs: 7000 };

  // Sync local audio engine reverb preset
  audioEngine.setReverbMode(isEmbedSource ? 'dry' : spatial.reverbMode);

  // Header
  els.roomCodeDisplay.textContent = formatCode(room.code);
  els.myRoleBadge.textContent = isHost ? 'Host' : 'Guest';
  els.myRoleBadge.classList.toggle('is-guest', !isHost);
  const count = room.clients.length;
  els.deviceCountBadge.textContent = `${count} ${count === 1 ? 'device' : 'devices'}`;

  // Permissions
  els.sourceControls.hidden = !allowCtrl;
  els.guestLockNote.hidden = allowCtrl;
  els.guestControlRow.hidden = !isHost;
  els.toggleGuestControl.checked = Boolean(room.allowGuestControl);
  els.devicesSub.textContent = room.allowGuestControl
    ? 'Everyone in this room can control playback.'
    : 'Only the host can control playback.';

  // Room diagram
  els.diagramSub.textContent = isEmbedSource
    ? 'YouTube plays the full mix on all devices.'
    : spatial.orbitMode !== 'off'
      ? 'Spatial orb is sweeping sound across active speaker zones.'
      : 'Tap a speaker zone to place this device.';
  diagram.render({
    clients: room.clients,
    myClientId: clientId,
    myPosition: state.myPosition,
    isPlaying: Boolean(playback.isPlaying),
    sourceType,
    hop,
  });
  diagram.updateOrb(
    !isEmbedSource && spatial.orbitMode !== 'off'
      ? computeOrbitOrb(spatial, socket.getServerNow())
      : null
  );

  // Ready badge
  if (source && room.readySummary) {
    els.readyCountBadge.hidden = false;
    els.readyCountBadge.textContent = `${room.readySummary.ready}/${room.readySummary.total} ready`;
  } else {
    els.readyCountBadge.hidden = true;
  }

  // Now playing & Transport
  if (!source) {
    els.nowPlaying.hidden = true;
    els.transport.hidden = true;
    els.sourceSubtitle.textContent = 'Upload an audio file or paste a YouTube link.';
  } else {
    els.nowPlaying.hidden = false;
    els.transport.hidden = false;
    els.nowTypeBadge.textContent = sourceType === 'file' ? 'FILE' : 'YOUTUBE';
    els.nowTitle.textContent = source.title || 'Untitled';
    const parts = [];
    if (sourceType === 'file') {
      parts.push(formatBytes(source.size));
      parts.push('Web Audio · Surround & Spatial');
    } else {
      parts.push('Official IFrame API · Full mix');
    }
    els.nowDetail.textContent = parts.join(' · ');
    els.sourceSubtitle.textContent =
      sourceType === 'file'
        ? 'Synchronized with Web Audio API.'
        : 'Synchronized via YouTube IFrame Player API.';

    // Waiting for ready bar
    if (playback.waitingForReady && room.readySummary && !room.readySummary.allReady) {
      els.waitingBar.hidden = false;
      const missing = room.readySummary.notReady.slice(0, 3).join(', ');
      els.waitingText.textContent = `Waiting for ${missing || 'devices'} to finish loading…`;
      els.btnForcePlay.hidden = !allowCtrl;
    } else {
      els.waitingBar.hidden = true;
    }

    // Play/Pause button state
    els.btnPlayPause.textContent = playback.isPlaying ? 'Pause' : 'Play';
    els.btnPlayPause.disabled = !allowCtrl;
    els.btnRestart.disabled = !allowCtrl;
    els.seekSlider.disabled = !allowCtrl || !(playback.duration > 0);
    els.timeDuration.textContent = formatTime(playback.duration || 0);
    if (playback.duration > 0) {
      els.seekSlider.max = String(playback.duration);
    }
  }

  // Speaker positions (uploaded files only)
  els.embedPosBanner.hidden = !isEmbedSource;
  for (const btn of els.posButtons) {
    const pos = btn.dataset.pos;
    btn.disabled = isEmbedSource;
    const isChecked = isEmbedSource ? pos === 'full' : pos === state.myPosition;
    btn.classList.toggle('is-active', isChecked);
    btn.setAttribute('aria-checked', String(isChecked));
  }
  els.monoFallbackNote.hidden = !(isFileSource && state.isNearMonoFile && state.myPosition === 'rear');

  // Spatial audio & Speaker Hop controls (uploaded files only)
  const hopActive = !isEmbedSource && Boolean(hop.active);
  const orbitActive = !isEmbedSource && spatial.orbitMode !== 'off';
  const reverbActive = !isEmbedSource && spatial.reverbMode !== 'dry';
  els.spatialStatusBadge.textContent = hopActive
    ? 'SPEAKER HOP'
    : orbitActive
      ? `${spatial.orbitMode.toUpperCase()} ORBIT`
      : reverbActive
        ? spatial.reverbMode.toUpperCase()
        : 'Off';
  els.spatialStatusBadge.classList.toggle('badge-role', hopActive || orbitActive || reverbActive);

  els.btnToggleHop.disabled = isEmbedSource || !allowCtrl;
  els.btnToggleHop.setAttribute('aria-pressed', String(hopActive));
  els.btnToggleHop.textContent = hopActive ? 'On · Stop' : 'Off';
  const hopTarget = hopActive ? room.clients.find((c) => c.clientId === hop.toClientId) : null;
  if (isEmbedSource) {
    els.hopSub.textContent = 'Available for uploaded audio files only.';
  } else if (hopActive && room.clients.length < 2) {
    els.hopSub.textContent = 'Connect 2+ devices to bounce between speakers!';
  } else if (hopActive && hopTarget) {
    els.hopSub.textContent = `Playing on ${hopTarget.name} · jumps every ${Math.round((hop.intervalMs || 7000) / 1000)}s`;
  } else {
    els.hopSub.textContent = 'Smoothly bounces music from device to device.';
  }
  for (const btn of els.hopIntervalButtons) {
    const ms = Number(btn.dataset.hopMs);
    btn.disabled = isEmbedSource || !allowCtrl;
    const active = ms === (hop.intervalMs || 7000);
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', String(active));
  }
  for (const btn of els.orbitButtons) {
    const active = !isEmbedSource && btn.dataset.orbit === spatial.orbitMode;
    btn.disabled = isEmbedSource || !allowCtrl;
    btn.classList.toggle('is-active', active || (isEmbedSource && btn.dataset.orbit === 'off'));
    btn.setAttribute('aria-checked', String(active));
  }
  for (const btn of els.reverbButtons) {
    const active = !isEmbedSource && btn.dataset.reverb === spatial.reverbMode;
    btn.disabled = isEmbedSource || !allowCtrl;
    btn.classList.toggle('is-active', active || (isEmbedSource && btn.dataset.reverb === 'dry'));
    btn.setAttribute('aria-checked', String(active));
  }

  // Shared YouTube queue & Prev/Next controls
  const queue = Array.isArray(room.queue) ? room.queue : [];
  const qIdx = typeof room.queueIndex === 'number' ? room.queueIndex : -1;
  const hasQueue = queue.length > 0;
  els.btnPrevTrack.hidden = !hasQueue;
  els.btnNextTrack.hidden = !hasQueue;
  els.btnPrevTrack.disabled = !allowCtrl || qIdx <= 0;
  els.btnNextTrack.disabled = !allowCtrl || (qIdx >= 0 && qIdx >= queue.length - 1);

  els.queueCard.hidden = !hasQueue;
  els.btnClearQueue.hidden = !allowCtrl;
  els.queueSub.textContent = hasQueue
    ? `${queue.length} ${queue.length === 1 ? 'song' : 'songs'} · Auto-advances across all devices`
    : 'Auto-advances across all connected devices.';

  els.queueList.innerHTML = queue.map((item, idx) => {
    const isCurrent = idx === qIdx;
    return `
      <li class="queue-item ${isCurrent ? 'is-current' : ''}">
        <button type="button" class="queue-main" data-q-play="${escapeHtml(item.queueId)}" ${allowCtrl ? '' : 'disabled'}>
          <span class="queue-idx">${isCurrent ? '▶' : String(idx + 1).padStart(2, '0')}</span>
          <span class="queue-text">
            <span class="queue-title">${escapeHtml(item.title)}</span>
            <span class="queue-meta">Added by ${escapeHtml(item.addedBy || 'Guest')}</span>
          </span>
        </button>
        ${allowCtrl ? `
          <div class="queue-actions">
            <button type="button" class="q-btn" data-q-up="${escapeHtml(item.queueId)}" title="Move up" ${idx === 0 ? 'disabled' : ''}>↑</button>
            <button type="button" class="q-btn" data-q-down="${escapeHtml(item.queueId)}" title="Move down" ${idx === queue.length - 1 ? 'disabled' : ''}>↓</button>
            <button type="button" class="q-btn q-del" data-q-del="${escapeHtml(item.queueId)}" title="Remove">×</button>
          </div>
        ` : ''}
      </li>
    `;
  }).join('');

  // Connected device list
  els.deviceList.innerHTML = room.clients.map((c) => {
    const isMe = c.clientId === clientId;
    const dotClass = `is-${c.status || 'idle'}`;
    const posLabel = isEmbedSource
      ? 'Full mix'
      : SPEAKER_POSITION_META[c.position]?.label || 'Full mix';
    const metaBits = [];
    if (c.ready) metaBits.push('ready');
    else if (source) metaBits.push(c.status === 'error' ? 'error' : 'loading');
    if (Number.isFinite(c.rttMs)) metaBits.push(`${c.rttMs}ms rtt`);
    if (Number.isFinite(c.driftMs)) metaBits.push(`${c.driftMs > 0 ? '+' : ''}${Math.round(c.driftMs)}ms drift`);
    if (c.delayMs) metaBits.push(`${c.delayMs > 0 ? '+' : ''}${c.delayMs}ms delay`);
    const isHoppingHere = !isEmbedSource && hop.active && c.clientId === hop.toClientId;
    const tags = [
      c.isHost ? '<span class="dev-tag">HOST</span>' : '',
      isMe ? '<span class="dev-tag tag-you">YOU</span>' : '',
      isHoppingHere ? '<span class="dev-tag tag-hop">HOP</span>' : '',
    ].join('');
    return `
      <li class="device-item ${isMe ? 'is-me' : ''}">
        <div class="dev-left">
          <span class="dev-dot ${dotClass}"></span>
          <div class="dev-info">
            <div class="dev-name-row">
              <span class="dev-name">${escapeHtml(c.name)}</span>
              ${tags}
            </div>
            <div class="dev-sub">${escapeHtml(metaBits.join(' · ') || 'connected')}</div>
          </div>
        </div>
        <div class="dev-right">
          <span class="dev-pos-badge">${escapeHtml(posLabel)}</span>
          <div>${c.deviceType === 'mobile' ? 'Phone' : 'Laptop'}</div>
        </div>
      </li>
    `;
  }).join('');

  updateSyncPill();
}

function updatePositionButtonsUI() {
  for (const btn of els.posButtons) {
    const active = btn.dataset.pos === state.myPosition;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', String(active));
  }
}

function setMyPosition(pos) {
  if (!SPEAKER_POSITION_META[pos]) return;
  state.myPosition = pos;
  savePref('speakerPos', pos);
  audioEngine.applyPosition(pos);
  updatePositionButtonsUI();
  els.monoFallbackNote.hidden = !(
    state.room?.playback?.source?.type === 'file' &&
    state.isNearMonoFile &&
    pos === 'rear'
  );
  if (state.room) {
    socket.send({ type: 'update_device', position: pos });
    renderRoomUI(state.room);
  }
}

function setMyDelay(ms) {
  const clamped = Math.max(-500, Math.min(500, Math.round(Number(ms) || 0)));
  state.myDelayMs = clamped;
  savePref('manualDelayMs', String(clamped));
  els.delaySlider.value = String(clamped);
  els.delayReadout.textContent = formatMs(clamped, { signed: true });
  audioEngine.setManualDelayMs(clamped);
  ytPlayer.setManualDelayMs(clamped);
  updateDebugHud();
  if (state.room) {
    socket.send({ type: 'update_device', delayMs: clamped });
    if (state.room.playback?.isPlaying) {
      syncActivePlayer();
    }
  }
}

function getCurrentDriftMs() {
  const type = state.room?.playback?.source?.type;
  if (type === 'file') return audioEngine.lastDriftMs;
  if (type === 'youtube') return ytPlayer.lastDriftMs;
  return null;
}

function getCurrentRate() {
  const type = state.room?.playback?.source?.type;
  if (type === 'file') return audioEngine.playbackRate;
  if (type === 'youtube') return ytPlayer.playbackRate;
  return 1.0;
}

function updateSyncPill() {
  const playback = state.room?.playback;
  if (state.audioBlocked) {
    els.syncStatusPill.dataset.status = 'blocked';
    els.syncStatusPill.textContent = 'Tap to enable';
    return;
  }
  if (!playback?.source) {
    els.syncStatusPill.dataset.status = 'idle';
    els.syncStatusPill.textContent = 'Ready';
    return;
  }
  if (playback.waitingForReady) {
    els.syncStatusPill.dataset.status = 'waiting';
    els.syncStatusPill.textContent = 'Waiting';
    return;
  }
  if (!playback.isPlaying) {
    els.syncStatusPill.dataset.status = 'idle';
    els.syncStatusPill.textContent = 'Paused';
    return;
  }
  const drift = getCurrentDriftMs();
  if (drift === null) {
    els.syncStatusPill.dataset.status = 'waiting';
    els.syncStatusPill.textContent = 'Syncing…';
    return;
  }
  if (Math.abs(drift) < 30) {
    els.syncStatusPill.dataset.status = 'locked';
    els.syncStatusPill.textContent = `Locked (${formatMs(drift, { signed: true })})`;
  } else {
    els.syncStatusPill.dataset.status = 'nudging';
    els.syncStatusPill.textContent = `Adjusting (${formatMs(drift, { signed: true })})`;
  }
}

function updateDebugHud() {
  const clk = socket.getClockStats();
  els.dbgOffset.textContent = clk.hasSync ? formatMs(clk.offsetMs, { signed: true }) : '—';
  els.dbgRtt.textContent = Number.isFinite(clk.rttMs) ? formatMs(clk.rttMs) : '—';
  els.dbgJitter.textContent = Number.isFinite(clk.jitterMs) ? formatMs(clk.jitterMs, { digits: 1 }) : '—';
  const drift = getCurrentDriftMs();
  els.dbgDrift.textContent = Number.isFinite(drift) ? formatMs(drift, { signed: true, digits: 1 }) : '—';
  els.dbgRate.textContent = `${getCurrentRate().toFixed(3)}×`;
  els.dbgDelay.textContent = formatMs(state.myDelayMs, { signed: true });
  els.dbgSamples.textContent = `${clk.bestSampleCount}/${clk.sampleCount}`;
  els.dbgAudio.textContent = state.audioBlocked ? 'blocked' : audioEngine.getAudioState();
}

function sendTelemetry() {
  if (!state.roomCode || !state.room) return;
  const clk = socket.getClockStats();
  const source = state.room.playback?.source;
  let status = 'idle';
  if (state.audioBlocked) status = 'blocked';
  else if (source && state.room.playback.isPlaying) status = 'playing';
  else if (source) {
    const me = state.room.clients.find((c) => c.clientId === clientId);
    status = me?.ready ? 'ready' : 'loading';
  }
  socket.send({
    type: 'client_telemetry',
    offsetMs: clk.hasSync ? clk.offsetMs : undefined,
    rttMs: Number.isFinite(clk.rttMs) ? clk.rttMs : undefined,
    driftMs: getCurrentDriftMs(),
    soundEnabled: !state.audioBlocked,
    status,
  });
}

// ---- Continuous Drift Correction Loop & Playhead Timer ----
setInterval(() => {
  if (state.view !== 'room' || !state.room?.playback?.source) return;
  const playback = state.room.playback;
  const now = socket.getServerNow();
  const type = playback.source.type;

  let res = null;
  if (type === 'file') {
    res = audioEngine.correctDrift(playback, now);
  } else if (type === 'youtube') {
    res = ytPlayer.correctDrift(playback, now);
  }
  if (res) {
    state.lastDriftAction = res.action;
  }
  updateSyncPill();
  updateDebugHud();
}, 280);

// Smooth spatial orbit & Speaker Hop crossfade loop (~25 fps)
setInterval(() => {
  if (state.view !== 'room' || !state.room) return;
  const sourceType = state.room.playback?.source?.type;
  const spatial = state.room.spatial;
  const hop = state.room.hop;
  const now = socket.getServerNow();

  // Speaker Hop equal-power crossfade (active on uploaded files only)
  if (sourceType === 'file' && hop?.active) {
    audioEngine.updateSpeakerHop(hop, clientId, now);
  } else {
    audioEngine.updateSpeakerHop({ active: false }, clientId, now);
  }

  // Orbiting sound orb
  if (!spatial || sourceType === 'youtube' || spatial.orbitMode === 'off') {
    audioEngine.updateSpatialOrbit({ orbitMode: 'off' }, now);
    diagram.updateOrb(null);
    return;
  }
  const orb = computeOrbitOrb(spatial, now);
  diagram.updateOrb(orb);
  if (sourceType === 'file') {
    audioEngine.updateSpatialOrbit(spatial, now);
  }
}, 40);

// Smooth UI playhead updater
setInterval(() => {
  if (state.view !== 'room' || !state.room?.playback?.source || state.isSeeking) return;
  const playback = state.room.playback;
  let pos = playback.anchorPosition || 0;
  if (playback.isPlaying && playback.scheduledStartAt !== null) {
    const elapsed = (socket.getServerNow() - playback.scheduledStartAt) / 1000;
    pos = Math.max(0, (playback.anchorPosition || 0) + Math.max(0, elapsed));
    if (playback.duration > 0) pos = Math.min(playback.duration, pos);
  }
  els.timeCurrent.textContent = formatTime(pos);
  if (playback.duration > 0) {
    els.seekSlider.value = String(pos);
  }
}, 200);

// Periodic telemetry report so host & other devices see everyone's RTT & drift
setInterval(() => {
  if (state.view === 'room' && state.room) {
    sendTelemetry();
  }
}, 3000);

// ---- Numeric Keypad Logic ----
function updateKeypadDisplay() {
  const val = state.joinedCodeInput;
  els.digitSlots.forEach((slot, i) => {
    slot.textContent = val[i] ?? '';
    slot.classList.toggle('filled', i < val.length);
    slot.classList.toggle('active', i === val.length);
  });
  const locked = Date.now() < state.lockoutUntil;
  els.btnSubmitJoin.disabled = val.length !== 6 || locked;
}

function showJoinError(message, retryAfterMs = 0) {
  clearInterval(state.lockoutTimer);
  els.joinError.hidden = false;
  if (retryAfterMs > 0) {
    state.lockoutUntil = Date.now() + retryAfterMs;
    const render = () => {
      const rem = Math.max(0, Math.ceil((state.lockoutUntil - Date.now()) / 1000));
      if (rem <= 0) {
        clearInterval(state.lockoutTimer);
        state.lockoutUntil = 0;
        els.joinError.hidden = true;
        updateKeypadDisplay();
        return;
      }
      els.joinError.textContent = `${message} Try again in ${rem}s.`;
      updateKeypadDisplay();
    };
    render();
    state.lockoutTimer = setInterval(render, 1000);
  } else {
    els.joinError.textContent = message;
  }
}

function clearJoinError() {
  if (Date.now() < state.lockoutUntil) return;
  els.joinError.hidden = true;
  els.joinError.textContent = '';
}

function handleKeypadInput(key) {
  clearJoinError();
  if (key === 'clear') {
    state.joinedCodeInput = '';
  } else if (key === 'back') {
    state.joinedCodeInput = state.joinedCodeInput.slice(0, -1);
  } else if (/^\d$/.test(key) && state.joinedCodeInput.length < 6) {
    state.joinedCodeInput += key;
  }
  updateKeypadDisplay();
}

async function submitJoinCode() {
  const code = state.joinedCodeInput;
  if (!/^\d{6}$/.test(code)) {
    showJoinError('Enter all 6 digits of the room code.');
    return;
  }
  if (Date.now() < state.lockoutUntil) return;

  await audioEngine.unlock();
  els.btnSubmitJoin.disabled = true;

  try {
    const res = await fetch('/api/rooms/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showJoinError(data.error || 'Could not find that room.', data.retryAfterMs || 0);
      return;
    }

    state.roomCode = data.code;
    state.isCreator = false;
    socket.connect();
    if (socket.ws?.readyState === WebSocket.OPEN) {
      socket.send({
        type: 'join_room',
        code: data.code,
        clientId,
        name: state.myName,
        position: state.myPosition,
        delayMs: state.myDelayMs,
        deviceType,
        isCreator: false,
      });
    }
  } catch {
    showJoinError('Network error. Make sure the server is reachable.');
  } finally {
    updateKeypadDisplay();
  }
}

// ---- Create & Leave Room ----
async function createRoom() {
  els.homeError.hidden = true;
  els.btnCreateRoom.disabled = true;
  await audioEngine.unlock();

  try {
    const res = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.code) {
      throw new Error(data.error || 'Could not create room.');
    }
    state.roomCode = data.code;
    state.isCreator = true;
    socket.connect();
    if (socket.ws?.readyState === WebSocket.OPEN) {
      socket.send({
        type: 'join_room',
        code: data.code,
        clientId,
        name: state.myName,
        position: state.myPosition,
        delayMs: state.myDelayMs,
        deviceType,
        isCreator: true,
      });
    }
  } catch (err) {
    els.homeError.textContent = err?.message || 'Could not create room.';
    els.homeError.hidden = false;
  } finally {
    els.btnCreateRoom.disabled = false;
  }
}

function leaveRoom() {
  if (state.roomCode) {
    socket.send({ type: 'leave_room' });
  }
  audioEngine.unload();
  ytPlayer.destroy();
  phoneGuard.disableWakeLock();
  state.roomCode = null;
  state.room = null;
  state.activeSourceKey = null;
  state.activeSourceRev = null;
  state.isCreator = false;
  state.audioBlocked = false;
  els.soundBanner.hidden = true;
  history.replaceState(null, '', '/');
  showView('home');
}

// ---- File Upload (with progress bar & 50 MB client validation) ----
function uploadAudioFile(file) {
  if (!file || !state.roomCode) return;
  const maxBytes = 50 * 1024 * 1024;
  if (file.size > maxBytes) {
    toast('File exceeds the 50 MB maximum limit.', { error: true, duration: 4000 });
    return;
  }

  const formData = new FormData();
  formData.append('audio', file);
  formData.append('title', file.name);

  els.uploadProgress.hidden = false;
  els.uploadProgressFill.style.width = '0%';
  els.uploadProgressText.textContent = `Uploading ${file.name}…`;

  const xhr = new XMLHttpRequest();
  xhr.open('POST', `/api/rooms/${state.roomCode}/upload`);
  xhr.setRequestHeader('x-client-id', clientId);

  xhr.upload.addEventListener('progress', (e) => {
    if (e.lengthComputable) {
      const pct = Math.round((e.loaded / e.total) * 100);
      els.uploadProgressFill.style.width = `${pct}%`;
      els.uploadProgressText.textContent = pct < 100 ? `Uploading… ${pct}%` : 'Processing…';
    }
  });

  xhr.addEventListener('load', () => {
    els.uploadProgress.hidden = true;
    els.audioFileInput.value = '';
    if (xhr.status >= 200 && xhr.status < 300) {
      toast('Audio uploaded — waiting for devices to load.');
    } else {
      let msg = 'Upload failed.';
      try {
        msg = JSON.parse(xhr.responseText)?.error || msg;
      } catch {
        // Ignore
      }
      toast(msg, { error: true, duration: 4000 });
    }
  });

  xhr.addEventListener('error', () => {
    els.uploadProgress.hidden = true;
    els.audioFileInput.value = '';
    toast('Network error during upload.', { error: true });
  });

  xhr.send(formData);
}

// ---- Share / QR Modal ----
function openShareModal() {
  if (!state.roomCode) return;
  const inviteUrl = getInviteUrl(state.roomCode);
  els.modalRoomCode.textContent = formatCode(state.roomCode);
  els.shareUrlText.textContent = inviteUrl;
  els.qrImage.src = `/api/rooms/${state.roomCode}/qr?origin=${encodeURIComponent(window.location.origin)}&t=${Date.now()}`;
  els.btnNativeShare.hidden = !navigator.share;
  els.shareModal.hidden = false;
}

function closeShareModal() {
  els.shareModal.hidden = true;
}

// ---- Event Wiring ----
els.btnToggleTheme.addEventListener('click', () => {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
});

els.btnToggleDebug.addEventListener('click', () => {
  state.debugVisible = !state.debugVisible;
  applyDebugVisibility();
});

els.btnTopbarBack.addEventListener('click', () => {
  if (state.view === 'room') {
    leaveRoom();
  } else if (state.view === 'join') {
    showView('home');
  }
});

els.btnHomeLogo.addEventListener('click', () => {
  if (state.view === 'join') showView('home');
});

els.btnCreateRoom.addEventListener('click', createRoom);
els.btnOpenJoin.addEventListener('click', () => {
  clearJoinError();
  showView('join');
});
els.btnJoinBack.addEventListener('click', () => showView('home'));

els.keypad.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-key]');
  if (!btn) return;
  handleKeypadInput(btn.dataset.key);
});

els.btnSubmitJoin.addEventListener('click', submitJoinCode);

// Physical keyboard support on Join screen
window.addEventListener('keydown', (e) => {
  if (state.view !== 'join') return;
  if (e.key >= '0' && e.key <= '9') {
    handleKeypadInput(e.key);
  } else if (e.key === 'Backspace') {
    e.preventDefault();
    handleKeypadInput('back');
  } else if (e.key === 'Escape') {
    handleKeypadInput('clear');
  } else if (e.key === 'Enter' && state.joinedCodeInput.length === 6) {
    submitJoinCode();
  }
});

// Paste 6-digit code on Join screen
window.addEventListener('paste', (e) => {
  if (state.view !== 'join') return;
  const text = (e.clipboardData?.getData('text') || '').replace(/\D/g, '').slice(0, 6);
  if (text.length > 0) {
    state.joinedCodeInput = text;
    updateKeypadDisplay();
  }
});

// Room header actions
els.btnCopyCode.addEventListener('click', () => {
  if (state.roomCode) copyText(state.roomCode, 'Room code');
});
els.btnShareRoom.addEventListener('click', openShareModal);
els.btnCloseShare.addEventListener('click', closeShareModal);
els.shareModal.addEventListener('click', (e) => {
  if (e.target === els.shareModal) closeShareModal();
});
els.btnCopyCodeModal.addEventListener('click', () => {
  if (state.roomCode) copyText(state.roomCode, 'Room code');
});
els.btnCopyLink.addEventListener('click', () => {
  if (state.roomCode) copyText(getInviteUrl(state.roomCode), 'Invite link');
});
els.btnNativeShare.addEventListener('click', async () => {
  if (!state.roomCode || !navigator.share) return;
  try {
    await navigator.share({
      title: 'Join my Soundroom',
      text: `Join my Soundroom with code ${formatCode(state.roomCode)}`,
      url: getInviteUrl(state.roomCode),
    });
  } catch {
    // User dismissed share sheet
  }
});
els.btnLeaveRoom.addEventListener('click', leaveRoom);

// Wake lock toggle
els.btnWakeLock.addEventListener('click', async () => {
  if (phoneGuard.wakeLockWanted) {
    await phoneGuard.disableWakeLock();
  } else {
    const ok = await phoneGuard.enableWakeLock();
    if (!ok) {
      toast('Screen wake lock requires HTTPS or a supported browser.');
    }
  }
});

// Autoplay / sound unlock banner
els.btnEnableSound.addEventListener('click', async () => {
  await audioEngine.unlock();
  setAutoplayBlocked(false);
  const playback = state.room?.playback;
  if (!playback?.source) return;
  if (playback.source.type === 'file') {
    audioEngine.syncToPlayback(playback, socket.getServerNow());
  } else if (playback.source.type === 'youtube') {
    const elapsed = playback.isPlaying && playback.scheduledStartAt
      ? Math.max(0, (socket.getServerNow() - playback.scheduledStartAt) / 1000)
      : 0;
    ytPlayer.unlockAndPlay((playback.anchorPosition || 0) + elapsed);
  }
});

// Source tabs
for (const btn of els.segBtns) {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.srcTab;
    for (const b of els.segBtns) {
      const on = b === btn;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    }
    els.panelFile.classList.toggle('active', tab === 'file');
    els.panelYoutube.classList.toggle('active', tab === 'youtube');
  });
}

// File upload & drag/drop
els.audioFileInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) uploadAudioFile(file);
});

els.uploadDrop.addEventListener('dragover', (e) => {
  e.preventDefault();
  els.uploadDrop.classList.add('is-dragover');
});
els.uploadDrop.addEventListener('dragleave', () => {
  els.uploadDrop.classList.remove('is-dragover');
});
els.uploadDrop.addEventListener('drop', (e) => {
  e.preventDefault();
  els.uploadDrop.classList.remove('is-dragover');
  const file = e.dataTransfer?.files?.[0];
  if (file) uploadAudioFile(file);
});

// YouTube video & playlist form (Load now or + Queue)
els.formYoutube.addEventListener('submit', async (e) => {
  e.preventDefault();
  const action = e.submitter?.dataset?.ytAction === 'queue' ? 'queue' : 'play';
  const raw = els.inputYoutubeUrl.value.trim();
  const parsed = parseYouTubeLinkClient(raw);
  if (!parsed) {
    toast('Paste a valid YouTube video or playlist link.', { error: true });
    return;
  }

  await audioEngine.unlock();
  const submitButtons = Array.from(els.formYoutube.querySelectorAll('button[type="submit"]'));

  // Playlist URL: expand using official YouTube IFrame Player API
  if (parsed.listId && (action === 'queue' || !parsed.videoId || parsed.listId.length >= 12)) {
    for (const b of submitButtons) b.disabled = true;
    toast('Importing playlist via YouTube API…');
    try {
      let ids = await fetchYouTubePlaylistIds(parsed.listId);
      // If link had ?v=ID&list=PLAYLIST, put that video first
      if (parsed.videoId && action === 'play') {
        const at = ids.indexOf(parsed.videoId);
        if (at > 0) {
          ids = [...ids.slice(at), ...ids.slice(0, at)];
        }
      }
      socket.send({
        type: 'queue_add_batch',
        videoIds: ids,
        playNow: action === 'play',
      });
      els.inputYoutubeUrl.value = '';
    } catch (err) {
      // Fallback: if URL also had a single video ID, load/queue that video cleanly
      if (parsed.videoId) {
        toast(
          `${err?.message || 'Could not expand playlist.'} Added single video instead.`,
          { duration: 4000 }
        );
        socket.send({
          type: 'queue_add',
          url: raw,
          playNow: action === 'play',
        });
        els.inputYoutubeUrl.value = '';
      } else {
        toast(err?.message || 'Could not load playlist.', { error: true, duration: 4500 });
      }
    } finally {
      for (const b of submitButtons) b.disabled = false;
    }
    return;
  }

  if (action === 'queue') {
    socket.send({ type: 'queue_add', url: raw, playNow: false });
  } else {
    socket.send({ type: 'set_source', sourceType: 'youtube', url: raw });
  }
  els.inputYoutubeUrl.value = '';
});

// Transport controls
els.btnPrevTrack.addEventListener('click', async () => {
  await audioEngine.unlock();
  socket.send({ type: 'queue_prev' });
});
els.btnNextTrack.addEventListener('click', async () => {
  await audioEngine.unlock();
  socket.send({ type: 'queue_next' });
});

// Queue item actions
els.queueList.addEventListener('click', async (e) => {
  const playBtn = e.target.closest('[data-q-play]');
  if (playBtn && !playBtn.disabled) {
    await audioEngine.unlock();
    socket.send({ type: 'queue_play', queueId: playBtn.dataset.qPlay });
    return;
  }
  const upBtn = e.target.closest('[data-q-up]');
  if (upBtn && !upBtn.disabled) {
    socket.send({ type: 'queue_move', queueId: upBtn.dataset.qUp, direction: 'up' });
    return;
  }
  const downBtn = e.target.closest('[data-q-down]');
  if (downBtn && !downBtn.disabled) {
    socket.send({ type: 'queue_move', queueId: downBtn.dataset.qDown, direction: 'down' });
    return;
  }
  const delBtn = e.target.closest('[data-q-del]');
  if (delBtn && !delBtn.disabled) {
    socket.send({ type: 'queue_remove', queueId: delBtn.dataset.qDel });
  }
});
els.btnClearQueue.addEventListener('click', () => {
  socket.send({ type: 'queue_clear' });
});
els.btnPlayPause.addEventListener('click', async () => {
  if (!state.room?.playback?.source) return;
  await audioEngine.unlock();
  if (state.room.playback.isPlaying) {
    socket.send({ type: 'pause' });
  } else {
    socket.send({ type: 'play' });
  }
});

els.btnForcePlay.addEventListener('click', async () => {
  await audioEngine.unlock();
  socket.send({ type: 'play', force: true });
});

els.btnRestart.addEventListener('click', async () => {
  await audioEngine.unlock();
  socket.send({ type: 'seek', position: 0 });
});

els.btnRoomBeep.addEventListener('click', async () => {
  await audioEngine.unlock();
  socket.send({ type: 'sync_beep' });
});

els.seekSlider.addEventListener('pointerdown', () => { state.isSeeking = true; });
els.seekSlider.addEventListener('input', () => {
  state.isSeeking = true;
  els.timeCurrent.textContent = formatTime(Number(els.seekSlider.value));
});
els.seekSlider.addEventListener('change', () => {
  const pos = Number(els.seekSlider.value);
  state.isSeeking = false;
  if (canIControl()) {
    socket.send({ type: 'seek', position: pos });
  }
});

// Speaker positions
for (const btn of els.posButtons) {
  btn.addEventListener('click', () => {
    if (btn.disabled) return;
    setMyPosition(btn.dataset.pos);
  });
}

// Spatial audio controls (room-wide synced via WebSocket)
els.btnToggleHop.addEventListener('click', async () => {
  if (els.btnToggleHop.disabled) return;
  await audioEngine.unlock();
  const nextActive = !Boolean(state.room?.hop?.active);
  socket.send({
    type: 'set_hop',
    active: nextActive,
    intervalMs: state.room?.hop?.intervalMs || 7000,
  });
});
for (const btn of els.hopIntervalButtons) {
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    await audioEngine.unlock();
    socket.send({
      type: 'set_hop',
      intervalMs: Number(btn.dataset.hopMs),
    });
  });
}
for (const btn of els.orbitButtons) {
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    await audioEngine.unlock();
    socket.send({ type: 'set_spatial', orbitMode: btn.dataset.orbit });
  });
}
for (const btn of els.reverbButtons) {
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    await audioEngine.unlock();
    socket.send({ type: 'set_spatial', reverbMode: btn.dataset.reverb });
  });
}

// Device name save
function saveMyName() {
  const next = els.inputDeviceName.value.trim().slice(0, 32) || defaultDeviceName();
  state.myName = next;
  els.inputDeviceName.value = next;
  savePref('deviceName', next);
  if (state.room) {
    socket.send({ type: 'update_device', name: next });
  }
  toast('Device name updated');
}
els.btnSaveName.addEventListener('click', saveMyName);
els.inputDeviceName.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') saveMyName();
});

// Delay slider & calibration beep
els.delaySlider.addEventListener('input', () => {
  const val = Number(els.delaySlider.value);
  els.delayReadout.textContent = formatMs(val, { signed: true });
});
els.delaySlider.addEventListener('change', () => {
  setMyDelay(Number(els.delaySlider.value));
});
for (const chip of els.delayPresets) {
  chip.addEventListener('click', () => {
    setMyDelay(Number(chip.dataset.delay));
  });
}
els.btnLocalBeep.addEventListener('click', async () => {
  const ok = await audioEngine.playTestBeep({ frequency: 980, accent: true });
  diagram.pulseBeep(600);
  if (!ok) {
    toast('Tap "Enable sound" to hear the test beep.', { error: true });
  }
});

// Volume slider (uploaded files)
els.volumeSlider.addEventListener('input', () => {
  const pct = Number(els.volumeSlider.value);
  state.myVolume = pct;
  savePref('volume', String(pct));
  els.volumeReadout.textContent = `${pct}%`;
  audioEngine.setVolume(pct / 100);
});

// Guest control toggle
els.toggleGuestControl.addEventListener('change', () => {
  socket.send({
    type: 'set_guest_control',
    allow: els.toggleGuestControl.checked,
  });
});

// ---- Handle ?room=XXXXXX Invite Links ----
const params = new URLSearchParams(window.location.search);
const inviteRoom = params.get('room');
socket.connect();

if (inviteRoom && /^\d{6}$/.test(inviteRoom)) {
  state.joinedCodeInput = inviteRoom;
  showView('join');
  updateKeypadDisplay();
  toast(`Room code ${formatCode(inviteRoom)} pre-filled — tap Join room`);
} else {
  showView('home');
}
