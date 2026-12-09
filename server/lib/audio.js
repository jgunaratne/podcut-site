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

/**
 * Stitch clips into one MP3. Each clip is a separate seeked input so ffmpeg never
 * buffers the whole episode; short fades hide the joins and a little silence separates them.
 */
export function renderCut(inputFile, clips, outFile) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  for (const c of clips) {
    args.push('-ss', c.start.toFixed(3), '-to', c.end.toFixed(3), '-i', inputFile);
  }
  const fadeIn = 0.04;
  const fadeOut = 0.12;
  const parts = clips.map((c, i) => {
    const dur = c.end - c.start;
    const chain = [
      'aresample=44100',
      'aformat=sample_fmts=fltp:channel_layouts=stereo',
      'asetpts=PTS-STARTPTS',
      `afade=t=in:st=0:d=${fadeIn}`,
      `afade=t=out:st=${Math.max(0, dur - fadeOut).toFixed(3)}:d=${fadeOut}`,
    ];
    if (i < clips.length - 1) chain.push(`apad=pad_dur=${CLIP_GAP_SEC}`);
    return `[${i}:a]${chain.join(',')}[c${i}]`;
  });
  const concatIn = clips.map((_, i) => `[c${i}]`).join('');
  const filter = `${parts.join(';')};${concatIn}concat=n=${clips.length}:v=0:a=1[out]`;
  args.push('-filter_complex', filter, '-map', '[out]', '-c:a', 'libmp3lame', '-b:a', '128k', outFile);

  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, args);
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve(outFile);
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr.slice(-800)}`));
    });
  });
}
