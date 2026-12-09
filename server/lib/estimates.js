// Time estimates from past work. Each finished step records how long it took and what it
// scales with; an estimate is the median seconds-per-unit of recent runs × this job's size,
// falling back to a measured default until there is history.
import db from '../db.js';

// Defaults measured on a Raspberry Pi 5 with Gemini 4 Hydrogen (seconds per unit of scale).
const DEFAULT_RATE = {
  'cut:planning': 0.75,         // per episode minute (the whole transcript is read)
  'cut:downloading': 0.03,      // per episode minute
  'cut:transitions': 0.63,      // per episode minute
  'cut:voice:gemini': 9,        // per spoken line (design voice + TTS + listen-back)
  'cut:voice:local': 8,         // per spoken line on the GPU computer (synthesis + listen-back)
  'cut:voice:elevenlabs': 6,    // per spoken line
  'cut:rendering': 2.2,         // per minute of finished cut
  'cut:rendering:smooth': 3.5,  // loudness levelling costs more
  summary: 1.7,                 // per 10,000 transcript characters
};
const MIN_SECONDS = { 'cut:planning': 15, 'cut:transitions': 10, summary: 6, 'cut:downloading': 2 };

export function recordTiming(kind, seconds, scale = 1) {
  if (!(seconds > 0) || !(scale > 0)) return;
  try {
    db.prepare('INSERT INTO job_timings (kind, seconds, scale) VALUES (?, ?, ?)').run(kind, seconds, scale);
  } catch { /* estimates are best-effort */ }
}

/** Estimated seconds for `kind` of size `scale`. */
export function estimate(kind, scale = 1) {
  const rates = db.prepare('SELECT seconds / scale AS r FROM job_timings WHERE kind = ? ORDER BY id DESC LIMIT 15')
    .all(kind).map((x) => x.r).sort((a, b) => a - b);
  const rate = rates.length ? rates[Math.floor(rates.length / 2)] : (DEFAULT_RATE[kind] ?? 10);
  return Math.max(MIN_SECONDS[kind] ?? 1, rate * scale);
}

/** Shape the UI expects: elapsed, time left and a 0–1 fraction (never quite 1 while running). */
export function progressShape(elapsedSec, etaSec) {
  const eta = etaSec == null ? null : Math.max(0, etaSec);
  return {
    elapsedSec: Math.round(elapsedSec),
    etaSec: eta == null ? null : Math.round(eta),
    fraction: eta == null ? null : Math.min(0.99, elapsedSec / Math.max(1, elapsedSec + eta)),
  };
}
