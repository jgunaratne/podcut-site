import { Router } from 'express';
import { MODELS, generateJSON } from '../lib/gemini.js';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import db from '../db.js';
import { buildIndexedTranscript, fitRanges, clipsDuration, extendClips, adSegments, formatTime } from '../lib/cutPlanner.js';
import { cachedAudioPath, keepAudio } from '../lib/audioCache.js';
import { downloadAudio, renderCut, snapClipsToPauses, VOICE_TAIL_SEC, probeDuration, extractSample, measureLoudness, SMOOTH_GAP_SEC } from '../lib/audio.js';
import { CLIP_GAP_SEC } from '../lib/cutPlanner.js';
import { openVoice, resolveVoice } from '../lib/voice.js';
import os from 'os';
import { estimate, recordTiming, progressShape } from '../lib/estimates.js';
import { startTranscriptionJob, waitForTranscription } from './transcribe.js';

export const cutRouter = Router();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CUTS_DIR = path.join(__dirname, '..', 'data', 'cuts');
fs.mkdirSync(CUTS_DIR, { recursive: true });

const CUT_MODEL = MODELS.cut;
const CUT_LOCATION = process.env.VERTEX_CUT_LOCATION || process.env.VERTEX_LOCATION;

const PLAN_SCHEMA = {
  type: 'OBJECT',
  properties: {
    adBreaks: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          startSegment: { type: 'INTEGER' },
          endSegment: { type: 'INTEGER' },
          kind: { type: 'STRING' },
        },
        required: ['startSegment', 'endSegment'],
      },
    },
    arc: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          beat: { type: 'STRING' },
          idea: { type: 'STRING' },
          importance: { type: 'INTEGER' },
        },
        required: ['beat', 'idea', 'importance'],
      },
    },
    overview: { type: 'STRING' },
    sections: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          arcIndex: { type: 'INTEGER' },
          startSegment: { type: 'INTEGER' },
          endSegment: { type: 'INTEGER' },
          priority: { type: 'INTEGER' },
          title: { type: 'STRING' },
          reason: { type: 'STRING' },
        },
        required: ['arcIndex', 'startSegment', 'endSegment', 'priority', 'title'],
      },
    },
  },
  required: ['adBreaks', 'arc', 'sections'],
  // Map the ads, then outline the arc, before choosing passages, so the choices avoid the one and follow the other.
  propertyOrdering: ['adBreaks', 'arc', 'overview', 'sections'],
};

const SPEAKER_SCHEMA = {
  type: 'OBJECT',
  properties: {
    mainSpeaker: { type: 'STRING' },
    mainSpeakerRole: { type: 'STRING', enum: ['host', 'most_talkative'] },
    mainSpeakerLabel: { type: 'STRING' },
    otherNamesForMainSpeaker: { type: 'ARRAY', items: { type: 'STRING' } },
    voiceSamples: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { startSegment: { type: 'INTEGER' }, endSegment: { type: 'INTEGER' } },
        required: ['startSegment', 'endSegment'],
      },
    },
  },
  required: ['mainSpeaker', 'voiceSamples'],
  propertyOrdering: ['mainSpeaker', 'mainSpeakerRole', 'mainSpeakerLabel', 'otherNamesForMainSpeaker', 'voiceSamples'],
};

const JOINS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    transitions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { before: { type: 'INTEGER' }, text: { type: 'STRING' } },
        required: ['before', 'text'],
      },
    },
  },
  required: ['transitions'],
};

const MIN_MINUTES = 1;
const MAX_MINUTES = 600;

const cutKey = (episodeId, minutes, preferences, smooth, engine) =>
  crypto.createHash('sha256')
    .update(`${episodeId}|${minutes}|${(preferences || '').trim().toLowerCase()}${smooth ? `|smooth${engine ? `|${engine}` : ''}` : ''}`)
    .digest('hex').slice(0, 16);

// Live progress for running cuts: which stage, when it started, and the estimated length of each
// stage still to come, so the UI can show time left. Finished stages are timed for next time.
const progress = new Map(); // cutId → { startedAt, stage, stageStartedAt, plan: { stage: { kind, scale, sec } } }

function startProgress(cutId, plan) {
  progress.set(cutId, { startedAt: Date.now(), stage: null, stageStartedAt: Date.now(), plan });
}

/** Re-estimate a stage once its size is known (e.g. the number of voice lines). */
function replan(cutId, stage, kind, scale) {
  const p = progress.get(cutId);
  if (!p) return;
  if (kind && scale > 0) p.plan[stage] = { kind, scale, sec: estimate(kind, scale) };
  else delete p.plan[stage];
}

function finishStage(p) {
  const step = p?.stage && p.plan[p.stage];
  if (step) recordTiming(step.kind, (Date.now() - p.stageStartedAt) / 1000, step.scale);
}

const setStage = (id, stage) => {
  db.prepare('UPDATE cuts SET stage = ? WHERE id = ?').run(stage, id);
  const p = progress.get(id);
  if (!p) return;
  finishStage(p);
  if (stage === 'done') { progress.delete(id); return; }
  p.stage = stage;
  p.stageStartedAt = Date.now();
};

function progressView(id) {
  const p = progress.get(id);
  if (!p) return null;
  const stages = Object.keys(p.plan);
  const here = stages.indexOf(p.stage);
  const inStage = (Date.now() - p.stageStartedAt) / 1000;
  let eta = 0;
  stages.forEach((name, k) => {
    if (k < here) return;
    const sec = p.plan[name].sec;
    // A stage running over its estimate is assumed to be nearly done rather than going negative.
    eta += k === here ? Math.max(sec * 0.1, sec - inStage) : sec;
  });
  return progressShape((Date.now() - p.startedAt) / 1000, eta);
}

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
  if (row.status === 'processing') base.progress = progressView(row.id);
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
  const prompt = `You are an expert podcast editor making a condensed version of this episode: about ${formatTime(targetSec)} (${Math.round(targetSec / 60)} minutes) of audio, from an original length of ${formatTime(sourceSec)}.

The condensed version must follow the SAME ARC as the full episode, in the same order, and leave the listener with the same ideas — as if they had heard the whole thing, only shorter. It is not a highlight reel.

EPISODE: ${episodeTitle || 'Untitled'}

LISTENER PREFERENCES:
${preferences?.trim() || 'None — represent the episode faithfully.'}
(Preferences change emphasis — give those parts more time — but the arc stays intact from start to finish.)

STEP 0 — ads. Before anything else, list every stretch of the transcript that is not part of the episode's content, as adBreaks
(inclusive startSegment/endSegment line numbers, plus kind). That means: sponsor reads and ads (including ones the host reads in their
own voice and ones that blend into the conversation, e.g. "speaking of sleep, I've been using…"), mid-roll ad breaks and the lines
leading into and out of them ("we'll be right back", "and we're back"), promo codes, URLs and offers, promos for other shows or the
network, Patreon / membership / merch / newsletter / "subscribe and rate us" asks, live-tour and event plugs, and housekeeping.
Mark the whole stretch from the first line of the read to the last, not just the line with the URL or code. Return [] if there are none.
None of these lines may appear in any section below.

STEP 1 — arc. Outline the episode as an ordered list of beats from beginning to end: the setup (who, what problem or question),
each main idea, turning point or argument as it develops, and the resolution / conclusions / takeaways. Typically 5–12 beats.
For each: beat (2–6 words), idea (one sentence stating the point the listener should come away with), importance (1 = central to the
episode, 2 = supporting, 3 = minor). Leave out ads, sponsor reads and housekeeping.

STEP 2 — sections. For every beat, choose the passage(s) that convey its idea most clearly and concisely in the speakers' own words.
- Every beat with importance 1 or 2 must get at least one section; mark the single best section for each beat priority 1.
  Extra sections that add depth get priority 2 (supporting) or 3 (nice to have).
- Budget time by importance: central beats get more, minor beats a brief moment or nothing.
- The priority-1 sections together should take about 75–85% of the target; all sections together about 105% of it.
- Prefer a tight passage where an idea is stated and explained over a long meandering one. Cut repetition, tangents and filler
  between the essential parts — a beat can use two short sections instead of one long one.
- Keep the conclusion: the final beat's resolution or takeaway must be in the cut.
- Each section is a contiguous run of transcript lines (startSegment/endSegment are the inclusive line numbers in square brackets).
  It must start at the beginning of a thought or question and end when it is finished — never mid-sentence.
- A section must never include or touch an ad break from STEP 0. If an idea is split by an ad, use two sections, one each side.
- arcIndex: the index (0-based) of the beat in your arc that the section belongs to.
- title: a 2–6 word chapter title. reason: one short sentence saying which idea it carries.
- overview: one or two sentences summarising the episode's arc as the condensed version tells it.

TRANSCRIPT (each line is "[line] [start–end] text"):
${transcript}`;

  const plan = await generateJSON({
    model: CUT_MODEL, location: CUT_LOCATION, label: 'cut plan',
    input: prompt, schema: PLAN_SCHEMA, config: { temperature: 0.3 },
  });
  // Ad lines (Gemini's map plus keyword matches) can't be picked, kept inside a pick, or grown into.
  const blocked = adSegments(segments, plan.adBreaks);
  // Leave room for spoken transitions so the finished file still lands near the target.
  const clips = fitRanges(segments, plan.sections, targetSec * (reserve ? 0.94 : 1), { blocked });
  return { clips, overview: plan.overview || '', blocked, adBreaks: (plan.adBreaks || []).length };
}

const textOf = (segments, from, to) =>
  segments.slice(Math.max(0, from), Math.max(0, to) + 1).map((s) => String(s.text || '').trim()).join(' ');

/** Like textOf, but marks who is talking whenever the transcript's speaker label changes. */
function spokenText(segments, from, to) {
  let last = null;
  return segments.slice(Math.max(0, from), Math.max(0, to) + 1).map((s) => {
    const label = s.speaker && s.speaker !== last ? `[${s.speaker}] ` : '';
    last = s.speaker || last;
    return label + String(s.text || '').trim();
  }).join(' ');
}

const FIRST_PERSON = new Set(['i', "i'm", "i've", "i'd", "i'll", 'me', 'my', 'mine', 'myself',
  'we', "we're", "we've", "we'd", "we'll", 'us', 'our', 'ours', 'ourselves', "let's"]);

/** True if a line talks as "I"/"we". (Capitalised "US" is left alone: that's the country.) */
function speaksAsSelf(line) {
  return line.replace(/[\u2018\u2019]/g, "'").split(/[^A-Za-z']+/).some((w) => w !== 'US' && FIRST_PERSON.has(w.toLowerCase()));
}

/**
 * For smooth cuts: who the transition lines are read by, and clean stretches of them talking alone
 * for the voice to be based on. Needs only the transcript, so it runs alongside planning.
 */
export async function pickSpeaker({ segments, episodeTitle, podcastTitle, podcastAuthor }) {
  const hasLabels = segments.some((seg) => seg.speaker);
  const prompt = `You are preparing an edited, shortened version of a podcast episode. Short linking lines will be
read between its clips in a cloned voice; choose whose voice, and where to sample it.

PODCAST: ${podcastTitle || 'Unknown'}${podcastAuthor ? ` (by ${podcastAuthor})` : ''}
EPISODE: ${episodeTitle || 'Untitled'}

TASK 1 — whose voice. The linking lines are read in the voice of the show's HOST whenever there is one:
the person who presents the show — opens it, introduces themselves and the guests, asks the questions,
reads the ads. The podcast's author often names them. With co-hosts, choose the lead host (the one who
opens the episode). Set mainSpeakerRole to "host".
Only if the episode has no identifiable host (e.g. a speech, or a recording with no presenter), choose
the person who speaks the most and set mainSpeakerRole to "most_talkative".
Return their name as mainSpeaker ("" if never stated), the speaker label the transcript uses for them
(e.g. "Speaker 1", "" if the transcript has no labels) as mainSpeakerLabel, and any other ways they are
referred to (first name, nickname, "the host") in otherNamesForMainSpeaker. The person chosen here is
called the MAIN SPEAKER below.

TASK 2 — voice samples. Give up to three candidate runs of transcript lines, best first, each 8–15 seconds
long, where ONLY the main speaker is talking — clearly, in a normal speaking voice, with no music, ads,
laughter, other voices or cross-talk. Every line in a run must carry the main speaker's label. Prefer runs
from the body of the episode over the cold open (which may be a clip of a guest). Return startSegment and
endSegment (inclusive line numbers) for each.

FULL TRANSCRIPT (each line is "[line] [start–end] ${hasLabels ? 'Speaker: ' : ''}text"):
${buildIndexedTranscript(segments, undefined, { speakers: hasLabels })}`;

  const plan = await generateJSON({
    model: CUT_MODEL, location: CUT_LOCATION, label: 'cut speaker',
    input: prompt, schema: SPEAKER_SCHEMA, config: { temperature: 0.2 },
  });

  // Clamp each candidate voice sample to 6–15 s of real segments.
  const last = segments.length - 1;
  // Prefer samples in which every line is labelled as the chosen speaker. Only a preference: labels
  // come from separately transcribed chunks, so "Speaker 1" isn't always the same person throughout.
  const label = String(plan.mainSpeakerLabel || '').trim();
  const isTheirs = (a, b) => !label || !hasLabels || segments.slice(a, b + 1).every((seg) => !seg.speaker || seg.speaker === label);
  const candidates = (plan.voiceSamples || []).slice(0, 3).map((v) => {
    let a = Math.max(0, Math.min(last, Number(v?.startSegment) || 0));
    let b = Math.max(a, Math.min(last, Number(v?.endSegment) || a));
    // Voice cloners work best on 3–15 s of clean speech; whole lines keep the reference text exact.
    while (b > a && segments[b].end - segments[a].start > 15) b--;
    while (b < last && segments[b].end - segments[a].start < 6 && segments[b + 1].end - segments[a].start <= 15) b++;
    return { start: segments[a].start, end: segments[b].end, text: textOf(segments, a, b), theirs: isTheirs(a, b) };
  });
  const samples = [...candidates.filter((c) => c.theirs), ...candidates.filter((c) => !c.theirs)];
  if (!samples.length) throw new Error('Gemini did not pick a voice sample');

  const otherNames = (plan.otherNamesForMainSpeaker || []).map((n) => String(n || '').trim()).filter(Boolean);
  const names = [plan.mainSpeaker, ...otherNames]
    .flatMap((n) => String(n || '').split(/\s+/))
    .map((w) => w.replace(/[^\p{L}'-]/gu, '').toLowerCase())
    .filter((w) => w.length > 2 && !NOT_NAMES.has(w));
  return { mainSpeaker: plan.mainSpeaker || '', role: plan.mainSpeakerRole || 'host', label, otherNames, names, samples };
}

/**
 * Second pass for smooth cuts, once the clips are chosen: decide which joins need a spoken bridge
 * and write each as a short, natural segue in a neutral third person. Sees only the text around
 * each join, so a fast model handles it; every line is then fact-checked against the transcript.
 */
export async function writeTransitions({ segments, clips, speaker, overview, episodeTitle, podcastTitle, podcastAuthor }) {
  const joins = clips.slice(1).map((clip, k) => {
    const prev = clips[k];
    const skipped = textOf(segments, prev.endSegment + 1, clip.startSegment - 1);
    return `JOIN before clip ${k + 1} (${formatTime(clip.start - prev.end)} of the original skipped)
  Previous clip (${prev.title || 'untitled'}) ends: "…${spokenText(segments, prev.endSegment - 3, prev.endSegment).slice(-500)}"
  Skipped (excerpt): "${skipped.slice(0, 1200)}${skipped.length > 1200 ? '…' : ''}"
  Next clip (${clip.title || 'untitled'}) begins: "${spokenText(segments, clip.startSegment, clip.startSegment + 4).slice(0, 600)}…"`;
  }).join('\n\n');

  // A narrator in every gap makes the edit sound like a summary; keep the voice for the real jumps.
  const maxLines = Math.max(1, Math.round((clips.length - 1) / 3));
  const who = speaker.mainSpeaker
    ? `${speaker.mainSpeaker}${speaker.otherNames.length ? ` (also called ${speaker.otherNames.join(', ')})` : ''}`
    : 'the show\'s host';
  const prompt = `You are the editor of a shortened version of a podcast episode. It plays ${clips.length} clips of the original
back to back. Where the jump between two clips would leave a listener lost, a short spoken line plays in the gap,
read in the voice of ${who} — the MAIN SPEAKER${speaker.label ? `, labelled [${speaker.label}] in the excerpts` : ''}. Write those
lines so the edit sounds like one continuous show: the way a good radio host carries a listener from one moment
to the next, not the way a table of contents lists chapters.

PODCAST: ${podcastTitle || 'Unknown'}${podcastAuthor ? ` (by ${podcastAuthor})` : ''}
EPISODE: ${episodeTitle || 'Untitled'}
${overview ? `WHAT THE EDIT COVERS: ${overview}\n` : ''}
WHAT A GOOD LINE SOUNDS LIKE
- A complete sentence someone would actually say out loud — never a heading or caption.
  Caption (wrong): "A medical emergency involving their newborn son."
  Spoken (right): "Then their son arrived, and he needed surgery." (only if the next clip says so)
- It hands off into the next clip's first words, so they make sense straight away: if a different person starts
  talking, say who it is; if the clip opens with "he", "that" or "so", give what it refers to. It can lean on what
  was just heard ("That was before Maya ever went back to school.") so the listener feels the thread continue.
- Plain and conversational: everyday words, contractions, first names once someone has been introduced.
  No academic, press-release or caption wording: not "the broader economic and human toll", "remains a critical
  focus", "provided a platform", and none of the caption verbs "shares", "discusses", "explains", "talks about",
  "reflects on", "weighs in on", "opens up about".
- 6–18 words.
- Read all your lines in order, as a listener hears them, before answering: no two may begin the same way, and
  stock signposts — "Next", "Up next", "First", "First up", "Finally", "Later", "Turning to", "Shifting to",
  "Moving on", "Looking ahead", "In a follow-up" — may appear at most once in the whole edit.
  Wrong: "Next, Maya on food." / "Next, Dev on his accounts." / "Next, their plans."
  Right: "Food is where Maya's caution shows most." / "Dev's own habits go back to childhood." / "So what happens over the next five years?"
  (each only if the next clip itself says it)
  Vary the shape too: a question now and then works well, but don't make every line one.

STRICT LIMITS — the line is heard in a real person's voice:
- Never mention the main speaker in any way — not by name, not as "the host", not as he/she — and never use
  first-person words (I, me, my, we, us, our, let's).
- State nothing the excerpts don't: no facts, opinions, claims, quotes or jokes of your own. No numbers, amounts,
  dates or time spans unless the next clip says them word for word. A question that the next clip goes on to
  answer is a good way to stay accurate.
- Never put words in anyone's mouth or paraphrase them as if quoting — no "X says…", "X admits…", "according to X".
- No mention of editing, cutting, AI or "this version".
- If the join already flows — the next clip carries on the same thread, or its own opening sets itself up —
  return "" for it. Write AT MOST ${maxLines} line${maxLines === 1 ? '' : 's'} in total, for the joins where a listener
  would be most lost; every other join gets "".
Return one entry per join, with "before" set to the clip number after the join.

JOINS:
${joins}`;

  const plan = await generateJSON({
    model: MODELS.joins, label: 'cut transitions',
    input: prompt, schema: JOINS_SCHEMA, config: { temperature: 0.6 },
  });

  // Lines play in the main speaker's voice, so they must not mention that person or say "I"/"we".
  const mentionsMain = (line) => {
    const words = line.toLowerCase().replace(/[‘’]/g, "'").split(/[^\p{L}'-]+/u).map((w) => w.replace(/'s$/, ''));
    return words.some((w) => speaker.names.includes(w)) || /\bthe (host|hosts|presenter|interviewer)\b/i.test(line);
  };

  const lines = new Map();
  for (const t of plan.transitions || []) {
    const i = Number(t.before);
    const line = String(t.text || '').trim();
    if (!(i >= 1 && i < clips.length && line && line.split(/\s+/).length <= 30)) continue;
    if (speaksAsSelf(line) || mentionsMain(line)) {
      console.warn(`Dropping transition that refers to the speaker: "${line}"`);
      continue;
    }
    lines.set(i, line);
  }
  // Over budget anyway: keep the lines at the biggest jumps in the original.
  if (lines.size > maxLines) {
    const jump = (i) => clips[i].start - clips[i - 1].end;
    const keep = new Set([...lines.keys()].sort((a, b) => jump(b) - jump(a)).slice(0, maxLines));
    for (const i of [...lines.keys()]) if (!keep.has(i)) lines.delete(i);
  }
  await dropUnsupported(lines, segments, clips);
  return lines;
}


const FACT_CHECK_SCHEMA = {
  type: 'OBJECT',
  properties: {
    results: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { before: { type: 'INTEGER' }, supported: { type: 'BOOLEAN' }, problem: { type: 'STRING' } },
        required: ['before', 'supported'],
      },
    },
  },
  required: ['results'],
};

/**
 * A bridge is heard in a real person's voice, so it must not state anything untrue. Check every
 * line against the transcript around its join and drop any with an unsupported claim.
 */
async function dropUnsupported(lines, segments, clips) {
  if (!lines.size) return;
  const items = [...lines].map(([i, line]) => {
    const prev = clips[i - 1];
    const next = clips[i];
    return `LINE before clip ${i}: "${line}"
  End of previous clip: "${textOf(segments, prev.endSegment - 4, prev.endSegment).slice(-600)}"
  Skipped between them: "${textOf(segments, prev.endSegment + 1, next.startSegment - 1).slice(0, 3000)}"
  Next clip: "${textOf(segments, next.startSegment, Math.min(next.endSegment, next.startSegment + 30)).slice(0, 3000)}"`;
  }).join('\n\n');
  try {
    const { results = [] } = await generateJSON({
      model: CUT_MODEL, location: CUT_LOCATION, label: 'transition fact check',
      schema: FACT_CHECK_SCHEMA,
      config: { temperature: 0 },
      input: `Each LINE below is a short spoken link between two clips of a podcast. For each, decide whether
everything it states — names, events, numbers, amounts, dates, time spans, who did or said what — is
directly supported by the transcript excerpts given with it. A line that only names the upcoming topic is
supported. Anything not clearly supported, or contradicted, makes it unsupported; say what in "problem".

${items}`,
    });
    for (const r of results) {
      if (r.supported === false && lines.has(r.before)) {
        console.warn(`Dropping unsupported transition before clip ${r.before}: "${lines.get(r.before)}" (${r.problem || 'unsupported'})`);
        lines.delete(r.before);
      }
    }
  } catch (err) {
    // If the check itself fails, don't risk unverified claims in a real voice.
    console.warn(`Transition fact check failed (${err.message}); dropping spoken transitions`);
    lines.clear();
  }
}

// Words that can appear in "otherNamesForMainSpeaker" ("the host", "Dr. …") but aren't names.
const NOT_NAMES = new Set(['the', 'host', 'hosts', 'co-host', 'cohost', 'presenter', 'interviewer', 'narrator',
  'and', 'mr', 'mrs', 'ms', 'dr', 'show', 'podcast', 'his', 'her', 'their']);

const SAMPLE_CHECK_SCHEMA = {
  type: 'OBJECT',
  properties: {
    clips: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          clip: { type: 'INTEGER' },
          speakers: { type: 'INTEGER' },
          music: { type: 'BOOLEAN' },
          clean: { type: 'BOOLEAN' },
          voiceGroup: { type: 'INTEGER' },
        },
        required: ['clip', 'speakers', 'music', 'clean', 'voiceGroup'],
      },
    },
  },
  required: ['clips'],
};

/**
 * Choose the voice sample. All candidates are checked in one go: each must be one person talking
 * clearly with no music (the clone copies whatever is in the sample), and clips are grouped by
 * voice so that a clip of someone else — a guest in the cold open, a mislabelled line — is
 * outvoted by the others. Falls back to the first candidate if the check can't run.
 */
async function pickVoiceSample(episodeFile, samples, workDir, who) {
  const files = [];
  for (const [k, sample] of samples.entries()) {
    files.push({ ...sample, file: await extractSample(episodeFile, sample.start, sample.end, path.join(workDir, `voice-sample-${k}.wav`)) });
  }
  if (files.length === 0) throw new Error('No voice sample');
  try {
    const input = [];
    files.forEach((f, k) => {
      input.push({ text: `Clip ${k + 1}:` });
      input.push({ inlineData: { mimeType: 'audio/wav', data: fs.readFileSync(f.file).toString('base64') } });
    });
    input.push({ text: `These clips should all be ${who || 'the same person'}. For each clip: how many different people speak, is there music, and clean = exactly one person speaks throughout, clearly, with no music, laughter or other voices. Then give each clip a voiceGroup number so that clips spoken by the same person share a number (start at 1).` });
    const { clips = [] } = await generateJSON({
      model: MODELS.check,
      label: 'voice sample check',
      schema: SAMPLE_CHECK_SCHEMA,
      config: { temperature: 0, thinkingConfig: { thinkingBudget: 0 } },
      input,
    });
    const ok = (c) => c && c.clean && c.speakers === 1 && !c.music;
    // The voice most of the clean clips share is taken to be the right person.
    const votes = {};
    for (const c of clips) if (ok(c)) votes[c.voiceGroup] = (votes[c.voiceGroup] || 0) + 1;
    const best = Object.entries(votes).sort((x, y) => y[1] - x[1])[0]?.[0];
    for (const [k, f] of files.entries()) {
      const c = clips.find((x) => x.clip === k + 1);
      if (ok(c) && String(c.voiceGroup) === best) return f;
      if (c) console.warn(`Voice sample ${k + 1} not used (${c.speakers} speaker(s)${c.music ? ', music' : ''}${ok(c) ? ', different voice from the others' : ''})`);
    }
  } catch (err) {
    console.warn(`Voice sample check failed: ${err.message}`);
  }
  return files[0];
}

/**
 * The audio to cut from, plus segments whose timestamps match it.
 *
 * Podcast hosts insert ads dynamically, so every download can carry different ads of different
 * lengths. Cutting a fresh download with an older transcript's timestamps lands clips in the
 * middle of the new ads. So: use the exact copy that was transcribed; if it's gone, download one
 * and, if its length differs from the transcript, transcribe that copy before cutting.
 */
async function audioForCut(cutId, { episodeId, audioUrl, episodeTitle, segments, transcriptSec, workDir }) {
  const cached = cachedAudioPath(episodeId);
  if (cached) return { file: cached, segments };

  const downloaded = await downloadAudio(audioUrl, cutId);
  const file = path.join(workDir, path.basename(downloaded));
  fs.renameSync(downloaded, file);
  const freshSec = await probeDuration(file);
  const expected = transcriptSec || segments.at(-1).end;
  if (Math.abs(freshSec - expected) <= 2) {
    // Same length as the transcribed copy: keep it so the next cut doesn't download again.
    try { return { file: keepAudio(episodeId, file), segments }; } catch { return { file, segments }; }
  }

  console.log(`[cut ${cutId}] This download is ${formatTime(freshSec)} but the transcript is ${formatTime(expected)} — the ads changed; re-transcribing this copy`);
  setStage(cutId, 'transcribing');
  const old = db.prepare('SELECT * FROM transcriptions WHERE episode_id = ?').get(episodeId);
  db.prepare('DELETE FROM transcriptions WHERE episode_id = ?').run(episodeId);
  try {
    startTranscriptionJob({ audioUrl, episodeId, podcastId: old?.podcast_id, episodeTitle, fromFile: file });
    const row = await waitForTranscription(episodeId);
    const fresh = JSON.parse(row.segments || '[]').filter((x) => Number.isFinite(x.start) && Number.isFinite(x.end));
    if (!fresh.length) throw new Error('The new transcript has no timestamped segments');
    return { file: cachedAudioPath(episodeId) || file, segments: fresh, retranscribed: true };
  } catch (err) {
    // Put the old transcript back so a failed retry doesn't lose it.
    if (old?.status === 'completed') {
      db.prepare('DELETE FROM transcriptions WHERE episode_id = ?').run(episodeId);
      db.prepare(`INSERT INTO transcriptions (episode_id, podcast_id, episode_title, text, segments, language, duration, processing_time, engine, status)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed')`)
        .run(episodeId, old.podcast_id, old.episode_title, old.text, old.segments, old.language, old.duration, old.processing_time, old.engine);
    }
    throw new Error(`The episode's ads changed since it was transcribed, and re-transcribing failed: ${err.message}`);
  }
}

/** Mark a promise's failure as handled for now; it is still awaited (and its error seen) later. */
const later = (promise) => { promise.catch(() => { }); return promise; };

/** Read the transition lines, several at once where the voice allows it. */
async function speakLines(cutId, voice, lines, segments, clips, workDir) {
  const bridges = new Map(); // clip index → { text, file, duration }
  const queue = [...lines];
  let skipped = 0;
  let voiceStuck = false;
  const worker = async () => {
    while (queue.length) {
      const [i, line] = queue.shift();
      if (voiceStuck) { skipped++; continue; }
      const prev = clips[i - 1];
      const next = clips[i];
      try {
        const file = await voice.speak(line, path.join(workDir, `bridge-${i}`), {
          previousText: textOf(segments, prev.endSegment - 2, prev.endSegment).slice(-300),
          nextText: textOf(segments, next.startSegment, next.startSegment + 2).slice(0, 300),
        });
        bridges.set(i, { text: line, file, duration: await probeDuration(file) });
      } catch (err) {
        // One bad take shouldn't cost the other transitions; that join just stays a plain fade.
        skipped++;
        console.warn(`[cut ${cutId}] Transition before clip ${i} skipped: ${err.message}`);
        // A timeout means the voice server is wedged (it runs one job at a time and keeps going
        // after we hang up), so every later line would just wait out the timeout too.
        if (err.name === 'TimeoutError' && !voiceStuck) {
          voiceStuck = true;
          console.warn(`[cut ${cutId}] Voice server timed out; skipping the remaining transitions`);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(voice.concurrency || 1, lines.size) }, worker));
  let warning = null;
  if (voiceStuck) warning = `Spoken transitions were skipped because the voice server stopped responding (${skipped} of ${lines.size}).`;
  else if (skipped) warning = `${skipped} spoken transition(s) were skipped because the voice didn't read them cleanly.`;
  return { bridges, warning };
}

async function processCut(cutId, { episodeId, audioUrl, segments: transcriptSegments, transcriptSec, targetSec, preferences, episodeTitle, podcastTitle, podcastAuthor, smooth, engine }) {
  let segments = transcriptSegments;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `podcut-${cutId}-`));
  let warning = null;
  const episodeMin = Math.max(1, (segments.at(-1)?.end || targetSec) / 60);
  const cutMin = targetSec / 60;
  // Rough guess at spoken lines until the transitions are written (about one per three clips).
  const guessLines = Math.max(1, Math.round(cutMin / 3));
  const voiceKind = smooth ? `cut:voice:${(await resolveVoice(engine).catch(() => ({}))).provider || 'gemini'}` : null;
  // Choosing the host's voice and setting it up run alongside planning, so the stages after
  // planning are only the work that needs the chosen clips.
  startProgress(cutId, {
    downloading: { kind: 'cut:downloading', scale: episodeMin, sec: estimate('cut:downloading', episodeMin) },
    planning: { kind: 'cut:planning', scale: episodeMin, sec: estimate('cut:planning', episodeMin) },
    ...(smooth ? {
      transitions: { kind: 'cut:joins', scale: 1, sec: estimate('cut:joins', 1) },
      voice: { kind: voiceKind, scale: guessLines, sec: estimate(voiceKind, guessLines) },
    } : {}),
    rendering: { kind: smooth ? 'cut:rendering:smooth' : 'cut:rendering', scale: cutMin, sec: estimate(smooth ? 'cut:rendering:smooth' : 'cut:rendering', cutMin) },
  });

  let voiceP = null;
  try {
    // Audio first: the plan's timestamps have to match the file that gets cut. Usually it's the
    // copy kept from transcription, so this is instant.
    setStage(cutId, 'downloading');
    const source = await audioForCut(cutId, { episodeId, audioUrl, episodeTitle, segments, transcriptSec, workDir });
    const episodeFile = source.file;
    segments = source.segments;

    setStage(cutId, 'planning');
    console.log(`[cut ${cutId}] Planning ${Math.round(targetSec / 60)}-min cut with ${CUT_MODEL}${smooth ? ' (smooth)' : ''}…`);
    // Choosing the host's voice and setting it up don't depend on the chosen clips: run them alongside planning.
    const speakerP = smooth ? later(pickSpeaker({ segments, episodeTitle, podcastTitle, podcastAuthor })) : null;
    voiceP = smooth ? later((async () => {
      const speaker = await speakerP;
      const { provider, detail } = await resolveVoice(engine);
      if (!provider) throw new Error(detail || 'No transition voice is available');
      const who = speaker.mainSpeaker ? `${speaker.mainSpeaker}${speaker.role === 'host' ? ', the host' : ''}` : '';
      const sample = await pickVoiceSample(episodeFile, speaker.samples, workDir, who);
      console.log(`[cut ${cutId}] Voice: ${speaker.mainSpeaker || 'unnamed'} (${speaker.role === 'host' ? 'host' : 'most talkative, no host'}), sample ${formatTime(sample.start)}–${formatTime(sample.end)}, via ${provider}`);
      return openVoice({ provider, sampleFile: sample.file, sampleText: sample.text, label: cutId });
    })()) : null;

    const planned = await planCut({ segments, targetSec, preferences, episodeTitle, reserve: smooth });
    let { clips } = planned;
    const { overview, blocked } = planned;
    console.log(`[cut ${cutId}] Avoiding ${blocked.size} ad/promo lines (${planned.adBreaks} ad breaks)`);
    // Loudness of the kept audio, for levelling the transition lines to match (smooth only).
    const loudnessP = smooth ? later(measureLoudness(episodeFile, clips)) : null;

    // Spoken bridges (optional)
    let bridges = new Map(); // clip index → { text, file, duration }
    if (smooth && clips.length > 1) {
      try {
        setStage(cutId, 'transitions');
        const speaker = await speakerP;
        const lines = await writeTransitions({ segments, clips, speaker, overview, episodeTitle, podcastTitle, podcastAuthor });
        const { provider } = await resolveVoice(engine);
        replan(cutId, 'voice', lines.size ? `cut:voice:${provider || 'gemini'}` : null, lines.size);
        if (lines.size) {
          setStage(cutId, 'voice');
          const voice = await voiceP;
          ({ bridges, warning } = await speakLines(cutId, voice, lines, segments, clips, workDir));
          console.log(`[cut ${cutId}] ${bridges.size} voice transitions via ${voice.description || provider}`);
        }
      } catch (err) {
        replan(cutId, 'voice', null); // a failed voice stage says nothing about how long one takes
        const p = progress.get(cutId);
        if (p?.stage === 'voice') p.stage = null;
        console.error(`[cut ${cutId}] Transitions skipped:`, err.message);
        warning = `Spoken transitions were skipped (${err.message}). Audio joins are still smoothed.`;
        bridges.clear();
      }
    }

    const gap = smooth ? SMOOTH_GAP_SEC : CLIP_GAP_SEC;
    if (smooth) {
      // Spend whatever the transitions didn't use of the reserved time on more of the episode.
      const used = clips.reduce((sum, c) => sum + (c.end - c.start), 0) + (clips.length - 1) * gap
        + [...bridges.values()].reduce((sum, b) => sum + b.duration + VOICE_TAIL_SEC + gap, 0);
      if (used < targetSec) clips = extendClips(segments, clips, targetSec - used, { blocked });
    }

    // End every clip in a real pause, not on the transcript's (often early) timestamp.
    clips = await snapClipsToPauses(episodeFile, clips);

    // Assemble the timeline: clips with any bridges in front of them.
    const items = [];
    const timeline = [];
    let t = 0;
    clips.forEach((clip, i) => {
      const bridge = bridges.get(i);
      if (bridge) {
        items.push({ file: bridge.file, duration: bridge.duration });
        // renderCut adds VOICE_TAIL_SEC of silence after each generated line.
        const heard = bridge.duration + VOICE_TAIL_SEC;
        timeline.push({ type: 'bridge', text: bridge.text, outStart: Number(t.toFixed(2)), duration: heard });
        t += heard + gap;
      }
      items.push({ file: episodeFile, start: clip.start, end: clip.end });
      timeline.push({ ...clip, type: 'clip', outStart: Number(t.toFixed(2)) });
      t += clip.end - clip.start + (i < clips.length - 1 ? gap : 0);
    });

    setStage(cutId, 'rendering');
    const outFile = path.join(CUTS_DIR, `${cutId}.mp3`);
    await renderCut(episodeFile, items, outFile, {
      smooth,
      sourceLoudness: loudnessP ? await loudnessP.catch(() => null) : null,
      comment: bridges.size ? 'Edited by PodCut. Contains AI-generated voice transitions.' : 'Edited by PodCut.',
    });
    const duration = await probeDuration(outFile).catch(() => t);

    finishStage(progress.get(cutId));
    progress.delete(cutId);
    db.prepare(`UPDATE cuts SET status = 'completed', stage = 'done', clips = ?, overview = ?, duration = ?, file_path = ?, warning = ?, error = NULL WHERE id = ?`)
      .run(JSON.stringify(timeline), overview, duration, outFile, warning, cutId);
    console.log(`[cut ${cutId}] Done: ${clips.length} clips, ${bridges.size} transitions, ${formatTime(duration)}`);
  } catch (err) {
    progress.delete(cutId);
    console.error(`[cut ${cutId}] Failed:`, err.message);
    db.prepare(`UPDATE cuts SET status = 'failed', error = ? WHERE id = ?`).run(err.message || 'Cut failed', cutId);
  } finally {
    // The voice set up alongside planning may still be starting (or never have been needed):
    // let it finish and release it, then clear the working files.
    const voice = voiceP && await voiceP.catch(() => null);
    if (voice) await voice.close().catch(() => { });
    fs.rm(workDir, { recursive: true, force: true }, () => { });
  }
}

// What the cut UI can offer on this server, for the chosen engine (?engine=gpu|gemini).
cutRouter.get('/cut/options', async (req, res) => {
  const choice = ['gpu', 'gemini'].includes(req.query.engine) ? req.query.engine : undefined;
  const v = await resolveVoice(choice);
  res.json({ smoothTransitions: { available: !!v.provider, provider: v.provider, fellBack: v.fellBack, detail: v.detail } });
});

// Create (or reuse) a cut of an episode at the requested length.
cutRouter.post('/cut', async (req, res) => {
  const { episodeId, audioUrl, episodeTitle, podcastTitle = '', podcastAuthor = '', preferences = '', force = false } = req.body || {};
  const smooth = !!req.body?.smooth;
  const engine = ['gpu', 'gemini'].includes(req.body?.engine) ? req.body.engine : undefined;
  if (smooth && !(await resolveVoice(engine)).provider) {
    return res.status(400).json({ error: 'Smooth transitions need a voice: set up the GPU computer, GEMINI_API_KEY or ELEVENLABS_API_KEY', code: 'no_voice' });
  }
  const minutes = Number(req.body?.targetMinutes);
  if (!episodeId || !audioUrl) return res.status(400).json({ error: 'episodeId and audioUrl required' });
  if (!Number.isFinite(minutes) || minutes < MIN_MINUTES || minutes > MAX_MINUTES) {
    return res.status(400).json({ error: `targetMinutes must be between ${MIN_MINUTES} and ${MAX_MINUTES}` });
  }
  const targetMinutes = Math.round(minutes * 2) / 2; // half-minute steps

  // No transcript yet: start one (or join the one running) and let the cut follow it on the server,
  // so closing the page doesn't stop "Transcribe & create cut" halfway.
  let transcript = db.prepare(`SELECT segments, duration, status FROM transcriptions WHERE episode_id = ?`).get(episodeId);
  const needsTranscript = transcript?.status !== 'completed';
  if (needsTranscript) {
    const transcribeEngine = ['gpu', 'gemini'].includes(req.body?.transcribeEngine) ? req.body.transcribeEngine : undefined;
    startTranscriptionJob({ audioUrl, episodeId, podcastId: req.body?.podcastId, episodeTitle, engine: transcribeEngine });
  } else {
    try {
      cutTarget(transcript, targetMinutes);
    } catch (err) {
      return res.status(err.httpStatus || 400).json({ error: err.message, code: err.code });
    }
  }

  const cutId = cutKey(episodeId, targetMinutes, preferences, smooth, engine);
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
              VALUES (?, ?, ?, ?, ?, ?, 'processing', ?)`)
    .run(cutId, episodeId, episodeTitle || null, targetMinutes, preferences.trim(), smooth ? 1 : 0, needsTranscript ? 'transcribing' : 'queued');

  const job = { episodeId, audioUrl, preferences, episodeTitle, podcastTitle, podcastAuthor, smooth, engine };
  (async () => {
    try {
      if (needsTranscript) {
        transcript = await waitForTranscription(episodeId);
        if (db.prepare('SELECT 1 FROM cuts WHERE id = ?').get(cutId) == null) return; // deleted meanwhile
        db.prepare(`UPDATE cuts SET stage = 'queued' WHERE id = ?`).run(cutId);
      }
      await processCut(cutId, { ...job, ...cutTarget(transcript, targetMinutes) });
    } catch (err) {
      console.error(`[cut ${cutId}] Failed:`, err.message);
      db.prepare(`UPDATE cuts SET status = 'failed', error = ? WHERE id = ?`).run(err.message || 'Cut failed', cutId);
    }
  })();
  res.status(202).json(serialize(db.prepare('SELECT * FROM cuts WHERE id = ?').get(cutId)));
});

/** Timestamped segments and target length for a cut, or an error explaining why it can't be made. */
function cutTarget(transcript, targetMinutes) {
  const fail = (message, code, httpStatus = 400) => Object.assign(new Error(message), { code, httpStatus });
  const segments = JSON.parse(transcript.segments || '[]').filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end));
  if (!segments.length) throw fail('Transcript has no timestamped segments', 'no_segments', 422);
  const sourceSec = transcript.duration || segments[segments.length - 1].end;
  const targetSec = targetMinutes * 60;
  if (targetSec >= sourceSec - 30) {
    throw fail(`This episode is only ${formatTime(sourceSec)} long — pick a shorter length`, 'too_long');
  }
  return { segments, targetSec, transcriptSec: transcript.duration || null };
}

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
