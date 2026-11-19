# Podcut (web)

The web companion to [Podcut](https://github.com/jgunaratne/podcut): search any podcast, play episodes, transcribe them, and get an AI summary of each one.

## Features

- **Search** the iTunes podcast directory and browse a show's episodes from its RSS feed.
- **Play** episodes in the browser.
- **Transcribe** an episode through a separate GPU transcription server (`GPU_SERVER`, `POST /api/transcribe`), with timestamped segments cached in SQLite.
- **Summarize** a transcript with Gemini on Vertex AI.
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
| `GPU_SERVER` | Base URL of the transcription server |
| `PORT` | API port (default `3001`) |

Authenticate to Vertex AI with `gcloud auth application-default login`.

## License

MIT — see [LICENSE](LICENSE).
