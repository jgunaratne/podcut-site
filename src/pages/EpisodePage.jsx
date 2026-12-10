import { useState, useEffect } from 'react';
import { useParams, useSearchParams, Link } from 'react-router-dom';
import { usePlayer } from '../App.jsx';
import TranscriptionPanel from '../components/TranscriptionPanel.jsx';
import CutPanel, { parseDuration } from '../components/CutPanel.jsx';
import { formatDuration } from '../utils/format.js';

function EpisodePage() {
  const { podcastId, episodeId } = useParams();
  const [searchParams] = useSearchParams();
  const { currentEpisode, playEpisode, seekTo, startTranscription, pendingTranscriptions } = usePlayer();

  const [podcast, setPodcast] = useState(null);
  const [episode, setEpisode] = useState(null);
  const [loading, setLoading] = useState(true);
  const [transcription, setTranscription] = useState(null);
  const [transcribing, setTranscribing] = useState(false);
  const [showFullDesc, setShowFullDesc] = useState(false);

  const feedUrl = searchParams.get('feedUrl');
  const artworkUrl = searchParams.get('art');
  const artistName = searchParams.get('artist');
  const podcastName = searchParams.get('name');

  useEffect(() => {
    const fetchData = async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/podcast/${podcastId}?feedUrl=${encodeURIComponent(feedUrl)}&art=${encodeURIComponent(artworkUrl || '')}&artist=${encodeURIComponent(artistName || '')}&name=${encodeURIComponent(podcastName || '')}`);
        const data = await res.json();
        // Prefer Apple's artwork: feed images are often huge or hotlink-protected
        // (e.g. This American Life returns 403 to other sites' Referer).
        if (artworkUrl) data.image = artworkUrl;
        if (!data.author && artistName) data.author = artistName;
        if (!data.title && podcastName) data.title = podcastName;
        setPodcast(data);

        const ep = data.episodes?.find(e => e.id === episodeId);
        if (ep) {
          setEpisode(ep);

          try {
            const tRes = await fetch(`/api/transcriptions/${ep.id}`);
            if (tRes.ok) {
              const tData = await tRes.json();
              if (tData.status === 'completed' || tData.status === 'failed') {
                setTranscription(tData);
              } else if (tData.status === 'processing') {
                // Still running on the server (started before a reload or from another tab): follow it.
                setTranscribing(true);
                startTranscription(ep, data, { resume: true })
                  .then((t) => { if (t) setTranscription(t); })
                  .finally(() => setTranscribing(false));
              }
            }
          } catch { }
        }
      } catch (err) {
        console.error('Fetch episode error:', err);
      } finally {
        setLoading(false);
      }
    };

    if (feedUrl) fetchData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [podcastId, episodeId, feedUrl]);

  const handlePlay = () => {
    if (episode && podcast) playEpisode(episode, podcast);
  };

  const handleTranscribe = async () => {
    if (!episode) return null;
    if (transcription && transcription.status === 'completed') return transcription;
    setTranscribing(true);
    setTranscription(null);
    try {
      // Check if already transcribed
      const checkRes = await fetch(`/api/transcriptions/${episode.id}`);
      if (checkRes.ok) {
        const data = await checkRes.json();
        if (data.status === 'completed') {
          setTranscription(data);
          setTranscribing(false);
          return data;
        }
      }

      // Use global transcription tracker
      const data = await startTranscription(episode, podcast);
      if (data) setTranscription(data);
      return data;
    } catch (err) {
      console.error('Transcription error:', err);
      return null;
    } finally {
      setTranscribing(false);
    }
  };

  const handleRefreshTranscription = async () => {
    if (!episode) return;
    // Delete existing transcription and re-fire
    try {
      await fetch(`/api/transcriptions/${episode.id}`, { method: 'DELETE' });
    } catch { }
    setTranscription(null);
    setTranscribing(true);
    try {
      const data = await startTranscription(episode, podcast);
      if (data) setTranscription(data);
    } catch (err) {
      console.error('Refresh transcription error:', err);
    } finally {
      setTranscribing(false);
    }
  };

  const formatDate = (dateStr) => {
    try {
      return new Date(dateStr).toLocaleDateString('en-US', {
        weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'
      });
    } catch { return dateStr; }
  };

  if (loading) {
    return (
      <div className="page-container">
        <div className="episode-detail">
          <div className="loading-skeleton" style={{ width: '40%', height: 16, marginBottom: 20 }} />
          <div style={{ display: 'flex', gap: 28, marginBottom: 32 }}>
            <div className="loading-skeleton" style={{ width: 180, height: 180, borderRadius: 16, flexShrink: 0 }} />
            <div style={{ flex: 1 }}>
              <div className="loading-skeleton" style={{ width: '80%', height: 28, marginBottom: 12 }} />
              <div className="loading-skeleton" style={{ width: '50%', height: 16, marginBottom: 20 }} />
              <div className="loading-skeleton" style={{ width: '100%', height: 44 }} />
            </div>
          </div>
          <div className="loading-skeleton" style={{ width: '100%', height: 120 }} />
        </div>
      </div>
    );
  }

  if (!episode) {
    return (
      <div className="page-container">
        <div className="empty-state">
          <h3>Episode not found</h3>
          <p>This episode may no longer be available</p>
        </div>
      </div>
    );
  }

  const isPlaying = currentEpisode?.id === episode.id;
  const description = episode.description || '';

  return (
    <div className="page-container">
      <div className="episode-detail">
        {/* Breadcrumb */}
        <Link
          to={`/podcast/${podcastId}?feedUrl=${encodeURIComponent(feedUrl)}&art=${encodeURIComponent(artworkUrl || '')}&artist=${encodeURIComponent(artistName || '')}&name=${encodeURIComponent(podcastName || '')}`}
          className="episode-breadcrumb"
        >
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M13 4l-6 6 6 6" />
          </svg>
          {podcast?.title || 'Back to podcast'}
        </Link>

        {/* Header */}
        <div className="episode-detail-header">
          <img
            src={podcast?.image || artworkUrl}
            alt={podcast?.title}
            className="episode-detail-art"
            referrerPolicy="no-referrer"
          />
          <div className="episode-detail-info">
            <div className="episode-detail-date">{formatDate(episode.pubDate)}</div>
            <h1 className="episode-detail-title">{episode.title}</h1>
            <div className="episode-detail-podcast-name">{podcast?.title}</div>
            {episode.duration && (
              <div className="episode-detail-duration">
                <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                  <circle cx="10" cy="10" r="8" /><path d="M10 6v4l2.5 2.5" />
                </svg>
                {formatDuration(episode.duration)}
              </div>
            )}
            <div className="episode-detail-actions">
              <button className="btn btn-outline" onClick={handlePlay}>
                {isPlaying ? (
                  <>
                    <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor"><rect x="5" y="3" width="3.5" height="14" rx="1" /><rect x="11.5" y="3" width="3.5" height="14" rx="1" /></svg>
                    Playing
                  </>
                ) : (
                  <>
                    <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor"><path d="M6 3.5v13l11-6.5L6 3.5z" /></svg>
                    Play full episode
                  </>
                )}
              </button>
            </div>
          </div>
        </div>

        {/* Make it shorter: the main thing to do here */}
        {episode.audioUrl && (
          <div className="episode-detail-section episode-detail-main">
            <h2 className="episode-detail-section-title">
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="5" cy="5" r="2.5" /><circle cx="5" cy="15" r="2.5" /><path d="M7 6.5L17 15M7 13.5L17 5" />
              </svg>
              Make it shorter
            </h2>
            <p className="episode-detail-section-intro">Get a shorter version with the best parts, in the order they happen.</p>
            <CutPanel
              episode={episode}
              podcast={podcast}
              transcription={transcription}
              episodeDuration={transcription?.duration || parseDuration(episode.duration)}
              ensureTranscription={handleTranscribe}
            />
          </div>
        )}

        {/* Transcript and summary */}
        <div className="episode-detail-section">
          <h2 className="episode-detail-section-title">
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="M3 5h14M3 10h10M3 15h12" />
            </svg>
            Transcript and summary
          </h2>
          {(transcription?.status === 'completed' || transcribing || pendingTranscriptions[episode.id]) ? (
            <TranscriptionPanel
              transcription={transcription}
              loading={transcribing}
              onClose={() => { }}
              episode={episode}
              podcast={podcast}
              onRefreshTranscription={handleRefreshTranscription}
            />
          ) : (
            <div className="episode-detail-empty">
              <p>
                {transcription?.status === 'failed'
                  ? `The transcript couldn't be made${transcription.error ? ` (${transcription.error})` : ''}.`
                  : 'Read the episode as text, jump to any moment, or get a quick summary.'}
              </p>
              <button className="btn btn-outline" onClick={transcription?.status === 'failed' ? handleRefreshTranscription : handleTranscribe} disabled={!episode.audioUrl}>
                {transcription?.status === 'failed' ? 'Try again' : 'Get transcript'}
              </button>
            </div>
          )}
        </div>

        {/* Description */}
        {description && (
          <div className="episode-detail-section">
            <h2 className="episode-detail-section-title">
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M3 5h14M3 10h10M3 15h7" />
              </svg>
              About this episode
            </h2>
            <div
              className={`episode-detail-description ${showFullDesc ? 'expanded' : ''}`}
              dangerouslySetInnerHTML={{ __html: description }}
            />
            {description.length > 400 && (
              <button className="episode-desc-toggle" onClick={() => setShowFullDesc(!showFullDesc)}>
                {showFullDesc ? 'Show less' : 'Show more'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default EpisodePage;
