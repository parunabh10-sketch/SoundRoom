import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import multer from 'multer';

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB exact limit

export const UPLOAD_DIR = path.join(os.tmpdir(), 'soundroom-uploads');

const ALLOWED_EXTENSIONS = new Set([
  '.mp3', '.wav', '.wave', '.ogg', '.oga', '.opus',
  '.m4a', '.mp4', '.aac', '.flac', '.webm', '.caf', '.aif', '.aiff',
]);

const ALLOWED_MIME_PREFIXES = ['audio/'];
const ALLOWED_EXTRA_MIMES = new Set([
  'video/webm',
  'video/mp4',
  'application/ogg',
  'application/octet-stream', // Some mobile browsers send this for valid audio files
]);

export function ensureUploadDir() {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

export function cleanUploadDir() {
  ensureUploadDir();
  try {
    for (const entry of fs.readdirSync(UPLOAD_DIR)) {
      fs.rmSync(path.join(UPLOAD_DIR, entry), { force: true, recursive: true });
    }
  } catch {
    // Ignore cleanup errors on startup
  }
}

export function removeFileSafe(filePath) {
  if (!filePath) return;
  try {
    // Only ever remove files inside UPLOAD_DIR
    const resolved = path.resolve(filePath);
    const root = path.resolve(UPLOAD_DIR);
    if (resolved.startsWith(root + path.sep) && fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
  } catch {
    // Best-effort cleanup
  }
}

export function sanitizeTitle(raw, fallback = 'Uploaded audio') {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(/\.[^.]+$/, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

export function createUploadMiddleware() {
  ensureUploadDir();
  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
    filename: (_req, file, cb) => {
      const id = crypto.randomBytes(12).toString('hex');
      const ext = path.extname(file.originalname || '').toLowerCase();
      const safeExt = ALLOWED_EXTENSIONS.has(ext) ? ext : '.audio';
      cb(null, `${id}${safeExt}`);
    },
  });

  return multer({
    storage,
    limits: {
      fileSize: MAX_UPLOAD_BYTES,
      files: 1,
    },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase();
      const mime = (file.mimetype || '').toLowerCase();
      const okMime =
        ALLOWED_MIME_PREFIXES.some((p) => mime.startsWith(p)) ||
        ALLOWED_EXTRA_MIMES.has(mime);
      const okExt = ALLOWED_EXTENSIONS.has(ext);
      if (okMime && (okExt || mime.startsWith('audio/'))) {
        cb(null, true);
      } else {
        cb(new Error('Unsupported file type. Upload an audio file (MP3, WAV, M4A, OGG, FLAC, AAC, Opus, WebM).'));
      }
    },
  });
}

/**
 * Parse a YouTube video URL, playlist URL, or 11-character video ID.
 * Returns { videoId: string|null, listId: string|null, canonicalUrl: string } or null.
 * Strictly validates official formats — never fetches or downloads media.
 */
export function parseYouTubeInput(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Bare 11-character video ID
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) {
    return {
      videoId: trimmed,
      listId: null,
      canonicalUrl: `https://www.youtube.com/watch?v=${trimmed}`,
    };
  }

  let url;
  try {
    url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }

  const host = url.hostname.replace(/^www\./, '').replace(/^m\./, '').toLowerCase();
  let videoId = null;
  let listId = null;

  if (host === 'youtu.be') {
    videoId = url.pathname.split('/').filter(Boolean)[0] || null;
    listId = url.searchParams.get('list');
  } else if (
    host === 'youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtube-nocookie.com'
  ) {
    listId = url.searchParams.get('list');
    if (url.pathname === '/watch') {
      videoId = url.searchParams.get('v');
    } else if (url.pathname === '/playlist') {
      videoId = null;
    } else {
      const parts = url.pathname.split('/').filter(Boolean);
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

  return {
    videoId: validVideo,
    listId: validList,
    canonicalUrl: validVideo
      ? `https://www.youtube.com/watch?v=${validVideo}`
      : `https://www.youtube.com/playlist?list=${validList}`,
  };
}

/**
 * Parse a YouTube URL or 11-character video ID into { videoId, canonicalUrl }.
 * Strictly validates official formats — never fetches or downloads media.
 */
export function parseYouTubeUrl(input) {
  const parsed = parseYouTubeInput(input);
  if (!parsed || !parsed.videoId) return null;
  return {
    videoId: parsed.videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${parsed.videoId}`,
  };
}

/**
 * Best-effort official YouTube oEmbed metadata lookup for display titles only.
 * Never downloads audio/video and never fails queue insertion if unreachable.
 */
export async function fetchYouTubeOEmbedTitle(videoId) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const target = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
    const res = await fetch(target, { signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json();
    const title = typeof data?.title === 'string' ? data.title.trim().slice(0, 120) : '';
    return title || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function inferAudioMime(ext, fallbackMime) {
  const map = {
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.wave': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.m4a': 'audio/mp4',
    '.mp4': 'audio/mp4',
    '.aac': 'audio/aac',
    '.flac': 'audio/flac',
    '.webm': 'audio/webm',
    '.caf': 'audio/x-caf',
    '.aif': 'audio/aiff',
    '.aiff': 'audio/aiff',
  };
  const lower = (ext || '').toLowerCase();
  if (map[lower]) return map[lower];
  if (fallbackMime && fallbackMime.startsWith('audio/')) return fallbackMime;
  return 'audio/mpeg';
}
