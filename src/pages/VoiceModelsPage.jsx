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
        <h1 className="voice-page-title">Settings</h1>

        <div className="voice-setup engine-card">
          <h3>Where the work happens</h3>
          <EngineToggle kind="transcribe" label="Transcripts" />
          <EngineToggle kind="voice" label="Spoken links" />
          <p>
            <strong>GPU computer</strong> runs on your own computer with a graphics card: private, and no cloud costs.
            Its voice is a close copy of the host. <strong>Gemini</strong> runs in Google's cloud and always works;
            its voice sounds similar to the host but isn't a copy.
            If your GPU computer is off, Gemini takes over automatically.
          </p>
        </div>

        <h2 className="voice-section-title">Voices for spoken links</h2>
        <p className="voice-page-intro">
          Spoken links are read in a copy of the host's voice. Install a voice model on your GPU computer
          and choose the one to use.
        </p>

        {error && <div className="voice-error">{error}</div>}

        {data && !data.configured && (
          <div className="voice-setup">
            <h3>Connect your GPU computer</h3>
            <ol>
              <li>On the machine with the GPU, run <code>voice-server/start.sh</code> from this repo.</li>
              <li>Set <code>VOICE_CLONE_SERVER=http://&lt;that-machine&gt;:8002</code> in PodCut's <code>.env</code> and restart the API.</li>
              <li>Come back here to install and choose models.</li>
            </ol>
            <p>
              {data.provider === 'elevenlabs'
                ? 'ElevenLabs is set up, so spoken links already work without a local model.'
                : data.provider === 'gemini'
                  ? 'Until then, spoken links use a Gemini voice that sounds similar to the host. Or set ELEVENLABS_API_KEY to use ElevenLabs.'
                  : 'Or set ELEVENLABS_API_KEY to use ElevenLabs voice cloning instead.'}
            </p>
          </div>
        )}

        {data?.configured && data.provider === 'elevenlabs' && (
          <div className="voice-note">Spoken links are set to use ElevenLabs (TRANSITION_VOICE), so these models aren't used.</div>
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
                      {logs[e.id] != null ? 'Hide details' : 'Show details'}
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
            A model downloads the first time you use it, which can take several minutes. Only one runs at a time.
            Keep versions with spoken links for your own listening: don't share audio that puts words in a real
            person's voice without their permission.
          </p>
        )}
      </div>
    </div>
  );
}

export default VoiceModelsPage;
