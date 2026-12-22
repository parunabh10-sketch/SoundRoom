export function formatCode(code) {
  const s = String(code || '').padStart(6, '0').slice(0, 6);
  return `${s.slice(0, 3)} ${s.slice(3, 6)}`;
}

export function formatTime(seconds) {
  const s = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(s / 60);
  const secs = Math.floor(s % 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatMs(val, { signed = false, digits = 0 } = {}) {
  if (!Number.isFinite(val)) return '—';
  const rounded = digits > 0 ? val.toFixed(digits) : Math.round(val).toString();
  if (signed && val > 0) return `+${rounded} ms`;
  return `${rounded} ms`;
}

export function detectDeviceType() {
  const ua = navigator.userAgent || '';
  const touch = navigator.maxTouchPoints > 1;
  if (/Mobi|Android|iPhone|iPad|iPod/i.test(ua) || (touch && window.innerWidth < 1024)) {
    return 'mobile';
  }
  return 'desktop';
}

export function defaultDeviceName() {
  const ua = navigator.userAgent || '';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android Phone';
  if (/Macintosh/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows Laptop';
  if (/Linux/i.test(ua)) return 'Linux Laptop';
  return detectDeviceType() === 'mobile' ? 'Phone' : 'Laptop';
}

export function getOrCreateClientId() {
  const key = 'soundroom.clientId';
  try {
    let id = sessionStorage.getItem(key);
    if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      sessionStorage.setItem(key, id);
    }
    return id;
  } catch {
    return `sr_${Math.random().toString(36).slice(2, 14)}`;
  }
}

export function getSavedPref(key, fallback) {
  try {
    const val = localStorage.getItem(`soundroom.${key}`);
    return val === null ? fallback : val;
  } catch {
    return fallback;
  }
}

export function savePref(key, value) {
  try {
    localStorage.setItem(`soundroom.${key}`, String(value));
  } catch {
    // Storage disabled or full
  }
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const SPEAKER_POSITION_META = {
  'front-left': {
    id: 'front-left',
    label: 'Front left',
    short: 'FL',
    desc: 'Left channel routed to all speakers on this device',
    detail: 'Dual-mono L → L & R',
  },
  'front-right': {
    id: 'front-right',
    label: 'Front right',
    short: 'FR',
    desc: 'Right channel routed to all speakers on this device',
    detail: 'Dual-mono R → L & R',
  },
  full: {
    id: 'full',
    label: 'Full mix',
    short: 'Full',
    desc: 'Full stereo mix across all speakers on this device',
    detail: 'Stereo L→L, R→R',
  },
  rear: {
    id: 'rear',
    label: 'Rear',
    short: 'Rear',
    desc: 'Surround ambient signal (L−R, filtered + 18 ms delay) on all speakers',
    detail: 'Surround → L & R',
  },
  bass: {
    id: 'bass',
    label: 'Bass',
    short: 'Bass',
    desc: 'Mono low-pass (<120 Hz, 24 dB/oct) routed to all speakers',
    detail: 'LPF 120 Hz → L & R',
  },
};

export const SPEAKER_POSITION_ORDER = [
  'front-left',
  'full',
  'front-right',
  'rear',
  'bass',
];

export function isValidYouTubeLink(input) {
  if (!input || typeof input !== 'string') return false;
  const trimmed = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return true;
  try {
    const u = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    const host = u.hostname.replace(/^www\./, '').replace(/^m\./, '').toLowerCase();
    return host === 'youtu.be' || host === 'youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com';
  } catch {
    return false;
  }
}

export function isValidSpotifyLink(input) {
  if (!input || typeof input !== 'string') return false;
  const trimmed = input.trim();
  if (/^spotify:track:[A-Za-z0-9]{15,30}$/.test(trimmed)) return true;
  try {
    const u = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    const host = u.hostname.toLowerCase();
    return (host === 'open.spotify.com' || host === 'play.spotify.com') && /\/track\/[A-Za-z0-9]{15,30}/.test(u.pathname);
  } catch {
    return false;
  }
}
