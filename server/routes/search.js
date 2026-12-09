import { Router } from 'express';

export const searchRouter = Router();

// Apple's top podcasts chart, with feed URLs from the lookup API. Cached: the chart changes daily.
const TOP_TTL_MS = 6 * 60 * 60 * 1000;
let topCache = { at: 0, results: [] };

searchRouter.get('/top', async (req, res) => {
  if (Date.now() - topCache.at < TOP_TTL_MS && topCache.results.length) return res.json({ results: topCache.results });
  try {
    const chart = await fetch('https://rss.marketingtools.apple.com/api/v2/us/podcasts/top/24/podcasts.json', {
      signal: AbortSignal.timeout(10000),
    }).then((r) => r.json());
    const ids = (chart.feed?.results || []).map((p) => p.id);
    if (!ids.length) throw new Error('Empty chart');
    const lookup = await fetch(`https://itunes.apple.com/lookup?id=${ids.join(',')}`, {
      signal: AbortSignal.timeout(10000),
    }).then((r) => r.json());
    const byId = new Map((lookup.results || []).map((p) => [String(p.collectionId), p]));
    const results = ids
      .map((id) => byId.get(id))
      .filter((p) => p?.feedUrl)
      .map((p) => ({
        collectionId: p.collectionId,
        collectionName: p.collectionName,
        artistName: p.artistName,
        artworkUrl600: p.artworkUrl600,
        feedUrl: p.feedUrl,
        genres: p.genres || [],
      }));
    topCache = { at: Date.now(), results };
    res.json({ results });
  } catch (err) {
    console.error('Top podcasts error:', err.message);
    // Serve a stale chart rather than nothing.
    if (topCache.results.length) return res.json({ results: topCache.results });
    res.status(502).json({ error: 'Could not load top podcasts', results: [] });
  }
});

searchRouter.get('/', async (req, res) => {
  try {
    const { q } = req.query;
    if (!q) return res.json({ results: [] });

    const url = `https://itunes.apple.com/search?media=podcast&term=${encodeURIComponent(q)}&limit=20`;
    const response = await fetch(url);
    const data = await response.json();

    const results = data.results.map(p => ({
      collectionId: p.collectionId,
      collectionName: p.collectionName,
      artistName: p.artistName,
      artworkUrl600: p.artworkUrl600,
      feedUrl: p.feedUrl,
      genres: p.genres || [],
      trackCount: p.trackCount,
    }));

    res.json({ results });
  } catch (err) {
    console.error('Search error:', err);
    res.status(500).json({ error: 'Search failed' });
  }
});
