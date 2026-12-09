import 'dotenv/config';
import express from 'express';
import cors from 'cors';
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

const app = express();
const PORT = process.env.PORT || 3001;
const HOST = process.env.HOST; // e.g. 127.0.0.1 behind nginx; unset = all interfaces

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
