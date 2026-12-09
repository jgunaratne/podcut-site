import { Router } from 'express';
import { VertexAI } from '@google-cloud/vertexai';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import db from '../db.js';
import { buildIndexedTranscript, fitRanges, clipsDuration, extendClips, formatTime } from '../lib/cutPlanner.js';
import { downloadAudio, renderCut, probeDuration, extractSample, SMOOTH_GAP_SEC } from '../lib/audio.js';
import { CLIP_GAP_SEC } from '../lib/cutPlanner.js';
import { voiceProvider, openVoice, localVoiceStatus } from '../lib/voice.js';
import os from 'os';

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

const transitionModel = vertexAI.getGenerativeModel({
  model: CUT_MODEL,
  generationConfig: {
    temperature: 0.4,
    responseMimeType: 'application/json',
    responseSchema: {
      type: 'OBJECT',
      properties: {
        speakerName: { type: 'STRING' },
        voiceSample: {
          type: 'OBJECT',
          properties: { startSegment: { type: 'INTEGER' }, endSegment: { type: 'INTEGER' } },
          required: ['startSegment', 'endSegment'],
        },
        transitions: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: { before: { type: 'INTEGER' }, text: { type: 'STRING' } },
            required: ['before', 'text'],
          },
        },
      },
      required: ['voiceSample', 'transitions'],
    },
  },
});

const MIN_MINUTES = 1;
const MAX_MINUTES = 600;

const cutKey = (episodeId, minutes, preferences, smooth) =>
  crypto.createHash('sha256')
    .update(`${episodeId}|${minutes}|${(preferences || '').trim().toLowerCase()}${smooth ? '|smooth' : ''}`)
    .digest('hex').slice(0, 16);

const setStage = (id, stage) => db.prepare('UPDATE cuts SET stage = ? WHERE id = ?').run(stage, id);

function serialize(row) {
  if (!row) return null;
  const base = {
    cutId: row.id,
    episodeId: row.episode_id,
    targetMinutes: row.target_minutes,
    preferences: row.preferences || '',
    smooth: !!row.smooth,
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
    warning: row.warning || null,
    clips: JSON.parse(row.clips || '[]'),
    audioUrl: `/api/cuts/${row.id}/audio`,
  };
}

async function planCut({ segments, targetSec, preferences, episodeTitle, reserve = false }) {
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
  // Leave room for spoken transitions so the finished file still lands near the target.
  const clips = fitRanges(segments, plan.sections, targetSec * (reserve ? 0.94 : 1));
  return { clips, overview: plan.overview || '' };
}

const textOf = (segments, from, to) =>
  segments.slice(Math.max(0, from), Math.max(0, to) + 1).map((s) => String(s.text || '').trim()).join(' ');

/**
 * Second pass for smooth cuts: Gemini decides which joins need a spoken bridge, writes it in
 * the host's voice, and points at a clean stretch of the host talking alone to clone from.
 */
async function planTransitions({ segments, clips, episodeTitle }) {
  const joins = clips.slice(1).map((clip, k) => {
    const prev = clips[k];
    const skipped = textOf(segments, prev.endSegment + 1, clip.startSegment - 1);
    return `JOIN before clip ${k + 1} (${formatTime(prev.end)} → ${formatTime(clip.start)}, ${formatTime(clip.start - prev.end)} skipped)
  End of previous clip: "…${textOf(segments, prev.endSegment - 3, prev.endSegment).slice(-400)}"
  Skipped material (excerpt): "${skipped.slice(0, 1200)}${skipped.length > 1200 ? '…' : ''}"
  Start of next clip: "${textOf(segments, clip.startSegment, clip.startSegment + 3).slice(0, 400)}…"`;
  }).join('\n\n');

  const prompt = `You are finishing an edited, shortened version of a podcast episode so it sounds seamless.
The edit keeps ${clips.length} clips from the original; the joins between them are listed below.

EPISODE: ${episodeTitle || 'Untitled'}

TASK 1 — transitions. For each join decide whether a listener would be confused or jolted by the jump.
If so, write ONE short line (6–20 words) for the host to say before the next clip, in the host's own
first-person conversational style (e.g. "Later on, we got into why the chip shortage hit autos first.").
Rules, all mandatory:
- Only signpost what comes next or bridge from what came before. Do NOT add facts, numbers, opinions,
  claims, quotes, jokes or anything not supported by the transcript.
- Never put words in a guest's mouth; the line is said by the host.
- No mention of editing, cutting, AI or "this version".
- If the join already flows naturally, return an empty string for it. Most joins should stay empty;
  only bridge real topic jumps.
Return one entry per join, with "before" set to the clip number after the join.

TASK 2 — voice sample. Pick a contiguous run of transcript lines, 12–40 seconds long, where ONLY the
host is speaking, clearly, with no music, ads, laughter or cross-talk. Prefer a run that is not the
cold open. Return its startSegment and endSegment (inclusive line numbers). Also return the host's
name as speakerName if it is stated.

JOINS:
${joins}

FULL TRANSCRIPT (each line is "[line] [start–end] text"):
${buildIndexedTranscript(segments)}`;

  const result = await transitionModel.generateContent(prompt);
  const text = result.response?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  const plan = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));

  // Clamp the voice sample to 8–45 s of real segments.
  const last = segments.length - 1;
  let a = Math.max(0, Math.min(last, Number(plan.voiceSample?.startSegment) || 0));
  let b = Math.max(a, Math.min(last, Number(plan.voiceSample?.endSegment) || a));
  while (b > a && segments[b].end - segments[a].start > 45) b--;
  while (b < last && segments[b].end - segments[a].start < 8) b++;

  const lines = new Map();
  for (const t of plan.transitions || []) {
    const i = Number(t.before);
    const line = String(t.text || '').trim();
    if (i >= 1 && i < clips.length && line && line.split(/\s+/).length <= 30) lines.set(i, line);
  }
  return {
    lines,
    speakerName: plan.speakerName || '',
    sample: { start: segments[a].start, end: segments[b].end, text: textOf(segments, a, b) },
  };
}

async function processCut(cutId, { audioUrl, segments, targetSec, preferences, episodeTitle, smooth }) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `podcut-${cutId}-`));
  let warning = null;
  try {
    setStage(cutId, 'planning');
    console.log(`[cut ${cutId}] Planning ${Math.round(targetSec / 60)}-min cut with ${CUT_MODEL}${smooth ? ' (smooth)' : ''}…`);
    const planned = await planCut({ segments, targetSec, preferences, episodeTitle, reserve: smooth });
    let { clips } = planned;
    const { overview } = planned;

    setStage(cutId, 'downloading');
    const sourceFile = await downloadAudio(audioUrl, cutId);
    fs.renameSync(sourceFile, path.join(workDir, path.basename(sourceFile)));
    const episodeFile = path.join(workDir, path.basename(sourceFile));

    // Spoken bridges (optional)
    const bridges = new Map(); // clip index → { text, file, duration }
    if (smooth && clips.length > 1) {
      try {
        setStage(cutId, 'transitions');
        const t = await planTransitions({ segments, clips, episodeTitle });
        if (t.lines.size) {
          setStage(cutId, 'voice');
          const provider = voiceProvider();
          const sampleFile = await extractSample(episodeFile, t.sample.start, t.sample.end, path.join(workDir, 'voice-sample.wav'));
          const voice = await openVoice({ provider, sampleFile, sampleText: t.sample.text, label: cutId });
          try {
            for (const [i, line] of t.lines) {
              const prev = clips[i - 1];
              const next = clips[i];
              const file = await voice.speak(line, path.join(workDir, `bridge-${i}`), {
                previousText: textOf(segments, prev.endSegment - 2, prev.endSegment).slice(-300),
                nextText: textOf(segments, next.startSegment, next.startSegment + 2).slice(0, 300),
              });
              bridges.set(i, { text: line, file, duration: await probeDuration(file) });
            }
          } finally {
            await voice.close();
          }
          console.log(`[cut ${cutId}] ${bridges.size} voice transitions via ${provider}`);
        }
      } catch (err) {
        console.error(`[cut ${cutId}] Transitions skipped:`, err.message);
        warning = `Spoken transitions were skipped (${err.message}). Audio joins are still smoothed.`;
        bridges.clear();
      }
    }

    const gap = smooth ? SMOOTH_GAP_SEC : CLIP_GAP_SEC;
    if (smooth) {
      // Spend whatever the transitions didn't use of the reserved time on more of the episode.
      const used = clips.reduce((sum, c) => sum + (c.end - c.start), 0) + (clips.length - 1) * gap
        + [...bridges.values()].reduce((sum, b) => sum + b.duration + gap, 0);
      if (used < targetSec) clips = extendClips(segments, clips, targetSec - used);
    }

    // Assemble the timeline: clips with any bridges in front of them.
    const items = [];
    const timeline = [];
    let t = 0;
    clips.forEach((clip, i) => {
      const bridge = bridges.get(i);
      if (bridge) {
        items.push({ file: bridge.file, duration: bridge.duration });
        timeline.push({ type: 'bridge', text: bridge.text, outStart: Number(t.toFixed(2)), duration: bridge.duration });
        t += bridge.duration + gap;
      }
      items.push({ file: episodeFile, start: clip.start, end: clip.end });
      timeline.push({ ...clip, type: 'clip', outStart: Number(t.toFixed(2)) });
      t += clip.end - clip.start + (i < clips.length - 1 ? gap : 0);
    });

    setStage(cutId, 'rendering');
    const outFile = path.join(CUTS_DIR, `${cutId}.mp3`);
    await renderCut(episodeFile, items, outFile, {
      smooth,
      comment: bridges.size ? 'Edited by PodCut. Contains AI-generated voice transitions.' : 'Edited by PodCut.',
    });
    const duration = await probeDuration(outFile).catch(() => t);

    db.prepare(`UPDATE cuts SET status = 'completed', stage = 'done', clips = ?, overview = ?, duration = ?, file_path = ?, warning = ?, error = NULL WHERE id = ?`)
      .run(JSON.stringify(timeline), overview, duration, outFile, warning, cutId);
    console.log(`[cut ${cutId}] Done: ${clips.length} clips, ${bridges.size} transitions, ${formatTime(duration)}`);
  } catch (err) {
    console.error(`[cut ${cutId}] Failed:`, err.message);
    db.prepare(`UPDATE cuts SET status = 'failed', error = ? WHERE id = ?`).run(err.message || 'Cut failed', cutId);
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => { });
  }
}

// What the cut UI can offer on this server.
cutRouter.get('/cut/options', async (req, res) => {
  const provider = voiceProvider();
  let available = !!provider;
  let detail = null;
  if (provider === 'local') {
    const st = await localVoiceStatus();
    available = !!st.ready;
    detail = st.ready ? `${st.active} on your voice server`
      : !st.reachable ? 'The voice server is unreachable'
      : st.active ? `Local model ${st.active} is still loading`
      : 'No local voice model is active';
  } else if (provider === 'elevenlabs') {
    detail = 'ElevenLabs';
  }
  res.json({ smoothTransitions: { available, provider, detail } });
});

// Create (or reuse) a cut of an episode at the requested length.
cutRouter.post('/cut', (req, res) => {
  const { episodeId, audioUrl, episodeTitle, preferences = '', force = false } = req.body || {};
  const smooth = !!req.body?.smooth;
  if (smooth && !voiceProvider()) {
    return res.status(400).json({ error: 'Smooth transitions need a voice provider: set VOICE_CLONE_SERVER or ELEVENLABS_API_KEY', code: 'no_voice' });
  }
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

  const cutId = cutKey(episodeId, targetMinutes, preferences, smooth);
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

  db.prepare(`INSERT INTO cuts (id, episode_id, episode_title, target_minutes, preferences, smooth, status, stage)
              VALUES (?, ?, ?, ?, ?, ?, 'processing', 'queued')`)
    .run(cutId, episodeId, episodeTitle || null, targetMinutes, preferences.trim(), smooth ? 1 : 0);

  processCut(cutId, { audioUrl, segments, targetSec, preferences, episodeTitle, smooth });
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
