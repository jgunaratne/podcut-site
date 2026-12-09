import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(__dirname, 'data', 'podcut.db');

const db = new Database(DB_PATH);

// Enable WAL mode for better concurrent performance
db.pragma('journal_mode = WAL');

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS favorites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    collection_id INTEGER UNIQUE NOT NULL,
    collection_name TEXT NOT NULL,
    artist_name TEXT,
    artwork_url TEXT,
    feed_url TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS transcriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    episode_id TEXT UNIQUE NOT NULL,
    podcast_id INTEGER,
    episode_title TEXT,
    text TEXT,
    segments TEXT,
    language TEXT,
    duration REAL,
    processing_time REAL,
    summary TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// Migration: add summary column if it doesn't exist
try {
  db.prepare("SELECT summary FROM transcriptions LIMIT 1").get();
} catch {
  db.exec("ALTER TABLE transcriptions ADD COLUMN summary TEXT");
}

// Migration: add status and error columns for async transcription
try {
  db.prepare("SELECT status FROM transcriptions LIMIT 1").get();
} catch {
  db.exec("ALTER TABLE transcriptions ADD COLUMN status TEXT DEFAULT 'completed'");
  db.exec("ALTER TABLE transcriptions ADD COLUMN error TEXT");
}

// Migration: progress text while transcribing, and which engine produced the transcript
for (const col of ['stage', 'engine', 'progress']) {
  try {
    db.prepare(`SELECT ${col} FROM transcriptions LIMIT 1`).get();
  } catch {
    db.exec(`ALTER TABLE transcriptions ADD COLUMN ${col} TEXT`);
  }
}

// Transcription jobs run in-process too; a restart orphans any that were running.
db.prepare(`UPDATE transcriptions SET status = 'failed', error = 'Interrupted by server restart' WHERE status = 'processing'`).run();

// Smart cuts: Gemini-edited, shorter versions of an episode
db.exec(`
  CREATE TABLE IF NOT EXISTS cuts (
    id TEXT PRIMARY KEY,
    episode_id TEXT NOT NULL,
    episode_title TEXT,
    target_minutes REAL NOT NULL,
    preferences TEXT,
    smooth INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'processing',
    stage TEXT,
    error TEXT,
    overview TEXT,
    clips TEXT,
    duration REAL,
    file_path TEXT,
    warning TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_cuts_episode ON cuts(episode_id);
`);

// How long each kind of work took, for time estimates. `scale` is what the work grows with
// (episode minutes, cut minutes, number of voice lines…), so estimates use seconds per unit.
db.exec(`
  CREATE TABLE IF NOT EXISTS job_timings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    seconds REAL NOT NULL,
    scale REAL NOT NULL DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_job_timings_kind ON job_timings(kind, id);
`);

// Cut jobs run in-process, so any still "processing" at startup were interrupted.
db.prepare(`UPDATE cuts SET status = 'failed', error = 'Interrupted by server restart' WHERE status = 'processing'`).run();

export default db;
