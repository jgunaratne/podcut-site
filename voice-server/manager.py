"""PodCut voice server: lists, installs and switches local voice-cloning engines,
and serves /api/clone-tts from whichever engine is active.

Run with ./start.sh (creates a tiny virtualenv for this manager on first run).
"""
import json
import os
import socket
import subprocess
import sys
import threading
import time

import httpx
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel
import uvicorn

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from engines import ENGINES  # noqa: E402  (metadata only, no ML imports)

VENVS = os.path.join(HERE, ".venvs")
LOGS = os.path.join(HERE, "logs")
STATE_FILE = os.path.join(HERE, "state.json")
os.makedirs(LOGS, exist_ok=True)

app = FastAPI(title="PodCut voice server")
TOKEN = os.environ.get("VOICE_SERVER_TOKEN")


@app.middleware("http")
async def require_token(request, call_next):
    # Optional shared secret, since this server can install packages and run models.
    if TOKEN and request.headers.get("authorization") != f"Bearer {TOKEN}":
        return Response(status_code=401, content="Unauthorized")
    return await call_next(request)
lock = threading.RLock()
installs = {}          # engine -> {"proc": Popen, "started": t}
worker = {"engine": None, "proc": None, "port": None, "error": None}


def venv_python(engine):
    return os.path.join(VENVS, ENGINES[engine]["venv"], "bin", "python")


def is_installed(engine):
    return os.path.exists(os.path.join(VENVS, ENGINES[engine]["venv"], f".installed-{engine}"))


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def save_state():
    with open(STATE_FILE, "w") as f:
        json.dump({"active": worker["engine"]}, f)


def worker_health():
    if not worker["proc"]:
        return None
    if worker["proc"].poll() is not None:
        return {"ready": False, "error": worker["error"] or f"worker exited ({worker['proc'].returncode}); see logs/worker-{worker['engine']}.log"}
    try:
        return httpx.get(f"http://127.0.0.1:{worker['port']}/health", timeout=2).json()
    except Exception:
        return {"ready": False, "error": None}  # still booting


def stop_worker():
    if worker["proc"] and worker["proc"].poll() is None:
        worker["proc"].terminate()
        try:
            worker["proc"].wait(timeout=20)
        except subprocess.TimeoutExpired:
            worker["proc"].kill()
    worker.update(engine=None, proc=None, port=None, error=None)


def start_worker(engine):
    with lock:
        stop_worker()
        port = free_port()
        env = dict(os.environ)
        if os.path.exists(os.path.join(VENVS, ENGINES[engine]["venv"], f".license-accepted-{engine}")):
            env["COQUI_TOS_AGREED"] = "1"  # user accepted the CPML at install time
        log = open(os.path.join(LOGS, f"worker-{engine}.log"), "a")
        proc = subprocess.Popen(
            [venv_python(engine), os.path.join(HERE, "worker.py"), "--engine", engine, "--port", str(port)],
            stdout=log, stderr=subprocess.STDOUT, env=env, cwd=HERE,
        )
        worker.update(engine=engine, proc=proc, port=port, error=None)
        save_state()


def engine_status(engine):
    inst = installs.get(engine)
    if inst and inst["proc"].poll() is None:
        return "installing"
    if inst and inst["proc"].returncode not in (0, None) and not is_installed(engine):
        return "install_failed"
    if not is_installed(engine):
        return "not_installed"
    if worker["engine"] == engine:
        h = worker_health() or {}
        if h.get("ready"):
            return "active"
        return "error" if h.get("error") else "loading"
    return "installed"


@app.get("/api/engines")
def list_engines():
    out = []
    for key, meta in ENGINES.items():
        item = {"id": key, **{k: v for k, v in meta.items() if k not in ("pip", "venv", "model")},
                "status": engine_status(key)}
        if item["status"] in ("error", "install_failed"):
            h = worker_health() if worker["engine"] == key else None
            item["error"] = (h or {}).get("error") or f"See voice-server/logs/install-{key}.log"
        out.append(item)
    return {"engines": out, "active": worker["engine"]}


class InstallBody(BaseModel):
    acceptLicense: bool = False


@app.post("/api/engines/{engine}/install")
def install(engine: str, body: InstallBody = InstallBody()):
    if engine not in ENGINES:
        raise HTTPException(404, "Unknown engine")
    meta = ENGINES[engine]
    if not meta["commercial_ok"] and not body.acceptLicense:
        raise HTTPException(400, f"{meta['name']} is licensed {meta['license']}; accept the license to install it")
    with lock:
        if engine_status(engine) == "installing":
            return {"status": "installing"}
        # Engines that share a virtualenv must not install at the same time.
        for other, inst in installs.items():
            if inst["proc"].poll() is None and ENGINES[other]["venv"] == meta["venv"]:
                raise HTTPException(409, f"{other} is installing into the same environment; try again shortly")
        args = ["bash", os.path.join(HERE, "install.sh"), engine]
        if body.acceptLicense:
            args.insert(2, "--accept-license")
        log = open(os.path.join(LOGS, f"install-{engine}.log"), "w")
        installs[engine] = {"proc": subprocess.Popen(args, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, cwd=HERE),
                            "started": time.time()}
    return {"status": "installing"}


@app.get("/api/engines/{engine}/log")
def install_log(engine: str):
    path = os.path.join(LOGS, f"install-{engine}.log")
    if not os.path.exists(path):
        return {"log": ""}
    with open(path, errors="replace") as f:
        return {"log": f.read()[-4000:]}


@app.post("/api/engines/{engine}/activate")
def activate(engine: str):
    if engine not in ENGINES:
        raise HTTPException(404, "Unknown engine")
    if not is_installed(engine):
        raise HTTPException(400, "Install the engine first")
    start_worker(engine)
    return {"status": "loading", "active": engine}


@app.post("/api/engines/deactivate")
def deactivate():
    with lock:
        stop_worker()
        save_state()
    return {"active": None}


@app.get("/api/health")
def health():
    h = worker_health()
    return {"active": worker["engine"], "ready": bool(h and h.get("ready")), "error": (h or {}).get("error")}


@app.post("/api/clone-tts")
async def clone_tts(
    text: str = Form(...),
    reference_audio: UploadFile = File(...),
    reference_text: str = Form(""),
    language: str = Form("en"),
):
    h = worker_health()
    if not h or not h.get("ready"):
        raise HTTPException(503, (h or {}).get("error") or "No voice engine is active and ready")
    files = {"reference_audio": (reference_audio.filename or "ref.wav", await reference_audio.read(), "audio/wav")}
    data = {"text": text, "reference_text": reference_text, "language": language}
    async with httpx.AsyncClient(timeout=600) as client:
        r = await client.post(f"http://127.0.0.1:{worker['port']}/tts", data=data, files=files)
    if r.status_code != 200:
        raise HTTPException(r.status_code, r.text[:500])
    return Response(content=r.content, media_type="audio/wav", headers={"X-Voice-Engine": worker["engine"]})


@app.on_event("startup")
def restore():
    try:
        with open(STATE_FILE) as f:
            active = json.load(f).get("active")
        if active in ENGINES and is_installed(active):
            start_worker(active)
    except FileNotFoundError:
        pass


@app.on_event("shutdown")
def shutdown():
    stop_worker()


if __name__ == "__main__":
    uvicorn.run(app, host=os.environ.get("VOICE_HOST", "0.0.0.0"), port=int(os.environ.get("VOICE_PORT", "8002")))
