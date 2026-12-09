// Transcribe an episode by sending its audio straight to Gemini — no GPU server needed.
//
// A long episode fits in Gemini's input window (~30 audio tokens/second), but its
// transcript would not fit in one response, and the work goes faster in parallel.
// So the episode is split into ~5-minute chunks at silences and several chunks are
// transcribed at once, then stitched back onto the episode timeline.
//
// The split is streamed: one ffmpeg pass decodes the episode to 16 kHz mono PCM while
// detecting silences, and each chunk is cut, encoded and sent to Gemini as soon as the
// decoder has passed its end. Transcription starts within seconds instead of waiting
// for the whole episode to be decoded.
//
// What drives speed is Gemini's output, not the upload: audio costs the same tokens
// at any bitrate, so the chunks are small (32 kbps) only to keep uploads quick.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { MODELS, generateJSON } from './gemini.js';
import { FFMPEG, runFfmpeg } from './audio.js';

const CHUNK_SEC = Number(process.env.GEMINI_CHUNK_SECONDS) || 300;
const CONCURRENCY = Math.max(1, Number(process.env.GEMINI_TRANSCRIBE_CONCURRENCY) || 6);
// Thinking adds ~40% to each chunk's time without measurably better timestamps.
// 0 = off (default); -1 = the model's own default; N = token budget.
const THINKING = Number(process.env.GEMINI_TRANSCRIBE_THINKING ?? 0);
const SNAP_WINDOW_SEC = 30; // how far a chunk boundary may move to land in a silence
const LOOKAHEAD_SEC = 5;    // extra decoded audio to wait for, so silence events have arrived

const RATE = 16000;
const BYTES_PER_SEC = RATE * 2; // s16le mono

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    language: { type: 'STRING' },
    segments: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          start: { type: 'NUMBER' },
          end: { type: 'NUMBER' },
          speaker: { type: 'STRING' },
          text: { type: 'STRING' },
        },
        required: ['start', 'end', 'text'],
      },
    },
  },
  required: ['segments'],
};

function prompt(index, length) {
  return `Transcribe this podcast audio verbatim.
${index > 0 ? 'It is one part of a longer episode, so it may start or end mid-sentence; transcribe exactly what is audible.\n' : 'It may be the first part of a longer episode and may end mid-sentence.\n'}
- Split the transcript into segments of one sentence or short phrase, roughly 3–15 seconds each.
- start and end are seconds from the beginning of THIS audio clip (decimals allowed), between 0 and ${length.toFixed(1)}.
- Segments must be in order and must not overlap.
- speaker: the speaker's name if it is stated or obvious, otherwise "Speaker 1", "Speaker 2", ….
- Include ads and sponsor reads as spoken. Skip music and silence. Do not summarise or correct the speakers.
- language: the ISO 639-1 code of the main spoken language.`;
}

/** Clean one chunk's segments and move them onto the episode timeline. */
function normalise(segments, offset, length) {
  const out = [];
  let floor = 0;
  for (const seg of segments || []) {
    const text = String(seg.text || '').trim();
    let start = Number(seg.start);
    let end = Number(seg.end);
    if (!text || !Number.isFinite(start)) continue;
    start = Math.min(Math.max(start, floor), length);
    if (!Number.isFinite(end) || end <= start) end = Math.min(length, start + Math.max(1, text.split(/\s+/).length * 0.35));
    end = Math.min(end, length);
    if (end <= start) continue;
    floor = end;
    out.push({
      start: Number((start + offset).toFixed(2)),
      end: Number((end + offset).toFixed(2)),
      text,
      ...(seg.speaker ? { speaker: String(seg.speaker).trim() } : {}),
    });
  }
  return out;
}

/** A tiny semaphore: run(fn) waits for a free slot. */
function limiter(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

/** Pick a boundary near `ideal`, preferring the middle of a long pause. */
function snapToSilence(ideal, silences, min) {
  let best = ideal;
  let bestScore = Infinity;
  for (const s of silences) {
    const mid = (s.start + s.end) / 2;
    const dist = Math.abs(mid - ideal);
    if (dist > SNAP_WINDOW_SEC || mid <= min) continue;
    const score = dist - Math.min(2, s.end - s.start) * 10;
    if (score < bestScore) { best = mid; bestScore = score; }
  }
  return best;
}

/** Encode [start, end) of the decoded PCM into a small MP3. */
function encodeRange(rawFile, start, end, outFile) {
  return runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 's16le', '-ar', String(RATE), '-ac', '1',
    '-ss', start.toFixed(3), '-to', end.toFixed(3), '-i', rawFile,
    '-b:a', '32k', outFile,
  ]).then(() => outFile);
}

/**
 * Decode the episode once into state.rawFile, collecting silences into state.silences and
 * calling onChunk({ index, start, end, file }) for each chunk as soon as it is available.
 * onEstimate(seconds) reports the duration from the file header, when there is one.
 * Resolves with { duration, chunks } once decoding has finished.
 */
function streamChunks(inputFile, state, { onChunk, onEstimate }) {
  return new Promise((resolve, reject) => {
    const { rawFile, silences, workDir } = state;
    const fd = fs.openSync(rawFile, 'w');
    let bytes = 0;
    let estimate = null; // from the "Duration:" header, to avoid a tiny last chunk
    let openSilence = null;
    let chunkStart = 0;
    let index = 0;
    let stderrBuf = '';
    let stderrTail = '';
    let pending = Promise.resolve();

    const decodedSec = () => bytes / BYTES_PER_SEC;

    // Encode [start, end) of the PCM written so far into a small MP3 and hand it on.
    const emit = (start, end) => {
      const i = index++;
      const file = path.join(workDir, `chunk-${i}.mp3`);
      const job = encodeRange(rawFile, start, end, file).then(() => onChunk({ index: i, start, end, file }));
      // Encodes are quick and run alongside decoding; `pending` lets close() wait for them all.
      pending = pending.then(() => job);
      job.catch(() => { }); // surfaced through `pending`
      chunkStart = end;
    };

    const maybeEmit = () => {
      for (;;) {
        const ideal = chunkStart + CHUNK_SEC;
        // Not worth splitting off a short final chunk. (Header durations can be wrong,
        // so the estimate only counts until decoding passes it.)
        if (estimate && decodedSec() <= estimate && estimate - chunkStart <= CHUNK_SEC * 1.25) return;
        if (decodedSec() < ideal + SNAP_WINDOW_SEC + LOOKAHEAD_SEC) return;
        emit(chunkStart, snapToSilence(ideal, silences, chunkStart + CHUNK_SEC / 2));
      }
    };

    const proc = spawn(FFMPEG, [
      '-hide_banner', '-nostats', '-i', inputFile, '-vn',
      '-af', 'silencedetect=noise=-35dB:d=0.35',
      '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1',
    ]);

    proc.stdout.on('data', (data) => {
      fs.writeSync(fd, data);
      bytes += data.length;
      maybeEmit();
    });

    proc.stderr.on('data', (data) => {
      const text = data.toString();
      stderrTail = (stderrTail + text).slice(-2000);
      stderrBuf += text;
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop();
      for (const line of lines) {
        const d = line.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (d && estimate == null) {
          estimate = Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]);
          onEstimate?.(estimate);
        }
        const s = line.match(/silence_start: (-?\d+(?:\.\d+)?)/);
        if (s) openSilence = Math.max(0, Number(s[1]));
        const e = line.match(/silence_end: (-?\d+(?:\.\d+)?)/);
        if (e && openSilence != null) { silences.push({ start: openSilence, end: Number(e[1]) }); openSilence = null; }
      }
    });

    proc.on('error', (err) => { fs.closeSync(fd); reject(err); });
    proc.on('close', (code) => {
      fs.closeSync(fd);
      if (code !== 0) return reject(new Error(`ffmpeg exited with ${code}: ${stderrTail.slice(-800)}`));
      const duration = decodedSec();
      if (duration < 1) return reject(new Error('No audio could be decoded from this file'));
      estimate = duration;
      maybeEmit();
      if (duration - chunkStart > 0.5) emit(chunkStart, duration);
      pending.then(() => resolve({ duration, chunks: index }), reject);
    });
  });
}

const GAP_SEC = 6; // a pause this long with sound in it means Gemini skipped something

/** Gaps in a chunk's transcript (including its edges) where the audio was not silent. */
function findGaps(segments, start, end, silences) {
  const marks = [start, ...segments.flatMap((sg) => [sg.start, sg.end]), end];
  const gaps = [];
  for (let i = 0; i < marks.length; i += 2) {
    const a = marks[i];
    const b = marks[i + 1];
    if (b - a < GAP_SEC) continue;
    let quiet = 0;
    for (const sl of silences) quiet += Math.max(0, Math.min(b, sl.end) - Math.max(a, sl.start));
    if (quiet / (b - a) < 0.5) gaps.push({ start: a, end: b });
  }
  return gaps;
}

async function transcribeRange(rawFile, outFile, start, end, index) {
  await encodeRange(rawFile, start, end, outFile);
  const audio = fs.readFileSync(outFile).toString('base64');
  fs.rm(outFile, { force: true }, () => { });
  const length = end - start;
  const data = await generateJSON({
    model: MODELS.transcribe,
    label: `transcribe chunk ${index + 1}`,
    attempts: 3,
    schema: SCHEMA,
    config: {
      temperature: 0,
      maxOutputTokens: 65536,
      ...(THINKING >= 0 ? { thinkingConfig: { thinkingBudget: THINKING } } : {}),
    },
    input: [
      { inlineData: { mimeType: 'audio/mpeg', data: audio } },
      { text: prompt(index, length) },
    ],
  });
  return { segments: normalise(data.segments, start, length), language: data.language };
}

/**
 * Transcribe a local audio file with Gemini.
 * Returns the same shape as the GPU server: { text, segments, language, duration, processing_time }.
 */
export async function transcribeWithGemini(inputFile, { log = console.log, onProgress } = {}) {
  const t0 = Date.now();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcut-gemini-'));
  const state = { workDir, rawFile: path.join(workDir, 'episode.pcm'), silences: [] };
  const run = limiter(CONCURRENCY);
  const tasks = [];
  let done = 0;
  let total = null;        // known once decoding finishes
  let audioSec = null;     // header estimate, then the decoded length
  let refilled = 0;
  const latencies = []; // seconds per finished chunk, for the time estimate
  const report = () => onProgress?.({
    done,
    total: total ?? (audioSec ? Math.max(1, Math.round(audioSec / CHUNK_SEC)) : null),
    totalKnown: total != null,
    audioSec,
    concurrency: CONCURRENCY,
    avgChunkSec: latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : null,
  });

  try {
    log(`Streaming to ${MODELS.transcribe}: ${CHUNK_SEC}s chunks, ${CONCURRENCY} at a time, thinking ${THINKING === 0 ? 'off' : THINKING}`);
    report();
    const decoded = await streamChunks(inputFile, state, {
      onEstimate: (sec) => { audioSec = sec; report(); },
      onChunk: ({ index, start, end, file }) => {
        tasks[index] = run(async () => {
          const startedAt = Date.now();
          const result = await transcribeRange(state.rawFile, file, start, end, index);
          // Gemini occasionally skips a stretch of speech. Re-transcribe any gap that isn't silence.
          // (The silences for this range are complete: decoding is past `end` by now.)
          for (const gap of findGaps(result.segments, start, end, state.silences)) {
            const a = Math.max(start, gap.start - 1);
            const b = Math.min(end, gap.end + 1);
            const fill = await transcribeRange(state.rawFile, path.join(workDir, `gap-${index}-${a.toFixed(0)}.mp3`), a, b, index);
            const add = fill.segments.filter((sg) => sg.start >= gap.start - 0.5 && sg.end <= gap.end + 0.5);
            if (add.length) {
              refilled++;
              log(`chunk ${index + 1}: re-transcribed a ${(gap.end - gap.start).toFixed(0)}s gap at ${(gap.start / 60).toFixed(1)} min (+${add.length} segments)`);
              result.segments = [...result.segments, ...add].sort((x, y) => x.start - y.start);
            }
          }
          done++;
          latencies.push((Date.now() - startedAt) / 1000);
          log(`chunk ${index + 1} (${(start / 60).toFixed(1)}–${(end / 60).toFixed(1)} min) done: ${result.segments.length} segments — ${done}/${total ?? '?'}`);
          report();
          return result;
        });
        // Don't leave a rejection unhandled while decoding continues; Promise.all below surfaces it.
        tasks[index].catch(() => { });
      },
    });
    total = decoded.chunks;
    audioSec = decoded.duration;
    log(`Decoded ${(decoded.duration / 60).toFixed(1)} min in ${((Date.now() - t0) / 1000).toFixed(1)}s → ${total} chunks`);
    report();

    const results = await Promise.all(tasks);
    // Drop overlaps a gap fill might have introduced at its edges.
    const segments = [];
    for (const sg of results.flatMap((r) => r.segments)) {
      const prev = segments[segments.length - 1];
      if (prev && sg.start < prev.end - 0.25) continue;
      segments.push(sg);
    }
    if (!segments.length) throw new Error('Gemini found no speech in this episode');
    if (refilled) log(`Filled ${refilled} skipped passage(s)`);

    // Most common language across chunks.
    const counts = {};
    for (const r of results) if (r.language) counts[r.language] = (counts[r.language] || 0) + 1;
    const language = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || null;

    return {
      text: segments.map((sg) => sg.text).join(' '),
      segments,
      language,
      duration: decoded.duration,
      processing_time: (Date.now() - t0) / 1000,
      engine: `gemini:${MODELS.transcribe}`,
    };
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => { });
  }
}
