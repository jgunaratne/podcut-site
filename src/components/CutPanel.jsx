import { useState, useEffect, useRef, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { usePlayer } from '../App.jsx';
import JobProgress from './JobProgress.jsx';

const PRESETS = [5, 10, 15, 20, 30, 45, 60];
const PREFS_KEY = 'podcut-cut-prefs';
const STAGE_LABEL = {
  queued: 'Getting started…',
  transcribing: 'Transcribing the episode…',
  downloading: 'Getting the audio…',
  planning: 'Choosing the best parts…',
  transitions: 'Writing the spoken links…',
  voice: 'Recording the spoken links…',
  rendering: 'Putting it together…',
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
          addToast({ type: 'success', title: `Your ${data.targetMinutes}-minute version is ready`, message: episode.title });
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
    title: `${episode.title} · ${cut.targetMinutes}-min version`,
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

  const minutesLabel = validMinutes ? `${effectiveMinutes}-minute` : '';
  const playingCut = (cut) => currentEpisode?.id === `cut-${cut.cutId}`;

  return (
    <div className="cut-panel">
      <div className="cut-field">
        <div className="cut-label">How long should it be?</div>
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
              placeholder="Other"
              value={customMinutes}
              disabled={busy}
              onChange={(e) => setCustomMinutes(e.target.value)}
              aria-label="Other length, in minutes"
            />
            <span>min</span>
          </div>
        </div>
        {episodeDuration > 0 && (
          <div className="cut-hint">
            {!validMinutes && customMinutes !== ''
              ? `Pick a length between 1 and ${maxMinutes} minutes.`
              : `The full episode is ${formatTime(episodeDuration)}.`}
          </div>
        )}
      </div>

      <div className="cut-field">
        <label className="cut-label" htmlFor="cut-interests">
          Anything to focus on? <span className="cut-optional">Optional</span>
        </label>
        <textarea
          id="cut-interests"
          className="cut-textarea"
          rows={2}
          placeholder="For example: keep the parts about money, skip the personal stories"
          value={interests}
          disabled={busy}
          onChange={(e) => setInterests(e.target.value)}
        />
        <div className="cut-hint">Leave it blank to keep the best parts of the whole episode.</div>
      </div>

      <label className={`cut-smooth ${smoothOption && !smoothOption.available ? 'unavailable' : ''}`}>
        <input
          type="checkbox"
          checked={smoothOn}
          disabled={busy || !smoothOption?.available}
          onChange={(e) => setSmooth(e.target.checked)}
        />
        <span className="cut-smooth-text">
          <span className="cut-smooth-title">Add spoken links between parts</span>
          <span className="cut-hint">
            {smoothOption && !smoothOption.available ? (
              <>Not available right now. <Link to="/settings">Set up a voice in Settings</Link></>
            ) : (
              <>A short line in the host's voice introduces each new part, so it flows like one show. Made with an AI voice. Takes a little longer.</>
            )}
          </span>
        </span>
      </label>

      <div className="cut-actions">
        <button className="btn btn-primary btn-lg" onClick={() => createCut(false)} disabled={!validMinutes || busy || !episode?.audioUrl}>
          {busy ? (
            <><span className="spinner spinner-sm" /> {STAGE_LABEL[job?.stage] || 'Working…'}</>
          ) : (
            <>
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="5" cy="5" r="2.5" /><circle cx="5" cy="15" r="2.5" /><path d="M7 6.5L17 15M7 13.5L17 5" />
              </svg>
              {validMinutes ? `Make ${minutesLabel} version` : 'Make short version'}
            </>
          )}
        </button>
        {!busy && !hasTranscript && (
          <div className="cut-hint">The first time takes a little longer: the episode is transcribed first.</div>
        )}
        {busy && <div className="cut-hint">You can leave this page. It keeps going, and it'll be here when you come back.</div>}
      </div>

      {busy && job?.status === 'processing' && (
        <JobProgress progress={job.progress} label="Progress" />
      )}

      {error && <div className="summary-error"><p>Something went wrong: {error}</p></div>}

      {activeCut && (
        <div className="cut-result">
          <div className="cut-result-header">
            <div>
              <div className="cut-result-title">Your {activeCut.targetMinutes}-minute version</div>
              <div className="cut-result-meta">
                {formatTime(activeCut.duration)} long{activeCut.smooth ? ' · with spoken links' : ''}
                {activeCut.preferences && <> · focus: “{activeCut.preferences}”</>}
              </div>
            </div>
            <div className="cut-result-buttons">
              <button className="btn btn-sm btn-primary" onClick={() => playEpisode(cutEpisode(activeCut), podcast)}>
                {playingCut(activeCut) ? 'Playing' : (
                  <><svg width="12" height="12" viewBox="0 0 20 20" fill="currentColor"><path d="M6 3.5v13l11-6.5L6 3.5z" /></svg> Play</>
                )}
              </button>
              <a className="btn btn-sm btn-outline" href={`${activeCut.audioUrl}?download=1`}>Download</a>
              <button
                className="btn btn-sm btn-outline"
                onClick={() => createCut(true, { minutes: activeCut.targetMinutes, preferences: activeCut.preferences, smooth: activeCut.smooth })}
                disabled={busy}
                title="Make it again with the same settings. The parts chosen may be different."
              >Try again</button>
            </div>
          </div>
          {activeCut.overview && <p className="cut-overview">{activeCut.overview}</p>}
          {activeCut.warning && <p className="cut-warning">{activeCut.warning}</p>}
          <details className="cut-parts">
            <summary>
              What's in it: {activeCut.clips.filter((c) => c.type !== 'bridge').length} parts
              <span className="cut-optional">Click a part to jump to it</span>
            </summary>
          <ol className="cut-clips">
            {activeCut.clips.map((clip, i) => clip.type === 'bridge' ? (
              <li key={i} className="cut-clip cut-bridge" onClick={() => seekTo(clip.outStart, cutEpisode(activeCut), podcast)}>
                <span className="segment-time">{formatTime(clip.outStart)}</span>
                <span className="cut-clip-body">
                  <span className="cut-bridge-text">“{clip.text}”</span>
                  <span className="cut-clip-source">Spoken link · AI voice</span>
                </span>
              </li>
            ) : (
              <li key={i} className="cut-clip" onClick={() => seekTo(clip.outStart, cutEpisode(activeCut), podcast)}>
                <span className="segment-time">{formatTime(clip.outStart)}</span>
                <span className="cut-clip-body">
                  <span className="cut-clip-title">{clip.title || 'Untitled part'}</span>
                  {clip.reason && <span className="cut-clip-reason">{clip.reason}</span>}
                  <span className="cut-clip-source">
                    From {formatTime(clip.start)} in the full episode
                  </span>
                </span>
              </li>
            ))}
          </ol>
          </details>
        </div>
      )}

      {otherCuts.length > 0 && (
        <div className="cut-history">
          <div className="cut-label">Your other versions</div>
          {otherCuts.map((c) => (
            <div key={c.cutId} className="cut-history-item">
              <button className="cut-history-open" onClick={() => setJob(c)} title="Show this version">
                <strong>{c.targetMinutes} minutes</strong>
                {c.smooth ? ' · spoken links' : ''}{c.preferences ? ` · “${c.preferences}”` : ''}
              </button>
              <button className="btn btn-sm btn-outline" onClick={() => playEpisode(cutEpisode(c), podcast)}>
                {playingCut(c) ? 'Playing' : 'Play'}
              </button>
              <button className="btn btn-sm btn-quiet" onClick={() => { if (window.confirm('Delete this version?')) removeCut(c); }}>Delete</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default CutPanel;
