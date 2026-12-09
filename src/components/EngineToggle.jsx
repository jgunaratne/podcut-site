import { usePlayer } from '../App.jsx';

/** What the GPU computer can do for each kind of work, from /api/processing/status. */
export function gpuState(processing, kind) {
  const gpu = processing?.gpu;
  const host = gpu?.host ? ` (${gpu.host})` : '';
  if (kind === 'transcribe') {
    const t = gpu?.transcription;
    if (!t?.configured) return { configured: false, online: false, note: 'No GPU transcription server is set up (GPU_SERVER)' };
    return t.reachable
      ? { configured: true, online: true, note: `GPU computer${host} is online` }
      : { configured: true, online: false, note: `GPU computer${host} is offline — transcribing with Gemini until it's back` };
  }
  const v = gpu?.voice;
  if (!v?.configured) return { configured: false, online: false, note: 'No GPU voice server is set up (VOICE_CLONE_SERVER)' };
  if (v.ready) return { configured: true, online: true, note: `GPU computer${host} is online · ${v.model}` };
  return {
    configured: true,
    online: false,
    note: v.reachable
      ? `GPU computer${host} has no voice model loaded — using Gemini's voice until one is`
      : `GPU computer${host} is offline — using Gemini's voice until it's back`,
  };
}

/**
 * GPU computer ⇄ Gemini switch for one kind of work: kind="transcribe" or kind="voice".
 * Choosing the GPU computer while it's offline is allowed (it's used once it's back); the note
 * says Gemini is covering until then.
 */
function EngineToggle({ kind, label, showNote = true, disabled = false }) {
  const { engines, setEngine, processing } = usePlayer();
  const gpu = gpuState(processing, kind);
  // Without a GPU server for this kind of work there is nothing to choose: show Gemini.
  const choice = gpu.configured || !processing ? engines[kind] : 'gemini';

  return (
    <div className="engine-toggle">
      <div className="engine-row">
        {label && <span className="engine-label">{label}</span>}
        <div className="engine-segments" role="radiogroup" aria-label={label || 'Run on'}>
          <button
            type="button"
            role="radio"
            aria-checked={choice === 'gpu'}
            className={`engine-seg ${choice === 'gpu' ? 'active' : ''}`}
            onClick={() => setEngine(kind, 'gpu')}
            disabled={disabled || !gpu.configured}
            title={gpu.note}
          >
            <span className={`engine-dot ${gpu.online ? 'online' : 'offline'}`} aria-hidden="true" />
            GPU
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={choice === 'gemini'}
            className={`engine-seg ${choice === 'gemini' ? 'active' : ''}`}
            onClick={() => setEngine(kind, 'gemini')}
            disabled={disabled}
            title="Gemini, in the cloud"
          >
            Gemini
          </button>
        </div>
      </div>
      {showNote && processing && (choice === 'gpu' ? !gpu.online : !gpu.configured) && (
        <div className="engine-note">{gpu.note}</div>
      )}
    </div>
  );
}

export default EngineToggle;
