import { Router } from 'express';
import { localVoiceStatus } from '../lib/voice.js';
import { geminiConfigured, geminiMode } from '../lib/gemini.js';
import { gpuAvailable } from './transcribe.js';

// What the "GPU computer / Gemini" toggle in the UI needs to know.
export const processingRouter = Router();

processingRouter.get('/status', async (req, res) => {
  const [voice, transcribeUp] = await Promise.all([localVoiceStatus(), gpuAvailable()]);
  const host = (() => {
    try { return new URL(process.env.VOICE_CLONE_SERVER || process.env.GPU_SERVER).hostname; } catch { return null; }
  })();
  res.json({
    gpu: {
      configured: !!(process.env.VOICE_CLONE_SERVER || process.env.GPU_SERVER),
      host,
      online: !!voice.reachable || transcribeUp,
      voice: {
        configured: !!voice.configured,
        reachable: !!voice.reachable,
        ready: !!voice.ready,
        model: voice.active || null,
      },
      transcription: { configured: !!process.env.GPU_SERVER, reachable: transcribeUp },
    },
    gemini: { configured: geminiConfigured(), mode: geminiMode() },
  });
});
