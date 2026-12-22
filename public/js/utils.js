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

export function parseYouTubeLinkClient(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) {
    return { videoId: trimmed, listId: null };
  }
  try {
    const u = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    const host = u.hostname.replace(/^www\./, '').replace(/^m\./, '').toLowerCase();
    let videoId = null;
    let listId = null;
    if (host === 'youtu.be') {
      videoId = u.pathname.split('/').filter(Boolean)[0] || null;
      listId = u.searchParams.get('list');
    } else if (host === 'youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
      listId = u.searchParams.get('list');
      if (u.pathname === '/watch') {
        videoId = u.searchParams.get('v');
      } else if (u.pathname !== '/playlist') {
        const parts = u.pathname.split('/').filter(Boolean);
        if (parts.length >= 2 && ['embed', 'shorts', 'live', 'v'].includes(parts[0])) {
          videoId = parts[1];
        }
      }
    } else {
      return null;
    }
    const validVideo = videoId && /^[A-Za-z0-9_-]{11}$/.test(videoId) ? videoId : null;
    const validList = listId && /^[A-Za-z0-9_-]{10,64}$/.test(listId) ? listId : null;
    if (!validVideo && !validList) return null;
    return { videoId: validVideo, listId: validList };
  } catch {
    return null;
  }
}

export function isValidYouTubeLink(input) {
  return parseYouTubeLinkClient(input) !== null;
}

/**
 * Shared normalized 2D coordinates for each speaker zone inside the room (-1..1).
 * Listener sweet spot sits at (0, 0). Used by BOTH audio spatializer and room diagram.
 */
export const ZONE_NORM_COORDS = {
  'front-left':  { x: -0.78, y: -0.68 },
  full:          { x: 0.0,   y: -0.82 },
  'front-right': { x: 0.78,  y: -0.68 },
  rear:          { x: 0.0,   y: 0.84 },
  bass:          { x: -0.76, y: 0.62 },
};

/**
 * Compute the live position of the virtual orbiting sound orb from the authoritative
 * server clock so every device and diagram in the room stays locked in phase.
 * Returns null when orbit is off.
 */
export function computeOrbitOrb(spatial, serverNowMs) {
  const mode = spatial?.orbitMode || 'off';
  if (mode === 'off') return null;

  const startedAt = Number(spatial?.orbitStartedAt) || serverNowMs;
  const elapsedSec = Math.max(0, (serverNowMs - startedAt) / 1000);

  if (mode === 'slow') {
    const angle = (elapsedSec / 14) * Math.PI * 2 - Math.PI / 2;
    return { x: Math.cos(angle) * 0.82, y: Math.sin(angle) * 0.82, mode };
  }
  if (mode === 'fast') {
    const angle = (elapsedSec / 6.5) * Math.PI * 2 - Math.PI / 2;
    return { x: Math.cos(angle) * 0.85, y: Math.sin(angle) * 0.85, mode };
  }
  if (mode === 'pingpong') {
    const phase = (elapsedSec / 5.5) * Math.PI * 2;
    return { x: Math.sin(phase) * 0.86, y: -0.52 + Math.cos(phase * 2) * 0.14, mode };
  }
  return null;
}

/**
 * Compute per-device spatial presence (gain + air-absorption LPF cutoff) based on
 * the distance from the virtual orb to this device's zone.
 * Floor is kept comfortable (0.28) so no device or speaker ever goes silent.
 */
export function computeDeviceSpatialGain(position, orb) {
  if (!orb) return { gain: 1.0, lpfHz: 20000, proximity: 1.0 };
  const zone = ZONE_NORM_COORDS[position] || ZONE_NORM_COORDS.full;
  const dist = Math.hypot(orb.x - zone.x, orb.y - zone.y); // ~0..2.3
  const norm = Math.max(0, Math.min(1, 1 - dist / 1.9));
  const curved = norm * norm;
  // Bass stays steadier so low end stays solid across the whole room
  if (position === 'bass') {
    return {
      gain: 0.65 + 0.35 * norm,
      lpfHz: 20000,
      proximity: norm,
    };
  }
  return {
    gain: 0.28 + 0.72 * curved,
    lpfHz: 3400 + 16600 * norm, // Subtle real-room air absorption on farther devices
    proximity: norm,
  };
}

/**
 * Equal-power crossfade curve for Speaker Hop (constant acoustic energy across room).
 * Outgoing device fades cos(t * pi/2) from 1 -> 0; incoming fades sin(t * pi/2) from 0 -> 1.
 */
export function computeHopGain(hop, myClientId, serverNowMs) {
  if (!hop || !hop.active || !hop.toClientId) return 1.0;

  const crossfadeMs = Math.max(150, Number(hop.crossfadeMs) || 900);
  const startedAt = Number(hop.startedAt) || serverNowMs;
  const t = Math.max(0, Math.min(1, (serverNowMs - startedAt) / crossfadeMs));

  if (myClientId === hop.toClientId) {
    // Incoming device: smooth fast swell (if no outgoing, start immediately at 1.0)
    return hop.fromClientId ? Math.sin(t * Math.PI * 0.5) : 1.0;
  }
  if (hop.fromClientId && myClientId === hop.fromClientId) {
    // Outgoing device: smooth fast fade out
    return Math.cos(t * Math.PI * 0.5);
  }
  return 0.0;
}
