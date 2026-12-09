// Keeps the exact audio file each transcript was made from.
//
// Podcast hosts insert ads dynamically at download time, so two downloads of the same episode
// can carry different ads of different lengths. The transcript's timestamps only line up with
// the copy that was transcribed, so cuts must be rendered from that copy, not a fresh download.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = path.join(__dirname, '..', 'data', 'audio');
fs.mkdirSync(CACHE_DIR, { recursive: true });

const MAX_BYTES = Math.max(0.5, Number(process.env.AUDIO_CACHE_GB) || 10) * 1024 ** 3;

const safe = (episodeId) => String(episodeId).replace(/[^\w.-]+/g, '_');

/** Path of the cached audio for an episode, or null. Marks it as recently used. */
export function cachedAudioPath(episodeId) {
  const prefix = `${safe(episodeId)}.`;
  const name = fs.readdirSync(CACHE_DIR).find((f) => f.startsWith(prefix));
  if (!name) return null;
  const file = path.join(CACHE_DIR, name);
  const now = new Date();
  try { fs.utimesSync(file, now, now); } catch { }
  return file;
}

/** Move a just-transcribed file into the cache (replacing any older copy) and prune. */
export function keepAudio(episodeId, file) {
  const ext = path.extname(file) || '.mp3';
  dropAudio(episodeId);
  const dest = path.join(CACHE_DIR, `${safe(episodeId)}${ext}`);
  try {
    fs.renameSync(file, dest);
  } catch {
    fs.copyFileSync(file, dest); // different filesystem
    fs.rmSync(file, { force: true });
  }
  prune(dest);
  return dest;
}

export function dropAudio(episodeId) {
  const prefix = `${safe(episodeId)}.`;
  for (const f of fs.readdirSync(CACHE_DIR)) {
    if (f.startsWith(prefix)) fs.rmSync(path.join(CACHE_DIR, f), { force: true });
  }
}

/** Delete least-recently-used files until the cache fits AUDIO_CACHE_GB (default 10). */
function prune(keep) {
  const files = fs.readdirSync(CACHE_DIR).map((f) => {
    const p = path.join(CACHE_DIR, f);
    const st = fs.statSync(p);
    return { p, size: st.size, used: st.mtimeMs };
  }).sort((a, b) => a.used - b.used);
  let total = files.reduce((s, f) => s + f.size, 0);
  for (const f of files) {
    if (total <= MAX_BYTES) break;
    if (f.p === keep) continue;
    fs.rmSync(f.p, { force: true });
    total -= f.size;
  }
}
