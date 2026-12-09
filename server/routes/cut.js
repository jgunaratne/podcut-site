import { Router } from 'express';
import { VertexAI } from '@google-cloud/vertexai';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import db from '../db.js';
import { buildIndexedTranscript, fitRanges, clipsDuration, formatTime } from '../lib/cutPlanner.js';
import { downloadAudio, renderCut } from '../lib/audio.js';

export const cutRouter = Router();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CUTS_DIR = path.join(__dirname, '..', 'data', 'cuts');
fs.mkdirSync(CUTS_DIR, { recursive: true });

const CUT_MODEL = process.env.VERTEX_CUT_MODEL || 'gemini-4-hydrogen';
const vertexAI = new VertexAI({
  project: process.env.VERTEX_PROJECT,
  location: process.env.VERTEX_CUT_LOCATION || process.env.VERTEX_LOCATION,
});
const model = vertexAI.getGenerativeModel({
  model: CUT_MODEL,
  generationConfig: {
    temperature: 0.3,
    responseMimeType: 'application/json',
    responseSchema: {
      type: 'OBJECT',
      properties: {
        overview: { type: 'STRING' },
        sections: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              startSegment: { type: 'INTEGER' },
              endSegment: { type: 'INTEGER' },
              priority: { type: 'INTEGER' },
              title: { type: 'STRING' },
              reason: { type: 'STRING' },
            },
            required: ['startSegment', 'endSegment', 'priority', 'title'],
          },
        },
      },
      required: ['sections'],
    },
  },
});

const MIN_MINUTES = 1;
const MAX_MINUTES = 600;

const cutKey = (episodeId, minutes, preferences) =>
  crypto.createHash('sha256')
    .update(`${episodeId}|${minutes}|${(preferences || '').trim().toLowerCase()}`)
    .digest('hex').slice(0, 16);

const setStage = (id, stage) => db.prepare('UPDATE cuts SET stage = ? WHERE id = ?').run(stage, id);

function serialize(row) {
  if (!row) return null;
  const base = {
    cutId: row.id,
    episodeId: row.episode_id,
    targetMinutes: row.target_minutes,
    preferences: row.preferences || '',
    status: row.status,
    stage: row.stage,
    createdAt: row.created_at,
  };
  if (row.status === 'failed') return { ...base, error: row.error };
  if (row.status !== 'completed') return base;
  return {
    ...base,
    duration: row.duration,
    overview: row.overview || '',
    clips: JSON.parse(row.clips || '[]'),
    audioUrl: `/api/cuts/${row.id}/audio`,
  };
}

async function planCut({ segments, targetSec, preferences, episodeTitle }) {
  const sourceSec = segments[segments.length - 1].end;
  const transcript = buildIndexedTranscript(segments);
  const prompt = `You are an expert podcast editor. Cut this episode down to about ${formatTime(targetSec)} (${Math.round(targetSec / 60)} minutes) of audio, from an original length of ${formatTime(sourceSec)}.

EPISODE: ${episodeTitle || 'Untitled'}

LISTENER PREFERENCES:
${preferences?.trim() || 'No specific preferences — keep the most insightful, substantive and entertaining material.'}

HOW TO EDIT:
- Choose the sections most relevant to the listener's preferences; otherwise the core ideas of the episode.
- Each section is a contiguous run of transcript lines, given as startSegment and endSegment (inclusive line numbers in square brackets at the start of each line).
- Sections must make sense on their own: start at the beginning of a thought or question and end when it is finished. Never start mid-sentence.
- Skip ads, sponsor reads, housekeeping, intros/outros, rambling and repetition.
- If it helps a newcomer, keep a short bit that introduces the guest or topic.
- Rank every section with priority (1 = must keep, higher = more expendable). Lower-priority sections may be dropped to hit the time.
- Aim for the selected sections to total slightly MORE than the target (about 110%) so the editor has room to trim.
- title: a 2–6 word chapter title. reason: one short sentence on why it matters to this listener.
- overview: one or two sentences describing what the cut covers.

TRANSCRIPT (each line is "[line] [start–end] text"):
${transcript}`;

  const result = await model.generateContent(prompt);
  const text = result.response?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  let plan;
  try {
    plan = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new Error('Gemini returned an edit plan that was not valid JSON');
  }
  const clips = fitRanges(segments, plan.sections, targetSec);
  return { clips, overview: plan.overview || '' };
}

async function processCut(cutId, { audioUrl, segments, targetSec, preferences, episodeTitle }) {
  let tmpFile = null;
  try {
    setStage(cutId, 'planning');
    console.log(`[cut ${cutId}] Planning ${Math.round(targetSec / 60)}-min cut with ${CUT_MODEL}…`);
    const { clips, overview } = await planCut({ segments, targetSec, preferences, episodeTitle });

    setStage(cutId, 'downloading');
    tmpFile = await downloadAudio(audioUrl, cutId);

    setStage(cutId, 'rendering');
    const outFile = path.join(CUTS_DIR, `${cutId}.mp3`);
    await renderCut(tmpFile, clips, outFile);

    const duration = clipsDuration(clips);
    db.prepare(`UPDATE cuts SET status = 'completed', stage = 'done', clips = ?, overview = ?, duration = ?, file_path = ?, error = NULL WHERE id = ?`)
      .run(JSON.stringify(clips), overview, duration, outFile, cutId);
    console.log(`[cut ${cutId}] Done: ${clips.length} clips, ${formatTime(duration)}`);
  } catch (err) {
    console.error(`[cut ${cutId}] Failed:`, err.message);
    db.prepare(`UPDATE cuts SET status = 'failed', error = ? WHERE id = ?`).run(err.message || 'Cut failed', cutId);
  } finally {
    if (tmpFile) fs.rm(tmpFile, { force: true }, () => { });
  }
}

// Create (or reuse) a cut of an episode at the requested length.
cutRouter.post('/cut', (req, res) => {
  const { episodeId, audioUrl, episodeTitle, preferences = '', force = false } = req.body || {};
  const minutes = Number(req.body?.targetMinutes);
  if (!episodeId || !audioUrl) return res.status(400).json({ error: 'episodeId and audioUrl required' });
  if (!Number.isFinite(minutes) || minutes < MIN_MINUTES || minutes > MAX_MINUTES) {
    return res.status(400).json({ error: `targetMinutes must be between ${MIN_MINUTES} and ${MAX_MINUTES}` });
  }
  const targetMinutes = Math.round(minutes * 2) / 2; // half-minute steps

  const transcript = db.prepare(`SELECT segments, duration, status FROM transcriptions WHERE episode_id = ?`).get(episodeId);
  if (!transcript || transcript.status !== 'completed') {
    return res.status(409).json({ error: 'Transcribe the episode before cutting it', code: 'needs_transcript' });
  }
  const segments = JSON.parse(transcript.segments || '[]').filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end));
  if (!segments.length) return res.status(422).json({ error: 'Transcript has no timestamped segments' });

  const sourceSec = transcript.duration || segments[segments.length - 1].end;
  const targetSec = targetMinutes * 60;
  if (targetSec >= sourceSec - 30) {
    return res.status(400).json({
      error: `This episode is only ${formatTime(sourceSec)} long — pick a shorter length`,
      code: 'too_long',
    });
  }

  const cutId = cutKey(episodeId, targetMinutes, preferences);
  const existing = db.prepare('SELECT * FROM cuts WHERE id = ?').get(cutId);
  if (existing && !force) {
    if (existing.status === 'completed' && existing.file_path && fs.existsSync(existing.file_path)) {
      return res.json(serialize(existing));
    }
    if (existing.status === 'processing') return res.status(202).json(serialize(existing));
  }
  if (existing) {
    if (existing.file_path) fs.rm(existing.file_path, { force: true }, () => { });
    db.prepare('DELETE FROM cuts WHERE id = ?').run(cutId);
  }

  db.prepare(`INSERT INTO cuts (id, episode_id, episode_title, target_minutes, preferences, status, stage)
              VALUES (?, ?, ?, ?, ?, 'processing', 'queued')`)
    .run(cutId, episodeId, episodeTitle || null, targetMinutes, preferences.trim());

  processCut(cutId, { audioUrl, segments, targetSec, preferences, episodeTitle });
  res.status(202).json(serialize(db.prepare('SELECT * FROM cuts WHERE id = ?').get(cutId)));
});

cutRouter.get('/cuts', (req, res) => {
  const { episodeId } = req.query;
  if (!episodeId) return res.status(400).json({ error: 'episodeId required' });
  const rows = db.prepare(`SELECT * FROM cuts WHERE episode_id = ? ORDER BY created_at DESC`).all(episodeId);
  res.json({ cuts: rows.map(serialize) });
});

cutRouter.get('/cuts/:cutId', (req, res) => {
  const row = db.prepare('SELECT * FROM cuts WHERE id = ?').get(req.params.cutId);
  if (!row) return res.status(404).json({ error: 'Cut not found' });
  res.json(serialize(row));
});

cutRouter.get('/cuts/:cutId/audio', (req, res) => {
  const row = db.prepare('SELECT * FROM cuts WHERE id = ?').get(req.params.cutId);
  if (!row || row.status !== 'completed' || !row.file_path || !fs.existsSync(row.file_path)) {
    return res.status(404).json({ error: 'Cut audio not found' });
  }
  const name = `${(row.episode_title || 'podcast').replace(/[^\w\- ]+/g, '').trim().slice(0, 80) || 'podcast'} - ${row.target_minutes} min cut.mp3`;
  if (req.query.download) res.attachment(name);
  res.type('audio/mpeg');
  res.sendFile(row.file_path); // honours Range requests so the player can seek
});

cutRouter.delete('/cuts/:cutId', (req, res) => {
  const row = db.prepare('SELECT * FROM cuts WHERE id = ?').get(req.params.cutId);
  if (row?.file_path) fs.rm(row.file_path, { force: true }, () => { });
  db.prepare('DELETE FROM cuts WHERE id = ?').run(req.params.cutId);
  res.json({ ok: true });
});
