import { useState, useEffect, useRef, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { usePlayer } from '../App.jsx';
import JobProgress from './JobProgress.jsx';
import EngineToggle from './EngineToggle.jsx';

const PRESETS = [5, 10, 15, 20, 30, 45, 60];
const PREFS_KEY = 'podcut-cut-prefs';
const STAGE_LABEL = {
  queued: 'Queued…',
  planning: 'Gemini is picking the best parts…',
  downloading: 'Fetching the episode audio…',
  transitions: 'Writing transitions between clips…',
  voice: 'Recording transitions in the host’s voice…',
  rendering: 'Editing the new audio file…',
};

const loadPrefs = () => {
  try {
    return { minutes: 15, interests: '', smooth: false, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') };
  } catch {
    return { minutes: 15, interests: '', smooth: false };
  }
};
const savePrefs = (prefs) => {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { }
};

const formatTime = (seconds) => {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = (s % 60).toString().padStart(2, '0');
  return h ? `${h}:${m.toString().padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};

/** "3600", "60:00" or "1:00:00" → seconds */
export const parseDuration = (value) => {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') return value;
  const parts = String(value).split(':').map(Number);
  if (parts.some(Number.isNaN)) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
};

function CutPanel({ episode, podcast, transcription, episodeDuration, ensureTranscription }) {
  const { playEpisode, seekTo, currentEpisode, addToast, engines, processing } = usePlayer();
  const transcribeEngine = processing && !processing.gpu?.transcription?.configured ? 'gemini' : engines.transcribe;
  const engine = processing && !processing.gpu?.voice?.configured ? 'gemini' : engines.voice;
  const saved = useRef(loadPrefs()).current;
  const [minutes, setMinutes] = useState(saved.minutes);
  const [customMinutes, setCustomMinutes] = useState(PRESETS.includes(saved.minutes) ? '' : String(saved.minutes));
  const [interests, setInterests] = useState(saved.interests);
  const [smooth, setSmooth] = useState(!!saved.smooth);
  const [smoothOption, setSmoothOption] = useState(null); // { available, provider, detail }
  const [job, setJob] = useState(null);         // in-flight or most recently viewed cut
  const [cuts, setCuts] = useState([]);          // completed cuts for this episode
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const pollRef = useRef(null);

  const maxMinutes = episodeDuration ? Math.floor((episodeDuration - 30) / 60) : Infinity;
  const hasTranscript = transcription?.status === 'completed';

  const refreshCuts = useCallback(async () => {
    if (!episode?.id) return;
    try {
      const res = await fetch(`/api/cuts?episodeId=${encodeURIComponent(episode.id)}`);
      if (!res.ok) return;
      const data = await res.json();
      const list = data.cuts || [];
      setCuts(list.filter((c) => c.status === 'completed'));
      // A cut still running on the server (e.g. started before a reload): show it and follow it.
      const running = list.find((c) => c.status === 'processing');
      if (running) {
        setJob(running);
        setBusy(true);
        setInterests(running.preferences || '');
        setSmooth(!!running.smooth);
        if (PRESETS.includes(running.targetMinutes)) { setMinutes(running.targetMinutes); setCustomMinutes(''); }
        else setCustomMinutes(String(running.targetMinutes));
        poll(running.cutId);
      }
    } catch { }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episode?.id]);

  useEffect(() => {
    refreshCuts();
    return () => clearTimeout(pollRef.current);
  }, [refreshCuts]);

  // Re-check when the voice toggle flips or the GPU computer comes and goes.
  const gpuOnline = !!processing?.gpu?.online;
  const gpuVoiceReady = !!processing?.gpu?.voice?.ready;
  useEffect(() => {
    fetch(`/api/cut/options?engine=${engine}`)
      .then((r) => r.json())
      .then((d) => setSmoothOption(d.smoothTransitions || { available: false }))
      .catch(() => setSmoothOption({ available: false }));
  }, [engine, gpuOnline, gpuVoiceReady]);

  const smoothOn = smooth && !!smoothOption?.available;

  const poll = (cutId) => {
    clearTimeout(pollRef.current);
    pollRef.current = setTimeout(async () => {
      try {
        const res = await fetch(`/api/cuts/${cutId}`);
        const data = await res.json();
        setJob(data);
        if (data.status === 'processing') return poll(cutId);
        setBusy(false);
        if (data.status === 'completed') {
          addToast({ type: 'success', title: `${data.targetMinutes}-min cut ready`, message: episode.title });
          refreshCuts();
        } else if (data.status === 'failed') {
          setError(data.error || 'Cut failed');
        }
      } catch {
        poll(cutId);
      }
    }, 2000);
  };

  // If the remembered length doesn't fit this episode, fall back to the longest preset that does.
  const fittingPreset = minutes <= maxMinutes
    ? minutes
    : ([...PRESETS].reverse().find((m) => m <= maxMinutes) ?? Math.max(1, maxMinutes));
  const effectiveMinutes = customMinutes !== '' ? Number(customMinutes) : fittingPreset;
  const validMinutes = Number.isFinite(effectiveMinutes) && effectiveMinutes >= 1 && effectiveMinutes <= maxMinutes;

  const createCut = async (force = false, override = null) => {
    const targetMinutes = override?.minutes ?? effectiveMinutes;
    const preferences = override?.preferences ?? interests;
    const useSmooth = override ? !!override.smooth : smoothOn;
    if (!override && !validMinutes) return;
    if (busy) return;
    setBusy(true);
    setError(null);
    if (!override) savePrefs({ minutes: targetMinutes, interests: preferences, smooth });
    try {
      // Without a transcript the server transcribes first and then cuts, even if this page is closed.
      if (!hasTranscript) setJob({ status: 'processing', stage: 'transcribing' });
      const res = await fetch('/api/cut', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          episodeId: episode.id,
          audioUrl: episode.audioUrl,
          episodeTitle: episode.title,
          podcastTitle: podcast?.title || '',
          podcastAuthor: podcast?.author || '',
          targetMinutes,
          preferences,
          smooth: useSmooth,
          engine,
          transcribeEngine,
          podcastId: podcast?.collectionId,
          force,
        }),
      });
      const data = await res.json();
      if (!res.ok && res.status !== 202) throw new Error(data.error || 'Could not start the cut');
      setJob(data);
      if (data.stage === 'transcribing') ensureTranscription(); // show the transcription's progress too
      if (data.status === 'processing') {
        poll(data.cutId);
      } else {
        setBusy(false);
        refreshCuts();
      }
    } catch (err) {
      setError(err.message);
      setJob(null);
      setBusy(false);
    }
  };

  const cutEpisode = (cut) => ({
    id: `cut-${cut.cutId}`,
    title: `${episode.title} · ${cut.targetMinutes}-min cut`,
    audioUrl: cut.audioUrl,
    audioType: 'audio/mpeg',
  });

  const removeCut = async (cut) => {
    await fetch(`/api/cuts/${cut.cutId}`, { method: 'DELETE' }).catch(() => { });
    if (job?.cutId === cut.cutId) setJob(null);
    refreshCuts();
  };

  const activeCut = job?.status === 'completed' ? job : cuts[0];
  const otherCuts = cuts.filter((c) => c.cutId !== activeCut?.cutId);

  return (
    <div className="cut-panel">
      <div className="cut-field">
        <label className="cut-label">Length</label>
        <div className="cut-chips">
          {PRESETS.map((m) => (
            <button
              key={m}
              type="button"
              className={`cut-chip ${customMinutes === '' && fittingPreset === m ? 'active' : ''}`}
              disabled={m > maxMinutes || busy}
              onClick={() => { setMinutes(m); setCustomMinutes(''); }}
            >
              {m} min
            </button>
          ))}
          <div className={`cut-custom ${customMinutes !== '' ? 'active' : ''}`}>
            <input
              type="number"
              min="1"
              max={Number.isFinite(maxMinutes) ? maxMinutes : undefined}
              step="0.5"
              placeholder="Custom"
              value={customMinutes}
              disabled={busy}
              onChange={(e) => setCustomMinutes(e.target.value)}
              aria-label="Custom length in minutes"
            />
            <span>min</span>
          </div>
        </div>
        {episodeDuration > 0 && (
          <div className="cut-hint">
            Full episode is {formatTime(episodeDuration)}
            {!validMinutes && customMinutes !== '' && ` — choose between 1 and ${maxMinutes} minutes`}
          </div>
        )}
      </div>

      <div className="cut-field">
        <label className="cut-label" htmlFor="cut-interests">What do you want from it?</label>
        <textarea
          id="cut-interests"
          className="cut-textarea"
          rows={2}
          placeholder="e.g. Focus on the AI hardware discussion and any investing takeaways. Skip the personal stories."
          value={interests}
          disabled={busy}
          onChange={(e) => setInterests(e.target.value)}
        />
        <div className="cut-hint">Remembered for your next cut. Leave blank to keep the episode's strongest material.</div>
      </div>

      <label className={`cut-smooth ${smoothOption && !smoothOption.available ? 'unavailable' : ''}`}>
        <input
          type="checkbox"
          checked={smoothOn}
          disabled={busy || !smoothOption?.available}
          onChange={(e) => setSmooth(e.target.checked)}
        />
        <span className="cut-smooth-text">
          <span className="cut-smooth-title">Smooth transitions</span>
          <span className="cut-hint">
            Where a jump between clips would feel abrupt, a short line signposts what comes next, read in the
            host's voice (or the main speaker's, if the show has no host). Joins are also levelled and faded so the edit sounds seamless.
            {smoothOption?.available && smoothOption.detail && <> Voice: {smoothOption.detail} · <Link to="/voices">voice settings</Link></>}
            {smoothOption && !smoothOption.available && (
              <> {smoothOption.detail ? `${smoothOption.detail}. ` : 'No voice model is set up. '}
                <Link to="/voices">Set up voice models</Link></>
            )}
          </span>
        </span>
      </label>

      <div className="cut-engine">
        <EngineToggle kind="voice" label="Transition voice" disabled={busy || !smoothOn} />
      </div>

      <div className="cut-actions">
        <button className="btn btn-primary" onClick={() => createCut(false)} disabled={!validMinutes || busy || !episode?.audioUrl}>
          {busy ? (
            <><span className="spinner spinner-sm" /> {STAGE_LABEL[job?.stage] || (job?.stage === 'transcribing' ? 'Transcribing first…' : 'Working…')}</>
          ) : (
            <>
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="5" cy="5" r="2.5" /><circle cx="5" cy="15" r="2.5" /><path d="M7 6.5L17 15M7 13.5L17 5" />
              </svg>
              {hasTranscript ? `Create ${validMinutes ? effectiveMinutes : '–'}-min cut` : `Transcribe & create ${validMinutes ? effectiveMinutes : '–'}-min cut`}
            </>
          )}
        </button>
      </div>

      {busy && job?.status === 'processing' && job.stage !== 'transcribing' && (
        <JobProgress progress={job.progress} label="Cut progress" />
      )}

      {error && <div className="summary-error"><p>{error}</p></div>}

      {activeCut && (
        <div className="cut-result">
          <div className="cut-result-header">
            <div>
              <div className="cut-result-title">
                {activeCut.targetMinutes}-minute cut · {formatTime(activeCut.duration)}
                {activeCut.smooth && <span className="cut-badge">Smooth</span>}
              </div>
              {activeCut.preferences && <div className="cut-result-prefs">“{activeCut.preferences}”</div>}
            </div>
            <div className="cut-result-buttons">
              <button className="btn btn-sm btn-primary" onClick={() => playEpisode(cutEpisode(activeCut), podcast)}>
                {currentEpisode?.id === `cut-${activeCut.cutId}` ? 'Playing' : 'Play cut'}
              </button>
              <a className="btn btn-sm btn-outline" href={`${activeCut.audioUrl}?download=1`}>Download</a>
              <button
                className="btn btn-sm btn-outline"
                onClick={() => createCut(true, { minutes: activeCut.targetMinutes, preferences: activeCut.preferences, smooth: activeCut.smooth })}
                disabled={busy}
                title="Ask Gemini for a fresh edit with the same length and preferences"
              >Redo</button>
            </div>
          </div>
          {activeCut.overview && <p className="cut-overview">{activeCut.overview}</p>}
          {activeCut.warning && <p className="cut-warning">{activeCut.warning}</p>}
          <ol className="cut-clips">
            {activeCut.clips.map((clip, i) => clip.type === 'bridge' ? (
              <li key={i} className="cut-clip cut-bridge" onClick={() => seekTo(clip.outStart, cutEpisode(activeCut), podcast)}>
                <span className="segment-time">{formatTime(clip.outStart)}</span>
                <span className="cut-clip-body">
                  <span className="cut-bridge-text">“{clip.text}”</span>
                  <span className="cut-clip-source">AI voice transition</span>
                </span>
              </li>
            ) : (
              <li key={i} className="cut-clip" onClick={() => seekTo(clip.outStart, cutEpisode(activeCut), podcast)}>
                <span className="segment-time">{formatTime(clip.outStart)}</span>
                <span className="cut-clip-body">
                  <span className="cut-clip-title">{clip.title || 'Untitled section'}</span>
                  {clip.reason && <span className="cut-clip-reason">{clip.reason}</span>}
                  <span className="cut-clip-source">
                    from {formatTime(clip.start)}–{formatTime(clip.end)} of the original
                  </span>
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}

      {otherCuts.length > 0 && (
        <div className="cut-history">
          <div className="cut-label">Earlier cuts</div>
          {otherCuts.map((c) => (
            <div key={c.cutId} className="cut-history-item">
              <button className="cut-history-open" onClick={() => setJob(c)}>
                {c.targetMinutes} min · {formatTime(c.duration)}{c.smooth ? ' · smooth' : ''}{c.preferences ? ` — ${c.preferences}` : ''}
              </button>
              <button className="refresh-btn" onClick={() => playEpisode(cutEpisode(c), podcast)} title="Play">▶</button>
              <button className="refresh-btn" onClick={() => removeCut(c)} title="Delete cut">✕</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default CutPanel;
