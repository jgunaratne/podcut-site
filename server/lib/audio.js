import { pipeline } from 'stream/promises';
import { createWriteStream, statSync } from 'fs';
import { spawn } from 'child_process';
import os from 'os';
import path from 'path';
import ffmpegStatic from 'ffmpeg-static';
import { CLIP_GAP_SEC } from './cutPlanner.js';

export const FFMPEG = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg';

const EXT_BY_TYPE = {
  'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a',
  'audio/aac': '.aac', 'audio/ogg': '.ogg', 'audio/wav': '.wav',
};

/** Download a podcast enclosure to a temp file and return its path. */
export async function downloadAudio(audioUrl, tag = 'audio') {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15 * 60 * 1000);
  try {
    const res = await fetch(audioUrl, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'User-Agent': 'PodCut/1.0 (Podcast Transcription Service)' },
    });
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status} ${res.statusText}`);
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const urlExt = path.extname(new URL(audioUrl.split('?')[0]).pathname).toLowerCase();
    const ext = EXT_BY_TYPE[type] || urlExt || '.mp3';
    const file = path.join(os.tmpdir(), `podcut-${tag}-${Date.now()}${ext}`);
    await pipeline(res.body, createWriteStream(file));
    if (statSync(file).size < 1000) throw new Error('Downloaded file is too small to be audio');
    return file;
  } finally {
    clearTimeout(timeout);
  }
}

export const SMOOTH_GAP_SEC = 0.45;

export function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, args);
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve(stderr);
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr.slice(-800)}`));
    });
  });
}

/** Duration of an audio file in seconds. */
export async function probeDuration(file) {
  // -vn etc.: embedded cover art is a one-frame video stream whose progress time stays at 0.
  const out = await runFfmpeg(['-hide_banner', '-i', file, '-vn', '-sn', '-dn', '-f', 'null', '-']);
  const matches = [...out.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  const m = matches[matches.length - 1] || out.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) throw new Error(`Could not read duration of ${file}`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** Duration from the container header — instant, but only as accurate as the header. */
export function headerDuration(file) {
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG, ['-hide_banner', '-i', file]);
    let err = '';
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('error', () => resolve(null));
    proc.on('close', () => {
      const m = err.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
      resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null);
    });
  });
}

/** Cut a clean mono WAV voice sample (for cloning) out of the episode. */
export function extractSample(inputFile, start, end, outFile) {
  return runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', start.toFixed(3), '-to', end.toFixed(3), '-i', inputFile,
    '-af', 'highpass=f=70,loudnorm=I=-18:TP=-2:LRA=11', '-ac', '1', '-ar', '44100', outFile,
  ]).then(() => outFile);
}

/**
 * Integrated loudness (LUFS) of the audio a cut keeps, from up to 8 stretches of 20 s spread
 * across the clips. Fast: ffmpeg seeks to each and reads only those seconds. Null if unmeasurable.
 */
export async function measureLoudness(file, clips) {
  const step = Math.max(1, clips.length / 8);
  const picks = [];
  for (let k = 0; k < clips.length && picks.length < 8; k += step) picks.push(clips[Math.floor(k)]);
  const args = ['-hide_banner', '-nostats'];
  for (const c of picks) {
    const len = Math.min(20, c.end - c.start);
    args.push('-ss', (c.start + (c.end - c.start - len) / 2).toFixed(3), '-t', len.toFixed(3), '-i', file);
  }
  const inputs = picks.map((_, i) => `[${i}:a]`).join('');
  args.push('-filter_complex', `${inputs}concat=n=${picks.length}:v=0:a=1,ebur128=framelog=verbose`, '-f', 'null', '-');
  const out = await runFfmpeg(args);
  const m = [...out.matchAll(/I:\s+(-?[\d.]+) LUFS/g)].at(-1);
  const lufs = m ? Number(m[1]) : NaN;
  // Silence measures as -70; anything that quiet isn't a useful level to match.
  return Number.isFinite(lufs) && lufs > -50 ? lufs : null;
}

/** Pauses (≥ minSec below noiseDb) in [from, from + dur) of a file, in file time. */
async function pausesIn(file, from, dur, { noiseDb = -35, minSec = 0.18 } = {}) {
  const start = Math.max(0, from);
  const out = await runFfmpeg(['-hide_banner', '-nostats', '-ss', start.toFixed(3), '-t', dur.toFixed(3), '-i', file,
    '-af', `silencedetect=noise=${noiseDb}dB:d=${minSec}`, '-f', 'null', '-']);
  const pauses = [];
  let open = null;
  for (const line of out.split('\n')) {
    let m = line.match(/silence_start: (-?[\d.]+)/);
    if (m) { open = start + Number(m[1]); continue; }
    m = line.match(/silence_end: ([\d.]+)/);
    if (m) { pauses.push({ start: open ?? start, end: start + Number(m[1]) }); open = null; }
  }
  if (open != null) pauses.push({ start: open, end: start + dur });
  return pauses;
}

// Silence added after a generated voice line (covers the smooth fade-out of 0.3 s).
export const VOICE_TAIL_SEC = 0.4;
const END_TAIL_SEC = 0.35;   // how far into the pause after the last word a clip ends
const START_LEAD_SEC = 0.12;
const MAX_END_SHIFT_SEC = 1.5;   // how far past the transcript's end a clip may run to reach a pause
const MAX_START_SHIFT_SEC = 0.6; // how far before the transcript's start a clip may begin // how much of the pause before the first word a clip keeps

/**
 * Transcript timestamps are approximate — often a fraction of a second early at the end of a
 * line — so a clip cut exactly there clips the last word. Move each clip's end to just inside the
 * next real pause in the audio, and its start to just before speech begins, never overlapping
 * the neighbouring clip. Clips with no pause nearby (music, cross-talk) get a small safety margin.
 */
export async function snapClipsToPauses(file, clips) {
  const out = clips.map((c) => ({ ...c }));
  const tasks = out.map((clip, i) => async () => {
    // Bounds this clip may not cross: the previous/next clip if it's nearby in the source.
    // Neighbouring clips from nearby audio split the gap between them at its midpoint.
    const prev = clips[i - 1];
    const next = clips[i + 1];
    const lowBound = prev && prev.end <= clip.start ? (prev.end + clip.start) / 2 : -Infinity;
    const highBound = next && next.start >= clip.end ? (clip.end + next.start) / 2 : Infinity;

    const [before, after] = await Promise.all([
      pausesIn(file, clip.start - 1.5, 2.2),
      pausesIn(file, clip.end - 0.5, 2.6),
    ]);

    // End: the first pause that reaches past the transcript's end time, within MAX_END_SHIFT_SEC —
    // speech has stopped by then. Further than that is the next sentence, not a late timestamp.
    const findEnd = (pauses) => pauses.find((x) => x.end >= clip.end + 0.05 && x.start <= clip.end + MAX_END_SHIFT_SEC);
    let p = findEnd(after);
    // Fast talkers barely pause: look again for a shorter, shallower breath.
    if (!p) p = findEnd(await pausesIn(file, clip.end - 0.5, 2.6, { noiseDb: -28, minSec: 0.1 }));
    // End inside the pause, a little after speech stops — even if that's before the transcript's
    // end time, which was late if the pause started first.
    const end0 = p ? p.start + Math.min(END_TAIL_SEC, (p.end - p.start) * 0.5) : clip.end + 0.45;
    let end = end0;
    end = Math.min(end, highBound);

    // Start: the pause just before the first word. Only a pause ending close to the transcript's
    // start time counts; one further back would pull in the end of the previous sentence.
    const q = before.find((x) => x.end >= clip.start - MAX_START_SHIFT_SEC && x.start <= clip.start + 0.4);
    let start = q ? Math.max(q.start, q.end - START_LEAD_SEC) : clip.start - 0.15;
    // Never start later than the transcript says: a soft first syllable can read as silence.
    start = Math.max(0, Math.min(start, clip.start), lowBound);

    if (end - start > 1) { clip.start = Number(start.toFixed(3)); clip.end = Number(end.toFixed(3)); }
  });
  // A few ffmpeg processes at a time; each reads only a few seconds of audio.
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < tasks.length) await tasks[next++]().catch(() => { });
  }));
  return out;
}

const TARGET_LUFS = -16;
const MAX_GAIN_DB = 6; // most a quiet episode is turned up

/**
 * Stitch items into one MP3. Each item is { file, start?, end?, duration? } — an episode clip
 * (file + range) or a whole generated file with its probed duration (a voice transition). Every item is its own
 * seeked input so ffmpeg never buffers the whole episode.
 *
 * smooth: longer fades, a slightly longer pause, and loudness levelling so cloned transition
 * lines sit at the same volume as the real audio. With sourceLoudness (the episode's measured
 * LUFS), the episode audio gets one fixed gain to the target and only the short generated lines
 * go through loudnorm, which is slow (it works at 192 kHz). Without it, every item is levelled.
 */
export function renderCut(inputFile, items, outFile, { smooth = false, sourceLoudness = null, comment = '' } = {}) {
  // Back-compat: plain clips { start, end } refer to inputFile.
  const list = items.map((it) => (it.file ? it : { ...it, file: inputFile }));
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  for (const it of list) {
    if (it.start != null && it.end != null) args.push('-ss', it.start.toFixed(3), '-to', it.end.toFixed(3));
    args.push('-i', it.file);
  }
  const fadeIn = smooth ? 0.12 : 0.04;
  const fadeOut = smooth ? 0.3 : 0.12;
  const gap = smooth ? SMOOTH_GAP_SEC : CLIP_GAP_SEC;
  const levelEach = smooth && !Number.isFinite(sourceLoudness);
  const gainDb = smooth && !levelEach ? Math.min(MAX_GAIN_DB, TARGET_LUFS - sourceLoudness) : 0;
  const loudnorm = `loudnorm=I=${TARGET_LUFS}:TP=-1.5:LRA=11`;
  const parts = list.map((it, i) => {
    const generated = it.start == null;
    const chain = [];
    if (levelEach || (smooth && generated)) chain.push(loudnorm);
    else if (Math.abs(gainDb) >= 0.1) chain.push(`volume=${gainDb.toFixed(2)}dB`);
    chain.push('aresample=44100', 'aformat=sample_fmts=fltp:channel_layouts=stereo', 'asetpts=PTS-STARTPTS');
    chain.push(`afade=t=in:st=0:d=${fadeIn}`);
    let dur = it.duration ?? (it.end - it.start);
    if (generated) {
      // A generated voice line can stop right on its last syllable: add a beat of silence so the
      // fade-out falls on that, not on the word.
      chain.push(`apad=pad_dur=${VOICE_TAIL_SEC}`);
      dur += VOICE_TAIL_SEC;
    }
    chain.push(`afade=t=out:st=${Math.max(0, dur - fadeOut).toFixed(3)}:d=${fadeOut}`);
    if (i < list.length - 1) chain.push(`apad=pad_dur=${gap}`);
    return `[${i}:a]${chain.join(',')}[c${i}]`;
  });
  const concatIn = list.map((_, i) => `[c${i}]`).join('');
  // Turning a quiet episode up can push its peaks over full scale: a limiter catches them.
  const limit = gainDb > 0 ? ',alimiter=limit=0.84:level=false' : '';
  const filter = `${parts.join(';')};${concatIn}concat=n=${list.length}:v=0:a=1${limit}[out]`;
  args.push('-filter_complex', filter, '-map', '[out]', '-c:a', 'libmp3lame', '-b:a', '128k');
  if (comment) args.push('-metadata', `comment=${comment}`);
  args.push(outFile);
  return runFfmpeg(args).then(() => outFile);
}

