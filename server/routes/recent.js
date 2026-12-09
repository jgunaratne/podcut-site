import { Router } from 'express';
import db from '../db.js';

// Podcasts opened recently, for the home page.
export const recentRouter = Router();

db.exec(`
  CREATE TABLE IF NOT EXISTS recent_podcasts (
    collection_id INTEGER PRIMARY KEY,
    collection_name TEXT NOT NULL,
    artist_name TEXT,
    artwork_url TEXT,
    feed_url TEXT NOT NULL,
    viewed_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

/** Note that a podcast was opened (called whenever its feed is loaded). */
export function recordRecent({ collectionId, name, artist, artwork, feedUrl }) {
  if (!Number.isFinite(collectionId) || !name || !feedUrl) return;
  db.prepare(`
    INSERT INTO recent_podcasts (collection_id, collection_name, artist_name, artwork_url, feed_url, viewed_at)
    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(collection_id) DO UPDATE SET
      collection_name = excluded.collection_name,
      artist_name = COALESCE(NULLIF(excluded.artist_name, ''), artist_name),
      artwork_url = COALESCE(artwork_url, excluded.artwork_url),
      feed_url = excluded.feed_url,
      viewed_at = CURRENT_TIMESTAMP
  `).run(collectionId, name, artist || null, artwork || null, feedUrl);
}

recentRouter.get('/', (req, res) => {
  const rows = db.prepare('SELECT * FROM recent_podcasts ORDER BY viewed_at DESC LIMIT 12').all();
  res.json({
    results: rows.map((r) => ({
      collectionId: r.collection_id,
      collectionName: r.collection_name,
      artistName: r.artist_name || '',
      artworkUrl600: r.artwork_url || '',
      feedUrl: r.feed_url,
    })),
  });
});
