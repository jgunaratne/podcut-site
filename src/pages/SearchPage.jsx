import { useState, useEffect, useRef } from 'react';
import PodcastCard from '../components/PodcastCard.jsx';

function SearchPage() {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const debounceRef = useRef(null);

  // Shown before anything is searched: podcasts opened recently, and Apple's top chart.
  const [recent, setRecent] = useState([]);
  const [top, setTop] = useState(null); // null while loading
  const [topFailed, setTopFailed] = useState(false);
  const loadTop = () => {
    setTop(null);
    setTopFailed(false);
    fetch('/api/search/top')
      .then((r) => r.json())
      .then((d) => {
        setTop(d.results || []);
        if (!d.results?.length) setTopFailed(true);
      })
      .catch(() => { setTop([]); setTopFailed(true); });
  };
  useEffect(() => {
    fetch('/api/recent').then((r) => r.json()).then((d) => setRecent(d.results || [])).catch(() => { });
    loadTop();
  }, []);
  const browsing = !query.trim();

  useEffect(() => {
    if (!query.trim()) {
      setResults([]);
      setSearched(false);
      return;
    }

    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
        const data = await res.json();
        setResults(data.results || []);
        setSearched(true);
      } catch (err) {
        console.error('Search error:', err);
      } finally {
        setLoading(false);
      }
    }, 400);

    return () => clearTimeout(debounceRef.current);
  }, [query]);

  return (
    <div className="page-container">
      {!searched && (
        <div className="search-hero">
          <h2>Make any podcast shorter</h2>
          <p>Find a show, pick an episode, and get a 5, 10 or 20-minute version with the best parts.</p>
        </div>
      )}
      <div className="search-bar-wrapper">
        <svg className="search-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <circle cx="9" cy="9" r="6" />
          <path d="M13.5 13.5L17 17" />
        </svg>
        <input
          type="text"
          className="search-bar"
          placeholder="Search for a podcast by name"
          value={query}
          aria-label="Search for a podcast"
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
        />
        {loading && (
          <div className="search-spinner">
            <div className="spinner" />
          </div>
        )}
      </div>

      {browsing && recent.length > 0 && (
        <section className="home-section">
          <h3 className="home-section-title">Pick up where you left off</h3>
          <div className="podcast-grid">
            {recent.map((podcast) => (
              <PodcastCard key={podcast.collectionId} podcast={podcast} />
            ))}
          </div>
        </section>
      )}

      {browsing && (
        <section className="home-section">
          <h3 className="home-section-title">Popular right now</h3>
          {topFailed && (
            <div className="home-section-error">
              Couldn't load popular podcasts.
              <button className="btn btn-sm btn-outline" onClick={loadTop}>Try again</button>
            </div>
          )}
          <div className="podcast-grid">
            {top === null
              ? [1, 2, 3, 4, 5, 6].map((i) => (
                <div key={i} style={{ borderRadius: 16, overflow: 'hidden' }}>
                  <div className="loading-skeleton" style={{ width: '100%', aspectRatio: '1', marginBottom: 8 }} />
                  <div className="loading-skeleton" style={{ width: '80%', height: 16, margin: '8px 14px' }} />
                </div>
              ))
              : top.map((podcast) => (
                <PodcastCard key={podcast.collectionId} podcast={podcast} />
              ))}
          </div>
        </section>
      )}

      {!browsing && results.length > 0 && (
        <div className="podcast-grid">
          {results.map(podcast => (
            <PodcastCard key={podcast.collectionId} podcast={podcast} />
          ))}
        </div>
      )}

      {searched && !loading && results.length === 0 && (
        <div className="empty-state">
          <svg viewBox="0 0 80 80" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <circle cx="35" cy="35" r="22" />
            <path d="M50 50l18 18" />
          </svg>
          <h3>No podcasts match “{query.trim()}”</h3>
          <p>Check the spelling, or try the show's name or host.</p>
        </div>
      )}
    </div>
  );
}

export default SearchPage;
