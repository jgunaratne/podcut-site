import { Router } from 'express';

export const searchRouter = Router();

// Apple's top podcasts chart, with feed URLs from the lookup API. Cached: the chart changes daily.
// Apple's endpoints are sometimes slow, so it's fetched at startup, retried, and a stale chart is
// served while a fresh one loads.
const TOP_TTL_MS = 6 * 60 * 60 * 1000;
let topCache = { at: 0, results: [] };
let topLoading = null;

async function fetchJson(url) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function loadTop() {
  topLoading ||= (async () => {
    const chart = await fetchJson('https://rss.marketingtools.apple.com/api/v2/us/podcasts/top/24/podcasts.json');
    const ids = (chart.feed?.results || []).map((p) => p.id);
    if (!ids.length) throw new Error('Empty chart');
    const lookup = await fetchJson(`https://itunes.apple.com/lookup?id=${ids.join(',')}`);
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
    if (!results.length) throw new Error('No feeds found for the chart');
    topCache = { at: Date.now(), results };
    return results;
  })().catch((err) => {
    console.error('Top podcasts error:', err.message);
    throw err;
  }).finally(() => { topLoading = null; });
  return topLoading;
}

loadTop().catch(() => { }); // warm the cache at startup

searchRouter.get('/top', async (req, res) => {
  const fresh = Date.now() - topCache.at < TOP_TTL_MS;
  if (topCache.results.length) {
    if (!fresh) loadTop().catch(() => { }); // refresh in the background
    return res.json({ results: topCache.results });
  }
  try {
    res.json({ results: await loadTop() });
  } catch {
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
