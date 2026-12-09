import EngineToggle from '../components/EngineToggle.jsx';
import { useState, useEffect, useRef, useCallback } from 'react';

const STATUS_LABEL = {
  not_installed: 'Not installed',
  installing: 'Installing…',
  install_failed: 'Install failed',
  installed: 'Installed',
  loading: 'Loading model…',
  active: 'Active',
  error: 'Error',
};

function VoiceModelsPage() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [accepted, setAccepted] = useState({});
  const [logs, setLogs] = useState({});
  const timer = useRef(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/voice/engines');
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Failed to load voice models');
      setData(body);
      setError(null);
      return body;
    } catch (err) {
      setError(err.message);
      return null;
    }
  }, []);

  // Poll while anything is installing or loading.
  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      const body = await load();
      if (cancelled) return;
      const busy = body?.engines?.some((e) => e.status === 'installing' || e.status === 'loading');
      timer.current = setTimeout(tick, busy ? 3000 : 15000);
    };
    tick();
    return () => { cancelled = true; clearTimeout(timer.current); };
  }, [load]);

  const act = async (path, body) => {
    setError(null);
    const res = await fetch(`/api/voice/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) setError(out.error || 'Request failed');
    clearTimeout(timer.current);
    const refreshed = await load();
    const busy = refreshed?.engines?.some((e) => e.status === 'installing' || e.status === 'loading');
    timer.current = setTimeout(function again() {
      load().then((b) => {
        if (b?.engines?.some((e) => e.status === 'installing' || e.status === 'loading')) timer.current = setTimeout(again, 3000);
      });
    }, busy ? 3000 : 1500);
  };

  const toggleLog = async (id) => {
    if (logs[id] != null) return setLogs((l) => ({ ...l, [id]: null }));
    const res = await fetch(`/api/voice/engines/${id}/log`);
    const body = await res.json().catch(() => ({}));
    setLogs((l) => ({ ...l, [id]: body.log || '(empty)' }));
  };

  return (
    <div className="page-container">
      <div className="voice-page">
        <h1 className="voice-page-title">Voice models</h1>
        <p className="voice-page-intro">
          Smart Cut can add short spoken transitions between clips, read in a clone of the podcast's main
          speaker. Install an open voice-cloning model on your GPU computer and pick the one to use. When the GPU
          computer isn't available, Gemini reads them in a similar-sounding designed voice instead.
        </p>

        <div className="voice-setup engine-card">
          <h3>Where the work runs</h3>
          <EngineToggle kind="transcribe" label="Transcription" />
          <EngineToggle kind="voice" label="Transition voice" />
          <p>
            <strong>Transcription</strong>: the GPU computer runs speech-to-text locally (when a GPU transcription
            server is set up); Gemini transcribes the audio in the cloud.
            <br />
            <strong>Transition voice</strong>: the GPU computer clones the podcast's main speaker with an open model;
            Gemini reads the lines in a designed voice that resembles them.
            <br />
            Either way, if the GPU computer is offline Gemini steps in automatically.
          </p>
        </div>

        {error && <div className="voice-error">{error}</div>}

        {data && !data.configured && (
          <div className="voice-setup">
            <h3>Connect a voice server</h3>
            <ol>
              <li>On the machine with the GPU, run <code>voice-server/start.sh</code> from this repo.</li>
              <li>Set <code>VOICE_CLONE_SERVER=http://&lt;that-machine&gt;:8002</code> in PodCut's <code>.env</code> and restart the API.</li>
              <li>Come back here to install and choose models.</li>
            </ol>
            <p>
              {data.provider === 'elevenlabs'
                ? 'ElevenLabs is configured, so smooth transitions already work without a local model.'
                : data.provider === 'gemini'
                  ? 'Until then, smooth transitions use a Gemini-designed voice that resembles the host. Or set ELEVENLABS_API_KEY for ElevenLabs voice cloning.'
                  : 'Or set ELEVENLABS_API_KEY to use ElevenLabs voice cloning instead.'}
            </p>
          </div>
        )}

        {data?.configured && data.provider === 'elevenlabs' && (
          <div className="voice-note">TRANSITION_VOICE is set to ElevenLabs, so local models are installed but not used.</div>
        )}

        <div className="voice-grid">
          {(data?.engines || []).map((e) => {
            const busy = e.status === 'installing' || e.status === 'loading';
            const needsLicense = !e.commercial_ok;
            return (
              <div key={e.id} className={`voice-card ${e.status === 'active' ? 'active' : ''}`}>
                <div className="voice-card-head">
                  <div>
                    <div className="voice-card-name">{e.name}</div>
                    <div className="voice-card-by">{e.by}</div>
                  </div>
                  <span className={`voice-status voice-status-${e.status}`}>
                    {busy && <span className="spinner spinner-sm" />} {STATUS_LABEL[e.status] || e.status}
                  </span>
                </div>
                <p className="voice-card-notes">{e.notes}</p>
                <dl className="voice-card-meta">
                  <div><dt>Languages</dt><dd>{e.languages}</dd></div>
                  <div><dt>GPU memory</dt><dd>{e.vram}</dd></div>
                  <div><dt>License</dt><dd>{e.license}{needsLicense && <span className="voice-nc">non-commercial</span>}</dd></div>
                </dl>
                {e.error && <div className="voice-card-error">{e.error}</div>}

                <div className="voice-card-actions">
                  {(e.status === 'not_installed' || e.status === 'install_failed') && (
                    <>
                      {needsLicense && (
                        <label className="voice-accept">
                          <input
                            type="checkbox"
                            checked={!!accepted[e.id]}
                            onChange={(ev) => setAccepted((a) => ({ ...a, [e.id]: ev.target.checked }))}
                          />
                          I accept the {e.license} license (personal, non-commercial use)
                        </label>
                      )}
                      <button
                        className="btn btn-sm btn-primary"
                        disabled={needsLicense && !accepted[e.id]}
                        onClick={() => act(`engines/${e.id}/install`, { acceptLicense: !!accepted[e.id] })}
                      >
                        {e.status === 'install_failed' ? 'Retry install' : 'Install'}
                      </button>
                    </>
                  )}
                  {(e.status === 'installed' || e.status === 'error') && (
                    <button className="btn btn-sm btn-primary" onClick={() => act(`engines/${e.id}/activate`)}>
                      {e.status === 'error' ? 'Restart' : 'Use this model'}
                    </button>
                  )}
                  {e.status === 'active' && !e.fixed && (
                    <button className="btn btn-sm btn-outline" onClick={() => act('deactivate')}>Stop</button>
                  )}
                  {e.status !== 'not_installed' && !e.fixed && (
                    <button className="btn btn-sm btn-outline" onClick={() => toggleLog(e.id)}>
                      {logs[e.id] != null ? 'Hide log' : 'Install log'}
                    </button>
                  )}
                </div>
                {logs[e.id] != null && <pre className="voice-log">{logs[e.id]}</pre>}
              </div>
            );
          })}
        </div>

        {data?.configured && (
          <p className="voice-footnote">
            Each model downloads its weights the first time it's activated, which can take several minutes.
            Only one model is loaded at a time. Use transitions on podcasts for your own listening, and don't
            share audio that puts words in a real person's voice without their consent.
          </p>
        )}
      </div>
    </div>
  );
}

export default VoiceModelsPage;
