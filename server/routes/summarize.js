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

summarizeRouter.post('/summarize', async (req, res) => {
  const { episodeId, text, segments, force } = req.body;
  if (!episodeId || !text) {
    return res.status(400).json({ error: 'episodeId and text required' });
  }

  // Check if summary already exists (skip if force regeneration)
  if (!force) {
    const existing = db.prepare('SELECT summary FROM transcriptions WHERE episode_id = ?').get(episodeId);
    if (existing?.summary) {
      return res.json({ summary: existing.summary });
    }
  }

  try {
    // Build timestamped transcript from segments if available
    let transcript;
    if (segments && segments.length > 0) {
      transcript = segments.map(seg => `[${formatTime(seg.start)}] ${seg.text}`).join('\n');
    } else {
      transcript = text.slice(0, 100000);
    }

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

    const started = Date.now();
    const summary = await generateText({ model: MODELS.summary, input: prompt, label: 'summary' });
    recordTiming('summary', (Date.now() - started) / 1000, summaryScale(transcript.length));

    // Cache the summary in the database
    db.prepare('UPDATE transcriptions SET summary = ? WHERE episode_id = ?').run(summary, episodeId);

    console.log(`Summary generated for ${episodeId} (${summary.length} chars)`);
    res.json({ summary });
  } catch (err) {
    console.error('Summarization error:', err);
    res.status(500).json({ error: err.message || 'Summarization failed' });
  }
});
