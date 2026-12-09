// Transcribe an episode by sending its audio straight to Gemini — no GPU server needed.
//
// A long episode fits in Gemini's input window (~30 audio tokens/second), but its
// transcript would not fit in one response, and timestamps drift over very long
// inputs. So the audio is re-encoded small, split into ~10-minute chunks at
// silences, transcribed a few chunks at a time, and stitched back together.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MODELS, generateJSON } from './gemini.js';
import { prepareForGemini, sliceAudio } from './audio.js';

const CHUNK_SEC = Number(process.env.GEMINI_CHUNK_SECONDS) || 600;
const CONCURRENCY = Math.max(1, Number(process.env.GEMINI_TRANSCRIBE_CONCURRENCY) || 3);
const SNAP_WINDOW_SEC = 60; // how far a chunk boundary may move to land in a silence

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

/** Boundaries every ~CHUNK_SEC, each moved to the middle of the nearest silence. */
function chunkBounds(duration, silences) {
  const bounds = [0];
  let at = 0;
  while (duration - at > CHUNK_SEC * 1.25) {
    const ideal = at + CHUNK_SEC;
    let best = ideal;
    let bestDist = Infinity;
    for (const s of silences) {
      const mid = (s.start + s.end) / 2;
      const dist = Math.abs(mid - ideal);
      // Prefer longer pauses: they are more likely to fall between sentences.
      const score = dist - Math.min(2, s.end - s.start) * 10;
      if (dist <= SNAP_WINDOW_SEC && score < bestDist) { best = mid; bestDist = score; }
    }
    bounds.push(best);
    at = best;
  }
  bounds.push(duration);
  return bounds;
}

function prompt(index, total, length) {
  return `Transcribe this podcast audio verbatim.
${total > 1 ? `It is part ${index + 1} of ${total} of a longer episode, so it may start or end mid-sentence; transcribe exactly what is audible.\n` : ''}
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

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Transcribe a local audio file with Gemini.
 * Returns the same shape as the GPU server: { text, segments, language, duration, processing_time }.
 */
export async function transcribeWithGemini(inputFile, { log = console.log, onProgress } = {}) {
  const t0 = Date.now();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcut-gemini-'));
  try {
    log(`Re-encoding for ${MODELS.transcribe}…`);
    const prepared = await prepareForGemini(inputFile, path.join(workDir, 'episode.mp3'));
    const bounds = chunkBounds(prepared.duration, prepared.silences);
    const chunks = bounds.slice(0, -1).map((start, i) => ({ start, end: bounds[i + 1] }));
    log(`${(prepared.duration / 60).toFixed(1)} min of audio → ${chunks.length} chunk(s), ${CONCURRENCY} at a time`);

    onProgress?.(0, chunks.length);
    let done = 0;
    const results = await mapLimit(chunks, CONCURRENCY, async (chunk, i) => {
      const file = await sliceAudio(prepared.file, chunk.start, chunk.end, path.join(workDir, `chunk-${i}.mp3`));
      const length = chunk.end - chunk.start;
      const data = await generateJSON({
        model: MODELS.transcribe,
        label: `transcribe chunk ${i + 1}/${chunks.length}`,
        attempts: 3,
        schema: SCHEMA,
        config: { temperature: 0, maxOutputTokens: 65536 },
        input: [
          { inlineData: { mimeType: 'audio/mpeg', data: fs.readFileSync(file).toString('base64') } },
          { text: prompt(i, chunks.length, length) },
        ],
      });
      const segments = normalise(data.segments, chunk.start, length);
      if (!segments.length && length > 30) {
        log(`chunk ${i + 1}/${chunks.length} came back empty (music or silence?)`);
      }
      done++;
      log(`chunk ${i + 1}/${chunks.length} done (${segments.length} segments) — ${done}/${chunks.length}`);
      onProgress?.(done, chunks.length);
      return { segments, language: data.language };
    });

    const segments = results.flatMap((r) => r.segments);
    if (!segments.length) throw new Error('Gemini found no speech in this episode');

    // Most common language across chunks.
    const counts = {};
    for (const r of results) if (r.language) counts[r.language] = (counts[r.language] || 0) + 1;
    const language = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || null;

    return {
      text: segments.map((s) => s.text).join(' '),
      segments,
      language,
      duration: prepared.duration,
      processing_time: (Date.now() - t0) / 1000,
      engine: `gemini:${MODELS.transcribe}`,
    };
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => { });
  }
}
