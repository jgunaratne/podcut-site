import { useEffect, useRef, useState } from 'react';

const clock = (sec) => {
  const t = Math.max(0, Math.round(sec));
  return t >= 3600
    ? `${Math.floor(t / 3600)}:${String(Math.floor((t % 3600) / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`
    : `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

/**
 * Progress bar with "M:SS elapsed · about M:SS left" for any Gemini / GPU job.
 * `progress` is { elapsedSec, etaSec, fraction } from the server (or computed locally); the clock
 * keeps ticking between updates, and the bar never moves backwards when the estimate changes.
 */
function JobProgress({ progress, label, startedAt, etaSec: localEta }) {
  const [, setTick] = useState(0);
  const received = useRef({ at: Date.now(), progress: null, maxFraction: 0 });
  if (progress && progress !== received.current.progress) {
    received.current = { ...received.current, at: Date.now(), progress };
  }
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);

  let elapsed = null;
  let left = null;
  if (progress) {
    const since = (Date.now() - received.current.at) / 1000;
    elapsed = (progress.elapsedSec ?? 0) + since;
    left = progress.etaSec == null ? null : Math.max(0, progress.etaSec - since);
  } else if (startedAt) {
    elapsed = (Date.now() - startedAt) / 1000;
    // Past its estimate, a job is "finishing", not at a negative countdown.
    left = localEta == null ? null : Math.max(0, localEta - elapsed);
  }
  let fraction = null;
  if (elapsed != null && left != null) {
    fraction = Math.min(0.99, elapsed / Math.max(1, elapsed + left));
    if (progress?.fraction != null) fraction = Math.max(fraction, progress.fraction);
    fraction = Math.max(fraction, received.current.maxFraction);
    received.current.maxFraction = fraction;
  }

  return (
    <div className="job-progress">
      <div
        className={`transcribe-progress ${fraction == null ? 'indeterminate' : ''}`}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={fraction == null ? undefined : Math.round(fraction * 100)}
      >
        <div className="transcribe-progress-fill" style={fraction == null ? undefined : { width: `${(fraction * 100).toFixed(1)}%` }} />
      </div>
      <div className="transcribe-progress-times">
        <span>{elapsed != null ? `${clock(elapsed)} elapsed` : ' '}</span>
        <span aria-live="off">
          {left != null
            ? (left < 1 ? 'Finishing up…' : `about ${clock(left)} left`)
            : elapsed != null ? 'Estimating time left…' : ''}
        </span>
      </div>
    </div>
  );
}

export default JobProgress;
