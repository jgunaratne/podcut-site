import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { searchRouter } from './routes/search.js';
import { podcastRouter } from './routes/podcast.js';
import { favoritesRouter } from './routes/favorites.js';
import { transcribeRouter } from './routes/transcribe.js';
import { summarizeRouter } from './routes/summarize.js';
import { cutRouter } from './routes/cut.js';
import { voiceRouter } from './routes/voice.js';
import { processingRouter } from './routes/processing.js';
import { recentRouter } from './routes/recent.js';

const app = express();
const PORT = process.env.PORT || 3001;
const HOST = process.env.HOST; // e.g. 127.0.0.1 behind nginx; unset = all interfaces

// Optional HTTP Basic auth over the whole app (API, audio and frontend) when
// AUTH_PASSWORD is set. Any username is accepted; the browser remembers it.
const AUTH_PASSWORD = process.env.AUTH_PASSWORD || '';
if (AUTH_PASSWORD) {
  const expected = crypto.createHash('sha256').update(AUTH_PASSWORD).digest();
  app.use((req, res, next) => {
    const [scheme, encoded] = (req.headers.authorization || '').split(' ');
    if (scheme === 'Basic' && encoded) {
      const decoded = Buffer.from(encoded, 'base64').toString();
      const password = decoded.slice(decoded.indexOf(':') + 1);
      const given = crypto.createHash('sha256').update(password).digest();
      if (crypto.timingSafeEqual(given, expected)) return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="PodCut", charset="UTF-8"');
    res.status(401).send('Authentication required');
  });
}

app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Routes
app.use('/api/search', searchRouter);
app.use('/api/podcast', podcastRouter);
app.use('/api/favorites', favoritesRouter);
app.use('/api', transcribeRouter);
app.use('/api', summarizeRouter);
app.use('/api', cutRouter);
app.use('/api/voice', voiceRouter);
app.use('/api/processing', processingRouter);
app.use('/api/recent', recentRouter);

// Serve the built frontend (npm run build) when present, with an SPA fallback
// so react-router deep links like /podcast/123 load index.html.
const distDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get(/^(?!\/api\/).*/, (req, res) => res.sendFile(path.join(distDir, 'index.html')));
}

app.listen(PORT, HOST, () => {
  console.log(`PodCut server running on http://${HOST || 'localhost'}:${PORT}`);
});
