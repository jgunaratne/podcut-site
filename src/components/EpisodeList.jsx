import { usePlayer } from '../App.jsx';
import { Link } from 'react-router-dom';
import { formatDuration } from '../utils/format.js';

// Transcripts, summaries and cuts live on each episode's own page.
function EpisodeList({ episodes, podcast, feedUrl, artworkUrl, artistName, podcastName }) {
  const { currentEpisode, playEpisode } = usePlayer();

  const handlePlay = (episode) => {
    playEpisode(episode, podcast);
  };

  const formatDate = (dateStr) => {
    try {
      return new Date(dateStr).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    } catch { return dateStr; }
  };

  return (
    <div>
      <div className="episode-list-header">
        Episodes <span className="count">({episodes.length})</span>
      </div>
      <p className="episode-list-hint">Pick an episode to make a shorter version of it.</p>
      <div className="episode-list">
      {episodes.map((episode) => {
        const href = `/podcast/${podcast.collectionId}/episode/${episode.id}?feedUrl=${encodeURIComponent(feedUrl || '')}&art=${encodeURIComponent(artworkUrl || podcast.image || '')}&artist=${encodeURIComponent(artistName || podcast.author || '')}&name=${encodeURIComponent(podcastName || podcast.title || '')}`;
        return (
        <div key={episode.id} className="episode-row">
          <div className={`episode-item ${currentEpisode?.id === episode.id ? 'playing' : ''}`}>
            <button
              className="episode-play-btn"
              onClick={() => handlePlay(episode)}
              disabled={!episode.audioUrl}
              title={episode.audioUrl ? 'Play the full episode' : 'No audio for this episode'}
              aria-label={episode.audioUrl ? `Play ${episode.title}` : 'No audio for this episode'}
            >
              {currentEpisode?.id === episode.id ? (
                <svg viewBox="0 0 20 20" fill="currentColor"><rect x="5" y="4" width="3.5" height="12" rx="1" /><rect x="11.5" y="4" width="3.5" height="12" rx="1" /></svg>
              ) : (
                <svg viewBox="0 0 20 20" fill="currentColor"><path d="M6 4.5v11l10-5.5L6 4.5z" /></svg>
              )}
            </button>
            <div className="episode-info">
              <Link
                to={href}
                className="episode-title episode-title-link"
              >
                {episode.title}
              </Link>
              <div className="episode-meta">
                <span>{formatDate(episode.pubDate)}</span>
                {formatDuration(episode.duration) && <span>{formatDuration(episode.duration)}</span>}
              </div>
            </div>
            {episode.audioUrl && (
              <Link to={href} className="btn btn-sm btn-outline episode-shorten" aria-label={`Shorten ${episode.title}`}>
                Shorten
              </Link>
            )}
          </div>
        </div>
        );
      })}
      </div>
    </div>
  );
}

export default EpisodeList;
