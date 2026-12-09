import { pipeline } from 'stream/promises';
import { createWriteStream, statSync } from 'fs';
import { spawn } from 'child_process';
import os from 'os';
import path from 'path';
import ffmpegStatic from 'ffmpeg-static';
import { CLIP_GAP_SEC } from './cutPlanner.js';

const FFMPEG = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg';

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
  const out = await runFfmpeg(['-hide_banner', '-i', file, '-f', 'null', '-']);
  const matches = [...out.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  const m = matches[matches.length - 1] || out.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) throw new Error(`Could not read duration of ${file}`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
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
 * Stitch items into one MP3. Each item is { file, start?, end?, duration? } — an episode clip
 * (file + range) or a whole generated file with its probed duration (a voice transition). Every item is its own
 * seeked input so ffmpeg never buffers the whole episode.
 *
 * smooth: longer fades, a slightly longer pause, and per-item loudness levelling so
 * cloned transition lines sit at the same volume as the real audio.
 */
export function renderCut(inputFile, items, outFile, { smooth = false, comment = '' } = {}) {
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
  const parts = list.map((it, i) => {
    const chain = [];
    if (smooth) chain.push('loudnorm=I=-16:TP=-1.5:LRA=11');
    chain.push('aresample=44100', 'aformat=sample_fmts=fltp:channel_layouts=stereo', 'asetpts=PTS-STARTPTS');
    chain.push(`afade=t=in:st=0:d=${fadeIn}`);
    const dur = it.duration ?? (it.end - it.start);
    chain.push(`afade=t=out:st=${Math.max(0, dur - fadeOut).toFixed(3)}:d=${fadeOut}`);
    if (i < list.length - 1) chain.push(`apad=pad_dur=${gap}`);
    return `[${i}:a]${chain.join(',')}[c${i}]`;
  });
  const concatIn = list.map((_, i) => `[c${i}]`).join('');
  const filter = `${parts.join(';')};${concatIn}concat=n=${list.length}:v=0:a=1[out]`;
  args.push('-filter_complex', filter, '-map', '[out]', '-c:a', 'libmp3lame', '-b:a', '128k');
  if (comment) args.push('-metadata', `comment=${comment}`);
  args.push(outFile);
  return runFfmpeg(args).then(() => outFile);
}

/**
 * Re-encode an episode to a small mono MP3 for Gemini (16 kHz, 32 kbps ≈ 14 MB/hour) and
 * find its silences in the same pass, so chunks can be split between sentences.
 * Returns { file, duration, silences: [{ start, end }] }.
 */
export async function prepareForGemini(inputFile, outFile) {
  const out = await runFfmpeg([
    '-hide_banner', '-y', '-i', inputFile, '-vn',
    '-af', 'silencedetect=noise=-35dB:d=0.35', '-ac', '1', '-ar', '16000', '-b:a', '32k', outFile,
  ]);
  const silences = [];
  let open = null;
  for (const m of out.matchAll(/silence_(start|end): (-?\d+(?:\.\d+)?)/g)) {
    const t = Number(m[2]);
    if (m[1] === 'start') open = Math.max(0, t);
    else if (open != null) { silences.push({ start: open, end: t }); open = null; }
  }
  const times = [...out.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  const last = times[times.length - 1];
  const duration = last ? Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]) : await probeDuration(outFile);
  return { file: outFile, duration, silences };
}

/** Copy [start, end) of an MP3 into its own file without re-encoding. */
export function sliceAudio(inputFile, start, end, outFile) {
  return runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', start.toFixed(3), '-to', end.toFixed(3), '-i', inputFile, '-c', 'copy', outFile,
  ]).then(() => outFile);
}
