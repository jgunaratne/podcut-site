"""Runs one voice engine inside its own virtualenv. Started and stopped by manager.py."""
import argparse
import os
import sys
import tempfile
import threading

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask
import uvicorn

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from engines import load  # noqa: E402

parser = argparse.ArgumentParser()
parser.add_argument("--engine", required=True)
parser.add_argument("--port", type=int, required=True)
args = parser.parse_args()

app = FastAPI()
state = {"ready": False, "error": None, "synth": None}
lock = threading.Lock()  # one generation at a time per GPU


def warm_up():
    try:
        state["synth"] = load(args.engine)  # downloads weights on first run
        state["ready"] = True
    except Exception as exc:  # surfaced through /health
        state["error"] = f"{type(exc).__name__}: {exc}"


threading.Thread(target=warm_up, daemon=True).start()


@app.get("/health")
def health():
    return {"engine": args.engine, "ready": state["ready"], "error": state["error"]}


@app.post("/tts")
def tts(
    text: str = Form(...),
    reference_audio: UploadFile = File(...),
    reference_text: str = Form(""),
    language: str = Form("en"),
):
    if not state["ready"]:
        raise HTTPException(503, state["error"] or "Model is still loading")
    tmp = tempfile.mkdtemp(prefix="podcut-voice-")
    ref_path = os.path.join(tmp, "ref.wav")
    out_path = os.path.join(tmp, "out.wav")
    with open(ref_path, "wb") as f:
        f.write(reference_audio.file.read())
    try:
        with lock:
            state["synth"](text, ref_path, reference_text, language, out_path)
    except Exception as exc:
        raise HTTPException(500, f"{type(exc).__name__}: {exc}")

    def cleanup():
        for p in (ref_path, out_path):
            try:
                os.remove(p)
            except OSError:
                pass
        os.rmdir(tmp)

    return FileResponse(out_path, media_type="audio/wav", background=BackgroundTask(cleanup))


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")
