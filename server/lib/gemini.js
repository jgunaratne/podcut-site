// One Gemini client for the whole server.
//
// Auth, in order of preference:
//   GEMINI_API_KEY   — Gemini Developer API (aistudio.google.com key). Needed for
//                      Gemini-designed transition voices.
//   VERTEX_PROJECT   — Vertex AI with Application Default Credentials
//                      (`gcloud auth application-default login` or a service account).
//
// Clients are built on first use, so the server starts (and the non-AI parts of
// the site work) even when neither is configured.
import { GoogleGenAI } from '@google/genai';

export const MODELS = {
  summary: process.env.GEMINI_MODEL || process.env.VERTEX_MODEL || 'gemini-4-hydrogen',
  cut: process.env.GEMINI_CUT_MODEL || process.env.VERTEX_CUT_MODEL || 'gemini-4-hydrogen',
  transcribe: process.env.GEMINI_TRANSCRIBE_MODEL || 'gemini-4-hydrogen',
  tts: process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts',
  // Quick listen-back that checks each generated transition says exactly its line.
  check: process.env.GEMINI_CHECK_MODEL || 'gemini-3.5-flash',
  // Writes the short spoken lines for a cut's joins from excerpts around each join (small input).
  joins: process.env.GEMINI_JOINS_MODEL || 'gemini-3.5-flash',
};

export const geminiMode = () =>
  process.env.GEMINI_API_KEY ? 'api-key' : process.env.VERTEX_PROJECT ? 'vertex' : null;

export const geminiConfigured = () => geminiMode() !== null;

const clients = new Map();

/** A GoogleGenAI client. `location` only matters on Vertex (e.g. "global" for preview models). */
export function gemini(location) {
  const mode = geminiMode();
  if (!mode) {
    throw new Error('Gemini is not configured: set GEMINI_API_KEY (or VERTEX_PROJECT) in .env');
  }
  const key = mode === 'vertex' ? `vertex:${location || process.env.VERTEX_LOCATION || ''}` : 'api-key';
  if (!clients.has(key)) {
    clients.set(key, mode === 'api-key'
      // v1beta: speech config, voices and the newest models are only exposed there.
      ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { apiVersion: 'v1beta' } })
      : new GoogleGenAI({
        vertexai: true,
        project: process.env.VERTEX_PROJECT,
        location: location || process.env.VERTEX_LOCATION || 'us-central1',
      }));
  }
  return clients.get(key);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function retryable(err) {
  const status = err?.status ?? err?.code;
  if ([408, 429, 500, 502, 503, 504].includes(Number(status))) return true;
  return /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|overloaded|UNAVAILABLE|RESOURCE_EXHAUSTED/i
    .test(err?.message || '');
}

/** Run fn with exponential backoff on rate limits, overloads and network blips. */
export async function withRetry(fn, { attempts = 4, label = 'Gemini' } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn(i);
    } catch (err) {
      lastErr = err;
      if (i === attempts - 1 || !retryable(err)) break;
      const wait = Math.min(30000, 2000 * 2 ** i) + Math.random() * 1000;
      console.warn(`${label}: ${err.message?.slice(0, 200)} — retrying in ${(wait / 1000).toFixed(1)}s`);
      await sleep(wait);
    }
  }
  throw lastErr;
}

const toContents = (input) =>
  typeof input === 'string' ? input : [{ role: 'user', parts: input }];

/** Plain-text generation. `input` is a prompt string or an array of parts. */
export async function generateText({ model, input, config = {}, location, label }) {
  const res = await withRetry(
    () => gemini(location).models.generateContent({ model, contents: toContents(input), config }),
    { label: label || model },
  );
  const text = res.text || '';
  if (!text.trim()) {
    const reason = res.candidates?.[0]?.finishReason || res.promptFeedback?.blockReason || 'empty response';
    throw new Error(`${model} returned no text (${reason})`);
  }
  return text;
}

/** Structured generation against a response schema; returns the parsed object. */
export async function generateJSON({ model, input, schema, config = {}, location, label, attempts = 2 }) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    const text = await generateText({
      model, input, location, label,
      config: { ...config, responseMimeType: 'application/json', responseSchema: schema },
    });
    try {
      return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch (err) {
      lastErr = new Error(`${model} returned invalid JSON (${err.message})`);
    }
  }
  throw lastErr;
}
