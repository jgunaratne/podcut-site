import { Router } from 'express';
import { pipeline } from 'stream/promises';
import { createWriteStream } from 'fs';
import fs from 'fs';
import os from 'os';
import path from 'path';
import db from '../db.js';
import { geminiConfigured } from '../lib/gemini.js';
import { transcribeWithGemini } from '../lib/geminiTranscribe.js';
import { headerDuration } from '../lib/audio.js';
import { keepAudio, dropAudio } from '../lib/audioCache.js';

export const transcribeRouter = Router();

const GPU_SERVER = process.env.GPU_SERVER?.replace(/\/$/, '');

// Map content types to file extensions and MIME types
const AUDIO_TYPES = {
  'audio/mpeg': { ext: '.mp3', mime: 'audio/mpeg' },
  'audio/mp3': { ext: '.mp3', mime: 'audio/mpeg' },
  'audio/mp4': { ext: '.m4a', mime: 'audio/mp4' },
  'audio/x-m4a': { ext: '.m4a', mime: 'audio/mp4' },
  'audio/aac': { ext: '.aac', mime: 'audio/aac' },
  'audio/ogg': { ext: '.ogg', mime: 'audio/ogg' },
  'audio/wav': { ext: '.wav', mime: 'audio/wav' },
};

/** Is the GPU transcription server configured and answering? Any HTTP response counts. */
export async function gpuAvailable() {
  if (!GPU_SERVER) return false;
  try {
    await fetch(GPU_SERVER, { signal: AbortSignal.timeout(3000) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Which engine to use. `choice` is the user's toggle ("gpu" | "gemini"), sent with the request;
 * without one, TRANSCRIBE_ENGINE = auto (default) | gpu | gemini decides.
 * Choosing the GPU computer when it's unreachable falls back to Gemini. Returns { engine, fellBack }.
 */
export async function pickEngine(choice) {
  const pref = (choice || process.env.TRANSCRIBE_ENGINE || 'auto').toLowerCase();
  if (pref === 'gemini' && geminiConfigured()) return { engine: 'gemini', fellBack: false };
  if (pref === 'gpu' && !choice) {
    // Pinned in .env: no silent fallback.
    if (!GPU_SERVER) throw new Error('TRANSCRIBE_ENGINE=gpu but GPU_SERVER is not set');
    return { engine: 'gpu', fellBack: false };
  }
  if (await gpuAvailable()) return { engine: 'gpu', fellBack: false };
  if (geminiConfigured()) return { engine: 'gemini', fellBack: pref === 'gpu' };
  throw new Error(GPU_SERVER
    ? `The GPU server at ${GPU_SERVER} is unreachable and Gemini is not configured (set GEMINI_API_KEY)`
    : 'No transcription engine: set GEMINI_API_KEY (or GPU_SERVER) in .env');
}

const setStage = (episodeId, stage) =>
  db.prepare('UPDATE transcriptions SET stage = ? WHERE episode_id = ?').run(stage, episodeId);

// Live progress for the UI, kept in memory (it changes every few seconds) and mirrored to
// the stage column so the text survives a page reload.
const progress = new Map(); // episodeId → { phase, startedAt, phaseStartedAt, ... }

function setProgress(episodeId, patch, stage) {
  const prev = progress.get(episodeId) || { startedAt: Date.now() };
  const next = { ...prev, ...patch };
  if (patch.phase && patch.phase !== prev.phase) next.phaseStartedAt = Date.now();
  progress.set(episodeId, next);
  if (stage !== undefined) setStage(episodeId, stage);
}

/** Median seconds of processing per second of audio for an engine, from past jobs. */
function historicalRatio(engineLike) {
  const rows = db.prepare(`
    SELECT processing_time / duration AS r FROM transcriptions
    WHERE status = 'completed' AND engine LIKE ? AND duration > 60 AND processing_time > 0
    ORDER BY id DESC LIMIT 10
  `).all(engineLike).map((x) => x.r).sort((a, b) => a - b);
  return rows.length ? rows[Math.floor(rows.length / 2)] : null;
}

const GEMINI_DEFAULT_RATIO = 0.013; // ~80 s for a 105-minute episode with 6 parallel chunks

/** Elapsed time, estimated time left and a 0–1 fraction for a running job. */
function progressView(episodeId) {
  const p = progress.get(episodeId);
  if (!p) return null;
  const now = Date.now();
  const elapsedSec = (now - p.startedAt) / 1000;
  const inPhase = (now - (p.phaseStartedAt || p.startedAt)) / 1000;
  let etaSec = null;

  if (p.phase === 'gemini' && p.total) {
    const remaining = Math.max(0, p.total - p.done);
    // Before any chunk finishes, go by past jobs; after, by how fast chunks are coming back.
    const prior = p.audioSec ? Math.max(0, (historicalRatio('gemini%') ?? GEMINI_DEFAULT_RATIO) * p.audioSec - inPhase) : null;
    const measured = p.avgChunkSec ? (remaining / (p.concurrency || 1)) * p.avgChunkSec : null;
    if (measured != null && prior != null) {
      const w = Math.min(1, p.done / Math.min(3, p.total)); // trust measurements after ~3 chunks
      etaSec = w * measured + (1 - w) * prior;
    } else {
      etaSec = measured ?? prior;
    }
    if (remaining === 0) etaSec = 0;
  } else if (p.phase === 'gpu' && p.audioSec) {
    const ratio = historicalRatio('gpu');
    if (ratio) etaSec = Math.max(0, ratio * p.audioSec - inPhase);
  }

  let fraction = null;
  if (etaSec != null) fraction = elapsedSec / (elapsedSec + etaSec);
  else if (p.phase === 'gemini' && p.total) fraction = p.done / p.total;

  return {
    phase: p.phase,
    elapsedSec: Math.round(elapsedSec),
    etaSec: etaSec == null ? null : Math.round(etaSec),
    fraction: fraction == null ? null : Math.min(0.99, Math.max(0, fraction)),
    done: p.done ?? null,
    total: p.total ?? null,
  };
}

async function transcribeOnGpu(tmpFile, audioInfo, ext, episodeId) {
  // Use openAsBlob (zero-copy) if available, otherwise fall back to readFileSync
  const fileBlob = fs.openAsBlob
    ? await fs.openAsBlob(tmpFile, { type: audioInfo.mime })
    : new Blob([fs.readFileSync(tmpFile)], { type: audioInfo.mime });
  const form = new FormData();
  form.append('file', fileBlob, `audio${ext}`);

  console.log(`[${episodeId}] Sending to GPU server...`);
  setProgress(episodeId, { phase: 'gpu' }, 'Transcribing on the GPU server…');

  // 30 minute timeout — GPU transcription can take a while
  const transcribeResponse = await fetch(`${GPU_SERVER}/api/transcribe`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(30 * 60 * 1000),
  });

  if (!transcribeResponse.ok) {
    const errText = await transcribeResponse.text();
    const err = new Error(`GPU server error: ${transcribeResponse.status} - ${errText}`);
    err.httpStatus = transcribeResponse.status;
    throw err;
  }
  return { ...(await transcribeResponse.json()), engine: 'gpu' };
}

function transcribeOnGemini(tmpFile, episodeId, note = '') {
  setProgress(episodeId, { phase: 'gemini', done: 0, total: null }, `${note}Sending audio to Gemini…`);
  return transcribeWithGemini(tmpFile, {
    log: (msg) => console.log(`[${episodeId}] ${msg}`),
    onProgress: ({ done, total, totalKnown, audioSec, concurrency, avgChunkSec }) => {
      const prev = progress.get(episodeId);
      setProgress(episodeId, { done, total, audioSec: audioSec ?? prev?.audioSec, concurrency, avgChunkSec },
        total ? `${note}Transcribing with Gemini — ${done}/${totalKnown ? '' : '~'}${total} parts done` : undefined);
    },
  });
}

// Background transcription processor — fire and forget
const MIME_BY_EXT = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.wav': 'audio/wav' };

// fromFile: transcribe an audio file that is already on disk (e.g. the copy a cut downloaded)
// instead of downloading the episode again, so the transcript matches that exact copy.
async function processTranscription(audioUrl, episodeId, podcastId, episodeTitle, choice, fromFile) {
  let tmpFile = null;
  let kept = false;

  try {
    setProgress(episodeId, { phase: 'download', startedAt: Date.now() }, 'Finding a transcription engine…');
    const { engine, fellBack } = await pickEngine(choice);
    if (fellBack) console.log(`[${episodeId}] GPU computer unavailable — using Gemini`);

    let audioInfo;
    let ext;
    if (fromFile) {
      tmpFile = fromFile;
      ext = path.extname(fromFile).toLowerCase() || '.mp3';
      audioInfo = { ext, mime: MIME_BY_EXT[ext] || 'audio/mpeg' };
    } else {
    // Download audio with User-Agent and timeout
    console.log(`[${episodeId}] Downloading: ${audioUrl}`);
    setProgress(episodeId, { phase: 'download' }, 'Downloading episode…');

    const dlController = new AbortController();
    const dlTimeout = setTimeout(() => dlController.abort(), 15 * 60 * 1000); // 15 min download timeout

    const audioResponse = await fetch(audioUrl, {
      signal: dlController.signal,
      headers: {
        'User-Agent': 'PodCut/1.0 (Podcast Transcription Service)',
      },
      redirect: 'follow',
    });

    if (!audioResponse.ok) {
      clearTimeout(dlTimeout);
      throw new Error(`Download failed: HTTP ${audioResponse.status} ${audioResponse.statusText}`);
    }

    // Detect audio type from Content-Type header or URL
    const contentType = (audioResponse.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const urlExt = path.extname(new URL(audioUrl.split('?')[0]).pathname).toLowerCase();
    audioInfo = AUDIO_TYPES[contentType] || AUDIO_TYPES['audio/mpeg'];
    ext = audioInfo.ext || urlExt || '.mp3';

    tmpFile = os.tmpdir() + `/podcut-${episodeId}-${Date.now()}${ext}`;

    // Stream download to disk — timeout covers the entire download, not just headers
    await pipeline(audioResponse.body, createWriteStream(tmpFile));
    clearTimeout(dlTimeout);

    const fileSize = fs.statSync(tmpFile).size;
    console.log(`[${episodeId}] Downloaded ${(fileSize / 1024 / 1024).toFixed(1)} MB (${contentType || 'unknown type'})`);

    if (fileSize < 1000) {
      throw new Error(`Downloaded file too small (${fileSize} bytes) — may not be a valid audio file`);
    }
    }

    // Length for the GPU time estimate (Gemini reports its own once decoding starts).
    if (engine === 'gpu') {
      const seconds = await headerDuration(tmpFile);
      if (seconds) setProgress(episodeId, { audioSec: seconds });
    }

    let result;
    if (engine === 'gpu') {
      try {
        result = await transcribeOnGpu(tmpFile, audioInfo, ext, episodeId);
      } catch (err) {
        // In auto mode, a GPU server that dies or times out mid-job hands over to Gemini.
        const auto = !!choice || (process.env.TRANSCRIBE_ENGINE || 'auto').toLowerCase() === 'auto';
        if (!auto || !geminiConfigured() || (err.httpStatus && err.httpStatus < 500)) throw err;
        console.warn(`[${episodeId}] GPU transcription failed (${err.message}) — falling back to Gemini`);
        result = await transcribeOnGemini(tmpFile, episodeId);
      }
    } else {
      result = await transcribeOnGemini(tmpFile, episodeId, fellBack ? 'GPU computer unavailable · ' : '');
    }

    // Update row to completed with results
    db.prepare(`
      UPDATE transcriptions
      SET text = ?, segments = ?, language = ?, duration = ?, processing_time = ?, engine = ?,
          status = 'completed', stage = NULL, error = NULL
      WHERE episode_id = ?
    `).run(
      result.text,
      JSON.stringify(result.segments || []),
      result.language,
      result.duration,
      result.processing_time,
      result.engine || null,
      episodeId
    );

    // Keep this exact copy: cuts must use it, because a fresh download can carry different ads.
    try {
      keepAudio(episodeId, tmpFile);
      kept = true;
    } catch (err) {
      console.warn(`[${episodeId}] Could not keep the transcribed audio: ${err.message}`);
    }

    console.log(`[${episodeId}] Transcription saved via ${result.engine} (${result.duration?.toFixed(0)}s audio, ${result.processing_time?.toFixed(1)}s processing)`);
  } catch (err) {
    console.error(`[${episodeId}] Transcription error:`, err.message);
    // Update row to failed with error message
    db.prepare(`
      UPDATE transcriptions SET status = 'failed', stage = NULL, error = ? WHERE episode_id = ?
    `).run(err.message || 'Transcription failed', episodeId);
  } finally {
    progress.delete(episodeId);
    // A file handed in by the caller is theirs to clean up.
    if (tmpFile && !kept && !fromFile) {
      try { fs.unlinkSync(tmpFile); } catch { }
    }
  }
}

/**
 * Start transcribing an episode in the background unless it is already done or running.
 * Returns the existing row when there is one worth keeping, otherwise null.
 */
export function startTranscriptionJob({ audioUrl, episodeId, podcastId, episodeTitle, engine, fromFile }) {
  const existing = db.prepare('SELECT * FROM transcriptions WHERE episode_id = ?').get(episodeId);
  if (existing && (existing.status === 'completed' || existing.status === 'processing')) return existing;
  // A failed attempt is cleared so it can be retried.
  if (existing) db.prepare('DELETE FROM transcriptions WHERE episode_id = ?').run(episodeId);

  db.prepare(`
    INSERT INTO transcriptions (episode_id, podcast_id, episode_title, status)
    VALUES (?, ?, ?, 'processing')
  `).run(episodeId, podcastId || null, episodeTitle || null);

  // Fire and forget — keeps running if the browser goes away.
  processTranscription(audioUrl, episodeId, podcastId, episodeTitle, ['gpu', 'gemini'].includes(engine) ? engine : undefined, fromFile);
  return null;
}

/** Resolve with the finished transcription row (or reject with its error) once it stops processing. */
export async function waitForTranscription(episodeId) {
  for (;;) {
    const row = db.prepare('SELECT * FROM transcriptions WHERE episode_id = ?').get(episodeId);
    if (!row) throw new Error('The transcription was deleted');
    if (row.status === 'completed') return row;
    if (row.status === 'failed') throw new Error(`Transcription failed: ${row.error || 'unknown error'}`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

transcribeRouter.post('/transcribe', async (req, res) => {
  const { audioUrl, episodeId, podcastId, episodeTitle, engine } = req.body;
  if (!audioUrl || !episodeId) {
    return res.status(400).json({ error: 'audioUrl and episodeId required' });
  }

  const existing = startTranscriptionJob({ audioUrl, episodeId, podcastId, episodeTitle, engine });
  if (existing?.status === 'completed') {
    return res.json({
      status: 'completed',
      text: existing.text,
      segments: JSON.parse(existing.segments || '[]'),
      language: existing.language,
      duration: existing.duration,
      processing_time: existing.processing_time,
    });
  }
  res.status(202).json({ status: 'processing', episodeId });
});

transcribeRouter.get('/transcriptions/:episodeId', (req, res) => {
  const row = db.prepare('SELECT * FROM transcriptions WHERE episode_id = ?').get(req.params.episodeId);
  if (!row) {
    return res.status(404).json({ error: 'No transcription found' });
  }

  if (row.status === 'processing') {
    return res.json({ status: 'processing', stage: row.stage || null, progress: progressView(req.params.episodeId) });
  }

  if (row.status === 'failed') {
    return res.json({ status: 'failed', error: row.error });
  }

  res.json({
    status: 'completed',
    text: row.text,
    segments: JSON.parse(row.segments || '[]'),
    language: row.language,
    duration: row.duration,
    processing_time: row.processing_time,
    engine: row.engine || null,
  });
});

// Which engine a new transcription would use right now (for the UI).
transcribeRouter.get('/transcribe/engine', async (req, res) => {
  try {
    res.json(await pickEngine(req.query.engine));
  } catch (err) {
    res.json({ engine: null, error: err.message });
  }
});

transcribeRouter.delete('/transcriptions/:episodeId', (req, res) => {
  db.prepare('DELETE FROM transcriptions WHERE episode_id = ?').run(req.params.episodeId);
  dropAudio(req.params.episodeId); // a re-transcription downloads a fresh copy
  res.json({ ok: true });
});
