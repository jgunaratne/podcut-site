# Podcut (web)

The web companion to [Podcut](https://github.com/jgunaratne/podcut): search any podcast, play episodes, transcribe them, and get an AI summary of each one.

## Features

- **Search** the iTunes podcast directory and browse a show's episodes from its RSS feed.
- **Play** episodes in the browser.
- **Transcribe** an episode through a separate GPU transcription server (`GPU_SERVER`, `POST /api/transcribe`), with timestamped segments cached in SQLite.
- **Summarize** a transcript with Gemini on Vertex AI.
- **Smart Cut** an episode down to 5, 10, 15, 20, 30, 45 or 60 minutes (or any custom length). Tell it what you care about and Gemini 4 Hydrogen picks the most relevant sections from the timestamped transcript; the server stitches them into a new MP3 with ffmpeg, with chapter markers that link back to the original timestamps. Your length and interests are remembered for the next cut.
- **Favorites** for quick access to the shows you follow.

## Stack

React 19 and Vite on the front end; Express 5 with `better-sqlite3` on the back end (`server/`).

## Running locally

```bash
npm install
cp .env.example .env   # or create .env with the variables below
npm run dev            # API on :3001, Vite dev server alongside it
```

| Variable | Purpose |
| --- | --- |
| `VERTEX_PROJECT` | Google Cloud project for Vertex AI |
| `VERTEX_LOCATION` | Vertex AI region (e.g. `us-central1`) |
| `VERTEX_MODEL` | Summary model (default `gemini-2.5-flash`) |
| `VERTEX_CUT_MODEL` | Model that plans smart cuts (default `gemini-4-hydrogen`) |
| `VERTEX_CUT_LOCATION` | Optional region for the cut model, if it differs from `VERTEX_LOCATION` (e.g. `global`) |
| `FFMPEG_PATH` | Optional ffmpeg binary; defaults to the bundled `ffmpeg-static` |
| `GPU_SERVER` | Base URL of the transcription server |
| `PORT` | API port (default `3001`) |

Authenticate to Vertex AI with `gcloud auth application-default login`.

### How smart cuts work

1. The episode must be transcribed first (the UI does this automatically if needed).
2. `POST /api/cut` sends the numbered, timestamped transcript plus your preferences to the cut model, which returns ranked sections as transcript line ranges.
3. `server/lib/cutPlanner.js` fits those sections to the target length — highest priority first, trimming or extending on segment boundaries so clips never start mid-sentence.
4. ffmpeg renders the clips into one MP3 with short fades between them, saved under `server/data/cuts/` and served from `/api/cuts/:id/audio`.

Cuts are cached per episode, length and preference text; **Redo** asks Gemini for a fresh edit.

## License

MIT — see [LICENSE](LICENSE).
