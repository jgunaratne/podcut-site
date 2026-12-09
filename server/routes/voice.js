import { Router } from 'express';
import { voiceProvider, localVoiceHeaders, localVoiceStatus } from '../lib/voice.js';

// Thin proxy to the local voice server (voice-server/manager.py) so the web UI can
// list, install and switch voice-cloning models on the machine that runs them.
export const voiceRouter = Router();

const base = () => process.env.VOICE_CLONE_SERVER?.replace(/\/$/, '');

async function forward(res, path, init = {}) {
  if (!base()) {
    return res.json({ configured: false, provider: voiceProvider(), engines: [], active: null });
  }
  try {
    const r = await fetch(`${base()}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...localVoiceHeaders(), ...(init.headers || {}) },
      signal: AbortSignal.timeout(15000),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ error: body.detail || body.error || `Voice server error ${r.status}` });
    res.json({ configured: true, provider: voiceProvider(), ...body });
  } catch (err) {
    res.status(502).json({ configured: true, error: `Can't reach the voice server at ${base()}: ${err.message}` });
  }
}

voiceRouter.get('/engines', async (req, res) => {
  // A Qwen3-TTS service runs one model that is managed on the GPU computer itself.
  const st = base() ? await localVoiceStatus() : null;
  if (st?.flavor === 'qwen') {
    return res.json({
      configured: true,
      provider: voiceProvider(),
      managed: false,
      active: 'qwen3-tts',
      engines: [{
        id: 'qwen3-tts',
        name: st.active,
        by: 'Alibaba Qwen · running on the GPU computer',
        status: 'active',
        fixed: true,
        commercial_ok: true,
        license: 'Apache-2.0',
        languages: `${st.languages.filter((l) => l !== 'Auto').length} languages`,
        vram: `${st.gpu || 'GPU'}${st.vramFreeGb != null ? ` · ${st.vramFreeGb} GB free` : ''}`,
        notes: 'Clones the main speaker from a short clip of the episode. This service is set up and run on the GPU computer, so there is nothing to install here.',
      }],
    });
  }
  return forward(res, '/api/engines');
});
voiceRouter.get('/engines/:id/log', (req, res) => forward(res, `/api/engines/${encodeURIComponent(req.params.id)}/log`));
voiceRouter.post('/engines/:id/install', (req, res) =>
  forward(res, `/api/engines/${encodeURIComponent(req.params.id)}/install`, {
    method: 'POST', body: JSON.stringify({ acceptLicense: !!req.body?.acceptLicense }),
  }));
voiceRouter.post('/engines/:id/activate', (req, res) =>
  forward(res, `/api/engines/${encodeURIComponent(req.params.id)}/activate`, { method: 'POST' }));
voiceRouter.post('/deactivate', (req, res) => forward(res, '/api/engines/deactivate', { method: 'POST' }));
