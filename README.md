# Podcut (web)

The web companion to [Podcut](https://github.com/jgunaratne/podcut): search any podcast, play episodes, transcribe them, and get an AI summary of each one.

## Features

- **Search** the iTunes podcast directory and browse a show's episodes from its RSS feed.
- **Play** episodes in the browser.
- **Transcribe** an episode with timestamped segments cached in SQLite — on your own GPU transcription server (`GPU_SERVER`) when it is reachable, otherwise by sending the audio straight to Gemini 4 Hydrogen. No GPU required.
- **Summarize** a transcript with Gemini.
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
| `GEMINI_API_KEY` | Gemini API key ([AI Studio](https://aistudio.google.com/apikey)). The simplest setup; enough for everything |
| `VERTEX_PROJECT` | Use Vertex AI instead (when `GEMINI_API_KEY` is unset) |
| `VERTEX_LOCATION` | Vertex AI region (e.g. `us-central1`) |
| `VERTEX_CUT_LOCATION` | Optional Vertex region for the cut model (e.g. `global`) |
| `GEMINI_MODEL` | Summary model (default `gemini-4-hydrogen`; `VERTEX_MODEL` also accepted) |
| `GEMINI_CUT_MODEL` | Model that plans smart cuts, picks the host's voice and fact-checks transitions (default `gemini-4-hydrogen`; `VERTEX_CUT_MODEL` also accepted) |
| `GEMINI_JOINS_MODEL` | Model that writes the spoken transition lines from the text around each join (default `gemini-3.5-flash`) |
| `GEMINI_TRANSCRIBE_MODEL` | Model that transcribes audio when there is no GPU server (default `gemini-4-hydrogen`) |
| `GEMINI_TTS_MODEL` | Speech model for Gemini transition voices (default `gemini-3.8-flash-tts`) |
| `TRANSCRIBE_ENGINE` | `auto` (default: GPU server if reachable, else Gemini), `gpu` or `gemini` |
| `GEMINI_CHUNK_SECONDS` | Length of each audio chunk sent to Gemini (default `300`) |
| `GEMINI_TRANSCRIBE_CONCURRENCY` | Chunks transcribed in parallel (default `6`) |
| `GEMINI_TRANSCRIBE_THINKING` | Thinking budget for transcription: `0` off (default), `-1` model default, or a token count |
| `GEMINI_CHECK_MODEL` | Model that listens back to each Gemini transition to confirm it says only its line (default `gemini-3.5-flash`) |
| `FFMPEG_PATH` | Optional ffmpeg binary; defaults to the bundled `ffmpeg-static` |
| `AUDIO_CACHE_GB` | Disk space for the transcribed audio kept for cutting (default 10) |
| `TRANSITION_VOICE` | `auto`, `local`, `elevenlabs`, `gemini` or `off` for smooth-transition voices |
| `VOICE_CLONE_SERVER` | URL of `voice-server/` running on your machine |
| `VOICE_SERVER_TOKEN` | Optional shared secret for the voice server |
| `ELEVENLABS_API_KEY` | Use ElevenLabs voice cloning for transitions |
| `ELEVENLABS_MODEL` | ElevenLabs TTS model (default `eleven_multilingual_v2`) |
| `GPU_SERVER` | Optional base URL of a GPU transcription server |
| `PORT` | API port (default `3001`) |
| `HOST` | Interface to bind (default all; the systemd unit uses `127.0.0.1`) |
| `AUTH_PASSWORD` | Require this password (HTTP Basic auth, any username) for the whole app. Unset = no login |

With Vertex AI, authenticate with `gcloud auth application-default login` or a service account.

### Transcribing with Gemini

When no GPU server is configured or reachable, Gemini transcribes the audio itself:

- One ffmpeg pass decodes the episode to 16 kHz mono and finds the pauses. Each ~5-minute chunk is cut at
  a pause and sent to Gemini as soon as the decoder passes it, so transcription starts within seconds and
  six chunks run at once. A 105-minute episode takes 65–80 seconds on a Raspberry Pi 5.
- Thinking is off for transcription. In testing it added ~40% to each chunk's time without more
  accurate timestamps.
- Gemini occasionally skips a stretch of speech. Any gap over 6 s that isn't silence gets re-transcribed
  and merged back in.
- File size doesn't affect speed: Gemini processes audio at a fixed ~30 tokens per second of audio
  regardless of bitrate. The 32 kbps chunks just keep uploads quick.
- The UI shows a progress bar with time elapsed and an estimate of time left, based on past jobs and
  then on how fast chunks are coming back.

If a GPU job fails partway in `auto` mode, it falls back to Gemini. Speaker labels come from each chunk
separately, so the same person can be "Speaker 1" in one part and named in another.

### Serving on your network

`deploy/` has a systemd unit, an mDNS alias and an nginx vhost that serve the built app at
`http://podcut.local`. Run `npm run build`, then `sudo deploy/install.sh`.

The service runs as the user who ran `sudo`, from this checkout, on port 3007; override with
`PODCUT_USER` / `PODCUT_PORT` (use `sudo -E` so they pass through).

`sudo deploy/install-public.sh` also serves it on port 8087, reachable from outside once your router forwards
TCP 8087 to this host. Set `PODCUT_PUBLIC_HOST` to your hostname if you want nginx to match it, and set
`AUTH_PASSWORD` in `.env` first.

### How smart cuts work

1. The episode must be transcribed first (the UI does this automatically if needed).
2. `POST /api/cut` sends the numbered, timestamped transcript plus your preferences to the cut model. It first
   outlines the episode's arc as ordered beats (setup, each main idea as it develops, resolution and takeaways),
   then picks, for every beat, the passages that make its point most concisely. The result is a condensed version
   that follows the same arc and leaves you with the same ideas, not a highlight reel. Preferences shift emphasis
   but don't break the arc.
3. `server/lib/cutPlanner.js` fits those passages to the target length: every beat's essential passage goes in
   first (shortened proportionally if they overshoot, so later beats and the ending are never crowded out), then
   supporting passages as room allows, all on segment boundaries so clips never start mid-sentence.
   **Ads stay out:** the cut model first maps every ad break, sponsor read, promo and housekeeping stretch, and a
   keyword check catches promo codes, "brought to you by" and the like. No clip may contain, merge across or be
   padded into those lines.
4. ffmpeg renders the clips into one MP3 with short fades between them, saved under `server/data/cuts/` and served from `/api/cuts/:id/audio`.

Cuts are cached per episode, length and preference text; **Redo** asks Gemini for a fresh edit.

**Why the transcribed audio is kept:** podcast hosts insert ads dynamically, so each download of an episode can
carry different ads of different lengths, which shifts every timestamp after the first ad break. Cutting a fresh
download with an older transcript would land clips in the middle of the new ads. So the exact file each
transcript was made from is kept in `server/data/audio/` (least-recently-used files are pruned past
`AUDIO_CACHE_GB`, default 10), and cuts are made from it. If it's gone and a fresh download's length doesn't
match the transcript, that copy is re-transcribed before cutting.

### Smooth transitions (optional)

Tick **Smooth transitions** on a cut and, where a jump between clips would feel abrupt, Gemini writes a
short bridge line for a neutral narrator ("Later, Ramit and Sabrina get into…"). The narrator is never the
host: lines are third person, and any line that slips into "I" or "we" is dropped. A clone of the host's voice, built from a
clean 12–40 s stretch of the episode that Gemini picks, reads it. Joins also get longer fades and loudness
levelling. Bridges only signpost what comes next; they are shown as "AI voice transition" in the chapter
list, and the MP3 is tagged as containing AI-generated transitions. If the voice can't be generated, the
cut still completes without spoken bridges.

Voices come from either:

- **A Qwen3-TTS service** — set `VOICE_CLONE_SERVER=http://<gpu-computer>:8000` to use a running service
  with `/health`, `/v1/voices` and `/v1/clone`. PodCut detects it automatically, saves the main speaker's voice
  for the length of each cut (then deletes it), and checks every line by ear before using it.
- **Your own machine** — set `VOICE_CLONE_SERVER=http://<gpu-computer>:8002` and `VOICE_SERVER_TOKEN` in
  `.env`, then run `voice-server/deploy.sh user@<gpu-computer>` from the PodCut machine: it copies the server
  over, installs Chatterbox, and runs it as a systemd user service. Or run `voice-server/start.sh` there by
  hand. Then open **Voices** in the app to install and switch models. Each model lives in its own virtualenv. You can also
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

- **Gemini** (needs no extra setup) — not a clone. Gemini only clones a voice with a consent recording from
  its owner, so instead Gemini listens to the host sample, describes the voice (age range, pitch, accent,
  pace, delivery), designs a new synthetic voice from that description and reads the bridges with
  `gemini-3.8-flash-tts`. The TTS request contains only the words to say, and every take is transcribed
  back and regenerated if it says anything else. A bridge that still doesn't come out clean is left out.
  The designed voice is deleted after each cut. On Vertex, or if voice design
  fails, it uses the closest stock Gemini voice instead.

**GPU computer ⇄ Gemini.** The switch in the navigation bar (and on the Voices page) picks where work runs.
*GPU computer* clones the podcast's main speaker for transitions (and transcribes there if `GPU_SERVER` is
set); *Gemini* runs everything in the cloud. If the GPU computer is offline or has no model loaded, Gemini
is used automatically and the switch shows an amber dot. The choice is remembered per browser and sent with
each request; without one, `TRANSITION_VOICE=auto` uses the local server when configured, then ElevenLabs,
then Gemini.

Transitions are read in the show's host's voice (the feed's author and the transcript identify them); only when an episode has no host is the person who speaks most used. Because transitions are heard in that person's own voice, they never mention that person or say "I"/"we":
they name the topic or the other people ("Next: why separate accounts left Sabrina afraid to spend."). The voice
sample is checked by ear (Gemini) to be that one person talking with no music, and every line is fact-checked
against the transcript around its join; anything unsupported is dropped.
Set `VOICE_SERVER_TOKEN` on both sides if the voice server is reachable by other machines on your network.

Only clone voices for your own listening, and don't share audio that puts words in a real person's voice
without their consent; ElevenLabs' terms also require you to have the rights to any voice you clone.

## License

MIT — see [LICENSE](LICENSE).
