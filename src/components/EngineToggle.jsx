import { usePlayer } from '../App.jsx';

/**
 * GPU computer ⇄ Gemini switch. Choosing the GPU computer while it's offline is allowed (it will
 * be used as soon as it comes back); until then work runs on Gemini, and the dot says so.
 */
function EngineToggle({ compact = false }) {
  const { engine, setEngine, processing, effectiveEngine } = usePlayer();
  const gpu = processing?.gpu;
  const gpuConfigured = !!gpu?.configured;
  const online = !!gpu?.online;

  const gpuTitle = !gpuConfigured
    ? 'No GPU computer is set up'
    : online
      ? `GPU computer${gpu.host ? ` (${gpu.host})` : ''} is online${gpu.voice?.model ? ` · voice model ${gpu.voice.model}` : ''}`
      : `GPU computer${gpu.host ? ` (${gpu.host})` : ''} is offline — Gemini is used until it's back`;

  return (
    <div className={`engine-toggle ${compact ? 'compact' : ''}`}>
      <div className="engine-segments" role="radiogroup" aria-label="Run AI work on">
        <button
          type="button"
          role="radio"
          aria-checked={engine === 'gpu'}
          className={`engine-seg ${engine === 'gpu' ? 'active' : ''}`}
          onClick={() => setEngine('gpu')}
          disabled={!gpuConfigured}
          title={gpuTitle}
        >
          <span className={`engine-dot ${online ? 'online' : 'offline'}`} aria-hidden="true" />
          {compact ? 'GPU' : 'GPU computer'}
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={engine === 'gemini'}
          className={`engine-seg ${engine === 'gemini' ? 'active' : ''}`}
          onClick={() => setEngine('gemini')}
          title="Gemini, in the cloud"
        >
          Gemini
        </button>
      </div>
      {!compact && engine === 'gpu' && effectiveEngine === 'gemini' && (
        <div className="engine-note">{gpuTitle}</div>
      )}
    </div>
  );
}

export default EngineToggle;
