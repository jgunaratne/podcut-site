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
| `TRANSITION_VOICE` | `auto`, `local`, `elevenlabs` or `off` for smooth-transition voices |
| `VOICE_CLONE_SERVER` | URL of `voice-server/` running on your machine |
| `VOICE_SERVER_TOKEN` | Optional shared secret for the voice server |
| `ELEVENLABS_API_KEY` | Use ElevenLabs voice cloning for transitions |
| `ELEVENLABS_MODEL` | ElevenLabs TTS model (default `eleven_multilingual_v2`) |
| `GPU_SERVER` | Base URL of the transcription server |
| `PORT` | API port (default `3001`) |

Authenticate to Vertex AI with `gcloud auth application-default login`.

### How smart cuts work

1. The episode must be transcribed first (the UI does this automatically if needed).
2. `POST /api/cut` sends the numbered, timestamped transcript plus your preferences to the cut model, which returns ranked sections as transcript line ranges.
3. `server/lib/cutPlanner.js` fits those sections to the target length — highest priority first, trimming or extending on segment boundaries so clips never start mid-sentence.
4. ffmpeg renders the clips into one MP3 with short fades between them, saved under `server/data/cuts/` and served from `/api/cuts/:id/audio`.

Cuts are cached per episode, length and preference text; **Redo** asks Gemini for a fresh edit.

### Smooth transitions (optional)

Tick **Smooth transitions** on a cut and, where a jump between clips would feel abrupt, Gemini writes a
short bridge line ("Later on, we got into…") for the host to say. A clone of the host's voice, built from a
clean 12–40 s stretch of the episode that Gemini picks, reads it. Joins also get longer fades and loudness
levelling. Bridges only signpost what comes next; they are shown as "AI voice transition" in the chapter
list, and the MP3 is tagged as containing AI-generated transitions. If the voice can't be generated, the
cut still completes without spoken bridges.

Voices come from either:

- **Your own machine** — run `voice-server/start.sh` on a GPU box, set `VOICE_CLONE_SERVER`, then open
  **Voices** in the app to install and switch models. Each model lives in its own virtualenv. You can also
  install from the shell with `voice-server/install.sh` (interactive menu).

  | Model | License | Notes |
  | --- | --- | --- |
  | Chatterbox (default) | MIT | English; watermarked output |
  | Chatterbox Multilingual | MIT | 23 languages |
  | Qwen3-TTS 1.7B / 0.6B | Apache-2.0 | 10 languages, 6–8 GB / 4–6 GB VRAM |
  | F5-TTS v1 | CC-BY-NC weights | Non-commercial |
  | XTTS-v2 | Coqui Public Model License | Non-commercial |

- **ElevenLabs** — set `ELEVENLABS_API_KEY`. Each cut creates a temporary Instant Voice Clone and deletes
  it afterwards.

`TRANSITION_VOICE=auto` (default) uses the local server when configured, otherwise ElevenLabs.
Set `VOICE_SERVER_TOKEN` on both sides if the voice server is reachable by other machines on your network.

Only clone voices for your own listening, and don't share audio that puts words in a real person's voice
without their consent; ElevenLabs' terms also require you to have the rights to any voice you clone.

## License

MIT — see [LICENSE](LICENSE).
