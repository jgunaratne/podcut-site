#!/usr/bin/env bash
# Start the PodCut voice server (default http://0.0.0.0:8002).
# Point PodCut at it with VOICE_CLONE_SERVER=http://<this-machine>:8002
set -euo pipefail
cd "$(dirname "$0")"
PY="${VOICE_PYTHON:-python3}"
if [ ! -x .venvs/_manager/bin/python ]; then
  echo "Creating manager environment…"
  mkdir -p .venvs
  "$PY" -m venv .venvs/_manager
  .venvs/_manager/bin/python -m pip install --quiet --upgrade pip
  .venvs/_manager/bin/python -m pip install --quiet fastapi "uvicorn[standard]" python-multipart httpx
fi
exec .venvs/_manager/bin/python manager.py
