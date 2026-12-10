// Voice-cloned transition lines for smart cuts.
// Providers:
//   local      — a voice-clone server on your own machine (see voice-server/), VOICE_CLONE_SERVER
//   elevenlabs — ElevenLabs Instant Voice Cloning, ELEVENLABS_API_KEY
//   gemini     — no cloning: Gemini listens to the host and designs a similar-sounding
//                synthetic voice (GEMINI_API_KEY), or picks the closest stock voice.
// TRANSITION_VOICE picks one explicitly; "auto" (default) prefers local, then ElevenLabs, then Gemini.
import fs from 'fs';
import path from 'path';
import { MODELS, gemini, geminiConfigured, geminiMode, generateJSON, generateText, withRetry } from './gemini.js';

const ELEVEN_BASE = process.env.ELEVENLABS_BASE_URL || 'https://api.elevenlabs.io';
const ELEVEN_MODEL = process.env.ELEVENLABS_MODEL || 'eleven_multilingual_v2';

export const localVoiceHeaders = () =>
  process.env.VOICE_SERVER_TOKEN ? { Authorization: `Bearer ${process.env.VOICE_SERVER_TOKEN}` } : {};

const localBase = () => process.env.VOICE_CLONE_SERVER?.replace(/\/$/, '');

/**
 * Two kinds of GPU voice server are supported:
 *   "qwen"    — a Qwen3-TTS service with /health and /v1/clone, /v1/voices (always loaded)
 *   "manager" — voice-server/ from this repo (/api/health, installable engines)
 * Detected from whichever health endpoint answers.
 */
async function probeLocal() {
  const base = localBase();
  const get = async (p) => {
    const res = await fetch(`${base}${p}`, { headers: localVoiceHeaders(), signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  try {
    const h = await get('/health');
    if (h?.status === 'ok' && h.model) {
      const name = String(h.model).split('/').pop().replace(/-12Hz|-Base/g, '').replace(/-/g, ' ');
      return {
        configured: true, reachable: true, ready: true, flavor: 'qwen',
        active: name, model: h.model, gpu: h.gpu_name || null,
        vramFreeGb: h.vram_free_gb, languages: h.supported_languages || [],
      };
    }
  } catch { /* try the other kind */ }
  try {
    return { configured: true, reachable: true, flavor: 'manager', ...(await get('/api/health')) };
  } catch (err) {
    return { configured: true, reachable: false, error: err.message };
  }
}

/** Ask the GPU voice server whether a model is loaded and ready. */
export async function localVoiceStatus() {
  if (!localBase()) return { configured: false };
  return probeLocal();
}

export function voiceProvider() {
  const pref = (process.env.TRANSITION_VOICE || 'auto').toLowerCase();
  const local = !!process.env.VOICE_CLONE_SERVER;
  const eleven = !!process.env.ELEVENLABS_API_KEY;
  const gem = geminiConfigured();
  if (pref === 'local') return local ? 'local' : null;
  if (pref === 'elevenlabs') return eleven ? 'elevenlabs' : null;
  if (pref === 'gemini') return gem ? 'gemini' : null;
  if (pref === 'off' || pref === 'none') return null;
  return local ? 'local' : eleven ? 'elevenlabs' : gem ? 'gemini' : null;
}

/**
 * Pick the transition voice for a cut, honouring the user's toggle.
 *   choice "gpu"    → the voice-clone model on the GPU computer when it's up with a model loaded,
 *                     otherwise fall back (ElevenLabs if configured, then Gemini).
 *   choice "gemini" → Gemini.
 *   no choice       → TRANSITION_VOICE / auto, as before.
 * Returns { provider, fellBack, detail }.
 */
export async function resolveVoice(choice) {
  const gem = geminiConfigured();
  const eleven = !!process.env.ELEVENLABS_API_KEY;
  if (choice === 'gemini') {
    return gem ? { provider: 'gemini', fellBack: false, detail: GEMINI_DETAIL } : { provider: null, fellBack: false, detail: 'Gemini is not configured' };
  }
  if (choice === 'gpu' || (!choice && voiceProvider() === 'local')) {
    const st = await localVoiceStatus();
    if (st.ready) return { provider: 'local', fellBack: false, detail: `${st.active} on the GPU computer (cloned voice)` };
    const why = !st.configured ? 'No GPU computer is set up'
      : !st.reachable ? 'The GPU computer is offline'
      : st.active ? `${st.active} is still loading on the GPU computer`
      : 'No voice model is active on the GPU computer';
    const fallback = eleven ? 'elevenlabs' : gem ? 'gemini' : null;
    return {
      provider: fallback,
      fellBack: true,
      detail: fallback ? `${why} — using ${fallback === 'gemini' ? GEMINI_DETAIL : 'ElevenLabs'}` : why,
    };
  }
  const provider = voiceProvider();
  return { provider, fellBack: false, detail: provider === 'elevenlabs' ? 'ElevenLabs' : provider === 'gemini' ? GEMINI_DETAIL : null };
}

const GEMINI_DETAIL = 'Gemini (a similar-sounding designed voice, not a clone)';

// Gemini's stock TTS voices, with Google's one-word character and (approximate) presentation.
const STOCK_VOICES = {
  Zephyr: 'bright, female', Puck: 'upbeat, male', Charon: 'informative, male', Kore: 'firm, female',
  Fenrir: 'excitable, male', Leda: 'youthful, female', Orus: 'firm, male', Aoede: 'breezy, female',
  Callirrhoe: 'easy-going, female', Autonoe: 'bright, female', Enceladus: 'breathy, male', Iapetus: 'clear, male',
  Umbriel: 'easy-going, male', Algieba: 'smooth, male', Despina: 'smooth, female', Erinome: 'clear, female',
  Algenib: 'gravelly, male', Rasalgethi: 'informative, male', Laomedeia: 'upbeat, female', Achernar: 'soft, female',
  Alnilam: 'firm, male', Schedar: 'even, male', Gacrux: 'mature, female', Pulcherrima: 'forward, female',
  Achird: 'friendly, male', Zubenelgenubi: 'casual, male', Vindemiatrix: 'gentle, female', Sadachbia: 'lively, male',
  Sadaltager: 'knowledgeable, male', Sulafat: 'warm, female',
};

const VOICE_PROFILE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    description: { type: 'STRING' },
    gender: { type: 'STRING' },
    accent: { type: 'STRING' },
    pitch: { type: 'STRING', enum: ['low', 'medium', 'high'] },
    delivery: { type: 'STRING' },
    closestStockVoice: { type: 'STRING', enum: Object.keys(STOCK_VOICES) },
  },
  required: ['description', 'delivery', 'closestStockVoice'],
};

/** Wrap raw 16-bit PCM (what older TTS models return) in a WAV header. */
function pcmToWav(pcm, rate = 24000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * One TTS call. The text part holds only the words to speak; the "narrator" role and the
 * delivery style travel in speechMetadata, so nothing that isn't the line can be read out.
 * Given a plain line, the TTS model sometimes acts it out instead ("Ramit asks how many
 * accounts they have" → "How many accounts do you have?"); a narrator speaker role makes
 * that much rarer. Multi-speaker needs two speakers, so both get the same voice.
 */
let multiSpeakerOk = true;
async function synthesize(ai, text, voiceConfig, style) {
  const request = (multi) => ai.models.generateContent({
    model: MODELS.tts,
    contents: [{
      role: 'user',
      parts: [multi
        ? { text, speechMetadata: { speaker: 'Narrator', style } }
        : { text }],
    }],
    config: {
      responseModalities: ['AUDIO'],
      speechConfig: multi
        ? { multiSpeakerVoiceConfig: { speakerVoiceConfigs: [
          { speaker: 'Narrator', voiceConfig }, { speaker: 'Guest', voiceConfig }] } }
        : { voiceConfig },
    },
  });
  let res;
  try {
    res = await withRetry(() => request(multiSpeakerOk), { label: 'tts' });
  } catch (err) {
    if (!multiSpeakerOk || err?.status !== 400) throw err;
    // Older models / Vertex: fall back to a plain single-voice request.
    console.warn(`TTS narrator mode unavailable (${err.message?.slice(0, 120)}); using plain requests`);
    multiSpeakerOk = false;
    res = await withRetry(() => request(false), { label: 'tts' });
  }
  const audio = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData)?.inlineData;
  if (!audio?.data) throw new Error(`${MODELS.tts} returned no audio`);
  let buf = Buffer.from(audio.data, 'base64');
  if (!/wav/i.test(audio.mimeType || '')) {
    const rate = Number((audio.mimeType || '').match(/rate=(\d+)/)?.[1]) || 24000;
    buf = pcmToWav(buf, rate);
  }
  if (buf.length < 5000) throw new Error('Gemini TTS returned empty audio');
  return buf;
}

const words = (t) => String(t).toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);

/**
 * Listen back to generated speech and confirm it is the line and nothing else, so a
 * spoken stage direction or a garbled take never makes it into a cut.
 */
async function saysExactly(wavBuf, line) {
  const heard = (await generateText({
    model: MODELS.check,
    label: 'tts check',
    config: { temperature: 0, thinkingConfig: { thinkingBudget: 0 } },
    input: [
      { inlineData: { mimeType: 'audio/wav', data: wavBuf.toString('base64') } },
      { text: 'Transcribe this audio verbatim. Output only the words spoken.' },
    ],
  })).trim();
  const expected = new Set(words(line));
  const got = words(heard);
  // Allow for numbers and contractions written differently ("$300" vs "three hundred").
  const extra = got.filter((w) => !expected.has(w)).length;
  const missing = [...expected].filter((w) => !got.includes(w)).length;
  const slack = Math.max(3, Math.round(expected.size * 0.25));
  // Acting the line out turns narration into a different, spoken question ("How many accounts do
  // you have?"). A question mark alone isn't enough: a line like "Next: what came out of the
  // testimony" can be read perfectly and still be transcribed with one. "narrator" means the
  // role itself was read aloud.
  const actedOut = heard.includes('?') && !line.includes('?') && extra >= 2;
  const roleSpoken = got.includes('narrator') && !expected.has('narrator');
  return { ok: extra <= slack && missing <= slack && !actedOut && !roleSpoken, heard };
}

/**
 * Gemini transition voice. Gemini only clones a voice with a consent recording from its
 * owner, which a podcast host hasn't given, so this designs a new synthetic voice from a
 * description of the host's delivery instead: similar, not a copy.
 */
async function openGeminiVoice({ sampleFile, label }) {
  const profile = await generateJSON({
    model: MODELS.cut,
    label: 'voice profile',
    schema: VOICE_PROFILE_SCHEMA,
    config: { temperature: 0.2 },
    input: [
      { inlineData: { mimeType: 'audio/wav', data: fs.readFileSync(sampleFile).toString('base64') } },
      {
        text: `This clip is a podcast host talking. We need a synthetic narrator voice with a similar overall
feel to read short linking lines in an edited version of the show. Describe the voice by its qualities only.
- description: one or two sentences for a voice designer: perceived age range, pitch, timbre, accent,
  pace and energy (e.g. "A relaxed man in his 40s with a medium-low, slightly husky voice and a General American accent; unhurried and warm.").
  Do NOT name or try to identify the speaker, and do not mention any real person.
- gender: perceived presentation (female, male or neutral). accent: e.g. "American", "British". pitch: low, medium or high.
- delivery: a short style direction for reading one line in this host's manner (e.g. "relaxed, conversational, moderate pace").
- closestStockVoice: the most similar of these stock voices: ${Object.entries(STOCK_VOICES).map(([n, d]) => `${n} (${d})`).join(', ')}.`,
      },
    ],
  });

  const ai = gemini();
  let voiceId = null;
  if (geminiMode() === 'api-key') {
    try {
      const created = await withRetry(() => ai.voices.create({
        store: true, // prompted voices must be stored; deleted again in close()
        voice: {
          type: 'prompted',
          display_name: `podcut-${label}`.slice(0, 60),
          ...(profile.gender ? { gender: profile.gender } : {}),
          ...(profile.accent ? { accent: profile.accent } : {}),
          ...(profile.pitch ? { pitch: profile.pitch } : {}),
          // The delivery style is part of the voice itself: the TTS request carries only the line,
          // because any instruction in it can end up spoken aloud.
          prompted: { input: [profile.description, profile.delivery && `Delivery: ${profile.delivery}.`].filter(Boolean).join(' ') },
        },
      }), { label: 'voice design' });
      voiceId = created.id;
    } catch (err) {
      console.warn(`Gemini voice design failed (${err.message?.slice(0, 200)}) — using stock voice ${profile.closestStockVoice}`);
    }
  }
  const voiceConfig = voiceId
    ? { voice: voiceId }
    : { prebuiltVoiceConfig: { voiceName: profile.closestStockVoice || 'Achird' } };

  return {
    description: voiceId ? `Gemini-designed voice: ${profile.description}` : `Gemini stock voice ${profile.closestStockVoice}`,
    concurrency: 4, // each line is its own request
    async speak(text, outBase) {
      const outFile = `${outBase}.wav`;
      let lastHeard = '';
      const style = `${profile.delivery || 'relaxed, conversational'}; a narrator reading this sentence exactly as written`;
      for (let attempt = 1; attempt <= 4; attempt++) {
        const buf = await synthesize(ai, text, voiceConfig, style);
        fs.writeFileSync(outFile, buf);
        const check = await saysExactly(buf, text);
        if (check.ok) return outFile;
        lastHeard = check.heard;
        console.warn(`Gemini TTS said "${check.heard.slice(0, 160)}" instead of the line — regenerating (${attempt}/4)`);
      }
      throw new Error(`Gemini TTS did not read the line cleanly (heard "${lastHeard.slice(0, 120)}")`);
    },
    async close() {
      if (voiceId) await ai.voices.delete(voiceId).catch(() => { });
    },
  };
}

async function fileBlob(file, type) {
  return fs.openAsBlob ? fs.openAsBlob(file, { type }) : new Blob([fs.readFileSync(file)], { type });
}

async function writeResponse(res, outFile) {
  fs.writeFileSync(outFile, Buffer.from(await res.arrayBuffer()));
  if (fs.statSync(outFile).size < 500) throw new Error('Voice server returned empty audio');
  return outFile;
}

const QWEN_LANGUAGES = { en: 'English', zh: 'Chinese', ja: 'Japanese', ko: 'Korean', de: 'German', fr: 'French', ru: 'Russian', pt: 'Portuguese', es: 'Spanish', it: 'Italian' };

/**
 * Qwen3-TTS service on the GPU computer. The main speaker's sample is saved as a voice profile
 * for the length of the cut (so it isn't re-encoded for every line), each line is synthesized
 * from it and checked by ear like the Gemini voice, and the profile is deleted afterwards.
 */
async function openQwenVoice({ sampleFile, sampleText, label, status }) {
  const base = localBase();
  const lang = process.env.VOICE_LANGUAGE || 'en';
  const language = QWEN_LANGUAGES[lang.toLowerCase()] || (lang.length > 2 ? lang : 'Auto');
  const name = `podcut-${label}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);

  // Save the voice; if that fails, every line carries the reference audio instead.
  let saved = false;
  try {
    const form = new FormData();
    form.append('name', name);
    form.append('ref_audio', await fileBlob(sampleFile, 'audio/wav'), path.basename(sampleFile));
    if (sampleText) form.append('ref_text', sampleText);
    const res = await fetch(`${base}/v1/voices`, { method: 'POST', body: form, headers: localVoiceHeaders(), signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    saved = true;
  } catch (err) {
    console.warn(`Could not save voice on the GPU computer (${err.message}); sending the sample with each line`);
  }

  // xvector: clone from the speaker embedding alone, without the sample's words. Less exact
  // timbre, but some samples (fast talkers, long ones) send full in-context cloning into
  // stuttering babble while the embedding reads the same line cleanly.
  const synth = async (text, { xvector = false } = {}) => {
    const form = new FormData();
    form.append('text', text);
    form.append('language', language);
    if (xvector) {
      form.append('ref_audio', await fileBlob(sampleFile, 'audio/wav'), path.basename(sampleFile));
      form.append('x_vector_only_mode', 'true');
    } else if (saved) {
      form.append('voice', name);
    } else {
      form.append('ref_audio', await fileBlob(sampleFile, 'audio/wav'), path.basename(sampleFile));
      if (sampleText) form.append('ref_text', sampleText);
    }
    const res = await fetch(`${base}/v1/clone`, { method: 'POST', body: form, headers: localVoiceHeaders(), signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`Voice server error ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return Buffer.from(await res.arrayBuffer());
  };

  // The GPU computer synthesizes one line at a time (a second request would just queue there and
  // eat into its timeout), so requests take turns; checking a line by ear overlaps the next take.
  let gpuTurn = Promise.resolve();
  const onGpu = (fn) => {
    const run = gpuTurn.then(fn, fn);
    gpuTurn = run.catch(() => { });
    return run;
  };

  // Once the full clone has garbled a line, this sample is likely to garble the rest too.
  let preferXvector = false;

  return {
    description: `${status.active} on the GPU computer${status.gpu ? ` (${status.gpu})` : ''}`,
    concurrency: 2,
    async speak(text, outBase) {
      const outFile = `${outBase}.wav`;
      let lastHeard = '';
      for (let attempt = 1; attempt <= 3; attempt++) {
        // Full clone first; after one bad take, the embedding-only clone.
        const xvector = preferXvector || attempt > 1;
        const buf = await onGpu(() => synth(text, { xvector }));
        if (buf.length < 500) throw new Error('Voice server returned empty audio');
        fs.writeFileSync(outFile, buf);
        const check = await saysExactly(buf, text).catch(() => ({ ok: true }));
        if (check.ok) return outFile;
        lastHeard = check.heard;
        if (!xvector) preferXvector = true;
        console.warn(`Cloned voice said "${check.heard.slice(0, 160)}" instead of the line — regenerating${xvector ? '' : ' from the speaker embedding only'} (${attempt}/3)`);
      }
      throw new Error(`The cloned voice did not read the line cleanly (heard "${lastHeard.slice(0, 120)}")`);
    },
    async close() {
      if (saved) {
        await fetch(`${base}/v1/voices/${encodeURIComponent(name)}`, { method: 'DELETE', headers: localVoiceHeaders(), signal: AbortSignal.timeout(15000) }).catch(() => { });
      }
    },
  };
}

/**
 * Open a cloning session for one speaker. Returns { speak(text, outBase, ctx) → file, close() }.
 * sampleFile: 10–45 s of the host talking alone. sampleText: what they say in it (helps local models).
 */
export async function openVoice({ provider, sampleFile, sampleText, label }) {
  if (provider === 'local') {
    const status = await localVoiceStatus();
    if (status.flavor === 'qwen') return openQwenVoice({ sampleFile, sampleText, label, status });
    const base = localBase();
    return {
      async speak(text, outBase) {
        const form = new FormData();
        form.append('text', text);
        form.append('reference_text', sampleText || '');
        form.append('language', process.env.VOICE_LANGUAGE || 'en');
        form.append('reference_audio', await fileBlob(sampleFile, 'audio/wav'), path.basename(sampleFile));
        const res = await fetch(`${base}/api/clone-tts`, {
          method: 'POST', body: form, headers: localVoiceHeaders(), signal: AbortSignal.timeout(5 * 60 * 1000),
        });
        if (!res.ok) throw new Error(`Voice server error ${res.status}: ${(await res.text()).slice(0, 300)}`);
        return writeResponse(res, `${outBase}.wav`);
      },
      async close() { },
    };
  }

  if (provider === 'elevenlabs') {
    const headers = { 'xi-api-key': process.env.ELEVENLABS_API_KEY };
    const form = new FormData();
    form.append('name', `podcut-${label}`.slice(0, 60));
    form.append('description', 'Temporary PodCut transition voice (deleted after use)');
    form.append('remove_background_noise', 'true');
    form.append('files', await fileBlob(sampleFile, 'audio/wav'), path.basename(sampleFile));
    const created = await fetch(`${ELEVEN_BASE}/v1/voices/add`, { method: 'POST', headers, body: form });
    if (!created.ok) throw new Error(`ElevenLabs voice clone failed ${created.status}: ${(await created.text()).slice(0, 300)}`);
    const { voice_id: voiceId, requires_verification: needsVerification } = await created.json();
    const close = async () => {
      await fetch(`${ELEVEN_BASE}/v1/voices/${voiceId}`, { method: 'DELETE', headers }).catch(() => { });
    };
    if (needsVerification) {
      await close();
      throw new Error('ElevenLabs requires verification for this voice clone');
    }
    return {
      concurrency: 2,
      async speak(text, outBase, ctx = {}) {
        const res = await fetch(`${ELEVEN_BASE}/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text,
            model_id: ELEVEN_MODEL,
            // Surrounding words from the real episode keep intonation consistent with the joins.
            previous_text: ctx.previousText || undefined,
            next_text: ctx.nextText || undefined,
            voice_settings: { stability: 0.5, similarity_boost: 0.85, style: 0, use_speaker_boost: true },
          }),
        });
        if (!res.ok) throw new Error(`ElevenLabs TTS failed ${res.status}: ${(await res.text()).slice(0, 300)}`);
        return writeResponse(res, `${outBase}.mp3`);
      },
      close,
    };
  }

  if (provider === 'gemini') return openGeminiVoice({ sampleFile, label });

  throw new Error('No transition voice provider is configured');
}
