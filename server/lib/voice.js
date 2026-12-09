// Voice-cloned transition lines for smart cuts.
// Providers:
//   local      — a voice-clone server on your own machine (see voice-server/), VOICE_CLONE_SERVER
//   elevenlabs — ElevenLabs Instant Voice Cloning, ELEVENLABS_API_KEY
// TRANSITION_VOICE picks one explicitly; "auto" (default) prefers local, then ElevenLabs.
import fs from 'fs';
import path from 'path';

const ELEVEN_BASE = process.env.ELEVENLABS_BASE_URL || 'https://api.elevenlabs.io';
const ELEVEN_MODEL = process.env.ELEVENLABS_MODEL || 'eleven_multilingual_v2';

export const localVoiceHeaders = () =>
  process.env.VOICE_SERVER_TOKEN ? { Authorization: `Bearer ${process.env.VOICE_SERVER_TOKEN}` } : {};

/** Ask the local voice server whether a model is loaded and ready. */
export async function localVoiceStatus() {
  if (!process.env.VOICE_CLONE_SERVER) return { configured: false };
  try {
    const res = await fetch(`${process.env.VOICE_CLONE_SERVER.replace(/\/$/, '')}/api/health`, {
      headers: localVoiceHeaders(), signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return { configured: true, reachable: false, error: `HTTP ${res.status}` };
    return { configured: true, reachable: true, ...(await res.json()) };
  } catch (err) {
    return { configured: true, reachable: false, error: err.message };
  }
}

export function voiceProvider() {
  const pref = (process.env.TRANSITION_VOICE || 'auto').toLowerCase();
  const local = !!process.env.VOICE_CLONE_SERVER;
  const eleven = !!process.env.ELEVENLABS_API_KEY;
  if (pref === 'local') return local ? 'local' : null;
  if (pref === 'elevenlabs') return eleven ? 'elevenlabs' : null;
  if (pref === 'off' || pref === 'none') return null;
  return local ? 'local' : eleven ? 'elevenlabs' : null;
}

async function fileBlob(file, type) {
  return fs.openAsBlob ? fs.openAsBlob(file, { type }) : new Blob([fs.readFileSync(file)], { type });
}

async function writeResponse(res, outFile) {
  fs.writeFileSync(outFile, Buffer.from(await res.arrayBuffer()));
  if (fs.statSync(outFile).size < 500) throw new Error('Voice server returned empty audio');
  return outFile;
}

/**
 * Open a cloning session for one speaker. Returns { speak(text, outBase, ctx) → file, close() }.
 * sampleFile: 10–45 s of the host talking alone. sampleText: what they say in it (helps local models).
 */
export async function openVoice({ provider, sampleFile, sampleText, label }) {
  if (provider === 'local') {
    const base = process.env.VOICE_CLONE_SERVER.replace(/\/$/, '');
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

  throw new Error('No transition voice provider is configured');
}
