// Pure helpers for turning Gemini's picks into a clip list that fits the target length.
// Everything here works in segment indices so cuts always land on transcript boundaries.

export const CLIP_GAP_SEC = 0.35;      // silence inserted between clips
const MIN_PARTIAL_CLIP_SEC = 20;       // don't keep a trimmed tail shorter than this
const MERGE_GAP_SEC = 1.5;             // ranges closer than this become one clip

const fmt = (seconds) => {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = (s % 60).toString().padStart(2, '0');
  return h ? `${h}:${m.toString().padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};
export const formatTime = fmt;

/** Transcript lines Gemini sees: "[idx] [M:SS–M:SS] text". */
export function buildIndexedTranscript(segments, maxChars = 400000, { speakers = false } = {}) {
  const lines = segments.map((seg, i) => `[${i}] [${fmt(seg.start)}–${fmt(seg.end)}] ${speakers && seg.speaker ? `${seg.speaker}: ` : ''}${String(seg.text || '').trim()}`);
  let out = lines.join('\n');
  if (out.length > maxChars) out = out.slice(0, maxChars);
  return out;
}

// Phrases that only show up in ad reads and promos. Kept narrow on purpose: an episode *about*
// advertising should still be cuttable, so generic words like "sponsor" alone don't count.
const AD_PATTERNS = [
  /\b(promo|discount|coupon|offer) code\b/i,
  /\buse (the )?code\b/i,
  /\bbrought to you by\b/i,
  /\b(this|today's) (episode|show|podcast) is (sponsored|supported|brought to you) by\b/i,
  /\bsupport for (this|the) (show|podcast|episode) comes from\b/i,
  /\bsponsored by\b/i,
  /\b(thanks|thank you) to (our|today's) sponsors?\b/i,
  /\bfree trial\b/i,
  /\b\d+\s?(%|percent) off\b/i,
  /\b(dot ?com|\.com) ?(slash|\/) ?\w+/i,
  /\bterms (and conditions )?apply\b/i,
  /\bwe'?ll be right back\b|\bafter (this|the) (short )?break\b|\bstay with us\b/i,
];

/** True when a transcript line reads like an ad or promo. */
export const looksLikeAd = (text) => AD_PATTERNS.some((re) => re.test(String(text || '')));

/**
 * Segment indices that must never be in a cut: Gemini's ad breaks plus any line matching the
 * ad patterns. A keyword hit also takes its immediate neighbours, since ad reads run for a few lines.
 */
export function adSegments(segments, adBreaks = []) {
  const blocked = new Set();
  const last = segments.length - 1;
  for (const b of adBreaks || []) {
    let a = Number.parseInt(b.startSegment, 10);
    let z = Number.parseInt(b.endSegment, 10);
    if (!Number.isFinite(a) || !Number.isFinite(z)) continue;
    if (a > z) [a, z] = [z, a];
    for (let i = Math.max(0, a); i <= Math.min(last, z); i++) blocked.add(i);
  }
  segments.forEach((seg, i) => {
    if (!looksLikeAd(seg.text)) return;
    for (let j = Math.max(0, i - 1); j <= Math.min(last, i + 1); j++) blocked.add(j);
  });
  return blocked;
}

const rangeDuration = (segments, r) => segments[r.end].end - segments[r.start].start;

const MIN_PIECE_SEC = 8; // a range split around an ad keeps only pieces at least this long

/** Clamp, drop ad lines, de-duplicate and merge overlapping ranges. Keeps the best (lowest) priority. */
export function normalizeRanges(segments, picks, blocked = new Set()) {
  const last = segments.length - 1;
  const ranges = [];
  for (const p of picks || []) {
    let start = Number.parseInt(p.startSegment, 10);
    let end = Number.parseInt(p.endSegment, 10);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (start > end) [start, end] = [end, start];
    start = Math.max(0, Math.min(last, start));
    end = Math.max(0, Math.min(last, end));
    const meta = {
      priority: Number.isFinite(Number(p.priority)) ? Number(p.priority) : 99,
      title: String(p.title || '').trim(),
      reason: String(p.reason || '').trim(),
    };
    // Split around any ad lines inside the pick.
    let pieceStart = null;
    for (let i = start; i <= end + 1; i++) {
      const ok = i <= end && !blocked.has(i);
      if (ok && pieceStart === null) pieceStart = i;
      if (!ok && pieceStart !== null) {
        const piece = { start: pieceStart, end: i - 1, ...meta };
        if (rangeDuration(segments, piece) >= MIN_PIECE_SEC || (pieceStart === start && i - 1 === end)) ranges.push(piece);
        pieceStart = null;
      }
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const r of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, r.end);
      if (r.priority < prev.priority) {
        prev.priority = r.priority;
        prev.title = r.title || prev.title;
        prev.reason = r.reason || prev.reason;
      }
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

const totalOf = (segments, ranges) =>
  ranges.reduce((sum, r) => sum + rangeDuration(segments, r), 0) + Math.max(0, ranges.length - 1) * CLIP_GAP_SEC;

/**
 * Fit ranges to targetSec:
 *  1. add whole ranges in priority order; trim the one that overflows
 *  2. if still short, grow the chosen ranges outward, segment by segment
 *  3. merge ranges that ended up touching
 */
export function fitRanges(segments, picks, targetSec, { blocked = new Set() } = {}) {
  const ranges = normalizeRanges(segments, picks, blocked);
  if (!ranges.length) throw new Error('Gemini did not return any usable sections');

  // Priority 1 = each beat's essential passage, so all of those go in before any extras.
  // A range that doesn't fit is trimmed (essential) or skipped (extra) — never the end of the
  // selection — so beats later in the episode still make it in and the arc stays whole.
  // If the essentials alone overshoot, shorten each of them proportionally (from its end, on
  // segment boundaries) rather than letting the early beats crowd out the later ones.
  const essentials = ranges.filter((r) => r.priority <= 1);
  const essentialTotal = totalOf(segments, essentials);
  if (essentials.length > 1 && essentialTotal > targetSec) {
    const scale = (targetSec - (essentials.length - 1) * CLIP_GAP_SEC) / (essentialTotal - (essentials.length - 1) * CLIP_GAP_SEC);
    for (const r of essentials) {
      const want = Math.max(MIN_PARTIAL_CLIP_SEC, rangeDuration(segments, r) * scale);
      while (r.end > r.start && segments[r.end].end - segments[r.start].start > want) r.end--;
    }
  }

  const byPriority = [...ranges].sort((a, b) => a.priority - b.priority || a.start - b.start);
  const chosen = [];
  for (const r of byPriority) {
    const gap = chosen.length ? CLIP_GAP_SEC : 0;
    const remaining = targetSec - totalOf(segments, chosen) - gap;
    if (remaining < MIN_PARTIAL_CLIP_SEC) break;
    const dur = rangeDuration(segments, r);
    if (dur <= remaining) {
      chosen.push({ ...r });
      continue;
    }
    if (r.priority > 1) continue; // an optional extra that doesn't fit: try smaller ones
    // Trim an essential range from the end so it fits, keeping whole segments.
    let end = r.end;
    while (end > r.start && segments[end].end - segments[r.start].start > remaining) end--;
    const kept = segments[end].end - segments[r.start].start;
    if (kept >= Math.min(MIN_PARTIAL_CLIP_SEC, remaining) && kept <= remaining) chosen.push({ ...r, end });
  }
  if (!chosen.length) {
    // Even the top pick is too long: take as much of it as fits.
    const r = byPriority[0];
    let end = r.start;
    while (end + 1 <= r.end && segments[end + 1].end - segments[r.start].start <= targetSec) end++;
    chosen.push({ ...r, end });
  }

  // Grow outward if we're short of the target — never into an ad.
  const taken = (i) => blocked.has(i) || chosen.some((r) => i >= r.start && i <= r.end);
  let grew = true;
  while (totalOf(segments, chosen) < targetSec * 0.97 && grew) {
    grew = false;
    for (const r of [...chosen].sort((a, b) => a.priority - b.priority)) {
      const room = targetSec - totalOf(segments, chosen);
      const next = r.end + 1;
      if (next < segments.length && !taken(next) && segments[next].end - segments[r.end].end <= room) {
        r.end = next;
        grew = true;
      }
      const room2 = targetSec - totalOf(segments, chosen);
      const prev = r.start - 1;
      if (prev >= 0 && !taken(prev) && segments[r.start].start - segments[prev].start <= room2) {
        r.start = prev;
        grew = true;
      }
      if (totalOf(segments, chosen) >= targetSec * 0.97) break;
    }
  }

  // Chronological order; merge ranges that now touch.
  chosen.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const r of chosen) {
    const prev = merged[merged.length - 1];
    const between = prev ? [...Array(Math.max(0, r.start - prev.end - 1)).keys()].map((k) => prev.end + 1 + k) : [];
    if (prev && !between.some((i) => blocked.has(i)) &&
        (r.start <= prev.end + 1 || segments[r.start].start - segments[prev.end].end < MERGE_GAP_SEC)) {
      prev.end = Math.max(prev.end, r.end);
      if (r.priority < prev.priority) { prev.title = r.title || prev.title; prev.reason = r.reason || prev.reason; prev.priority = r.priority; }
    } else {
      merged.push(r);
    }
  }

  let outStart = 0;
  return merged.map((r, i) => {
    const clip = {
      start: segments[r.start].start,
      end: segments[r.end].end,
      startSegment: r.start,
      endSegment: r.end,
      title: r.title,
      reason: r.reason,
      outStart: Number(outStart.toFixed(2)),
    };
    outStart += clip.end - clip.start + (i < merged.length - 1 ? CLIP_GAP_SEC : 0);
    return clip;
  });
}

export function clipsDuration(clips) {
  return clips.reduce((sum, c) => sum + (c.end - c.start), 0) + Math.max(0, clips.length - 1) * CLIP_GAP_SEC;
}

/**
 * Grow clips forward (continuing the speaker's thought, never into the next clip)
 * until extraSec is used up. Used after spoken transitions are measured.
 */
export function extendClips(segments, clips, extraSec, { blocked = new Set() } = {}) {
  let left = extraSec;
  let grew = true;
  const out = clips.map((c) => ({ ...c }));
  while (left > 0 && grew) {
    grew = false;
    for (let i = 0; i < out.length && left > 0; i++) {
      const next = out[i].endSegment + 1;
      const limit = i < out.length - 1 ? out[i + 1].startSegment - 2 : segments.length - 1;
      if (next > limit || blocked.has(next)) continue;
      const add = segments[next].end - segments[out[i].endSegment].end;
      if (add > left) continue;
      out[i].endSegment = next;
      out[i].end = segments[next].end;
      left -= add;
      grew = true;
    }
  }
  return out;
}
