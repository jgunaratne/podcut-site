import { Router } from 'express';
import { MODELS, generateText } from '../lib/gemini.js';
import db from '../db.js';
import { estimate, recordTiming } from '../lib/estimates.js';

const summaryScale = (chars) => Math.max(0.1, Math.min(100000, chars) / 10000);

export const summarizeRouter = Router();

const formatTime = (seconds) => {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
};

// How long a summary of this many transcript characters is expected to take.
summarizeRouter.get('/summarize/estimate', (req, res) => {
  res.json({ etaSec: Math.round(estimate('summary', summaryScale(Number(req.query.chars) || 50000))) });
});

// Summaries in progress (and recent failures), so a reloaded page can pick them back up.
const jobs = new Map(); // episodeId → { status: 'processing' | 'failed', startedAt, etaSec, error }

function jobView(episodeId) {
  const job = jobs.get(episodeId);
  if (job) return { ...job, elapsedSec: Math.round((Date.now() - job.startedAt) / 1000) };
  const row = db.prepare('SELECT summary FROM transcriptions WHERE episode_id = ?').get(episodeId);
  return row?.summary ? { status: 'completed', summary: row.summary } : { status: 'none' };
}

async function runSummary(episodeId, transcript) {
  const prompt = `You are a podcast summarizer. Given the following timestamped podcast transcript, provide a clear, well-structured summary.

Include:
- A brief overview (2-3 sentences)
- Key topics discussed (as bullet points with timecodes in [M:SS] format referencing when each topic is discussed)
- Notable quotes or insights with their timecodes
- Key takeaways

IMPORTANT: Include timecodes in [M:SS] format in your bullet points to reference when topics are discussed. Use the timestamps from the transcript. For example: "- [2:15] Discussion about machine learning techniques"

Keep the summary concise but informative. Use markdown formatting.

TIMESTAMPED TRANSCRIPT:
${transcript.slice(0, 100000)}`;

  console.log(`Summarizing episode ${episodeId} (${transcript.length} chars)...`);
  try {
    const started = Date.now();
    const summary = await generateText({ model: MODELS.summary, input: prompt, label: 'summary' });
    recordTiming('summary', (Date.now() - started) / 1000, summaryScale(transcript.length));
    db.prepare('UPDATE transcriptions SET summary = ? WHERE episode_id = ?').run(summary, episodeId);
    jobs.delete(episodeId);
    console.log(`Summary generated for ${episodeId} (${summary.length} chars)`);
  } catch (err) {
    console.error('Summarization error:', err);
    jobs.set(episodeId, { status: 'failed', error: err.message || 'Summarization failed', startedAt: jobs.get(episodeId)?.startedAt || Date.now() });
  }
}

// Start a summary in the background (202), or return the cached one. Poll GET /summary/:episodeId.
summarizeRouter.post('/summarize', (req, res) => {
  const { episodeId, force } = req.body;
  if (!episodeId) return res.status(400).json({ error: 'episodeId required' });

  if (jobs.get(episodeId)?.status === 'processing') return res.status(202).json(jobView(episodeId));
  const row = db.prepare('SELECT text, segments, summary FROM transcriptions WHERE episode_id = ?').get(episodeId);
  if (!force && row?.summary) return res.json({ status: 'completed', summary: row.summary });

  // Build a timestamped transcript from the saved segments (or what the client sent).
  const segments = row?.segments ? JSON.parse(row.segments) : req.body.segments;
  const text = row?.text || req.body.text;
  if (!text && !segments?.length) return res.status(400).json({ error: 'No transcript to summarize' });
  const transcript = segments?.length
    ? segments.map((seg) => `[${formatTime(seg.start)}] ${seg.text}`).join('\n')
    : text.slice(0, 100000);

  jobs.set(episodeId, {
    status: 'processing',
    startedAt: Date.now(),
    etaSec: Math.round(estimate('summary', summaryScale(transcript.length))),
  });
  runSummary(episodeId, transcript);
  res.status(202).json(jobView(episodeId));
});

summarizeRouter.get('/summary/:episodeId', (req, res) => {
  res.json(jobView(req.params.episodeId));
});
