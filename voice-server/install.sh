#!/usr/bin/env bash
# Install voice-cloning engines for PodCut's smooth transitions.
#
#   ./install.sh                      interactive menu
#   ./install.sh chatterbox qwen3-tts install specific engines
#   ./install.sh --accept-license f5-tts   needed for non-commercial models
#
# Each engine family gets its own virtualenv in .venvs/ because their dependencies conflict.
# Set VOICE_PYTHON to choose the interpreter (Python 3.10–3.12 recommended).
set -euo pipefail
cd "$(dirname "$0")"

PY="${VOICE_PYTHON:-}"
if [ -z "$PY" ]; then
  for c in python3.11 python3.12 python3.10 python3; do
    if command -v "$c" >/dev/null 2>&1; then PY="$c"; break; fi
  done
fi
[ -n "$PY" ] || { echo "Python 3 not found (set VOICE_PYTHON)"; exit 1; }

ACCEPT=0
ENGINES=()
for a in "$@"; do
  case "$a" in
    --accept-license) ACCEPT=1 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) ENGINES+=("$a") ;;
  esac
done

meta() { # meta <engine> <field>
  "$PY" -c "import sys, engines; e = engines.ENGINES.get(sys.argv[1]); print('' if e is None else (' '.join(e[sys.argv[2]]) if isinstance(e[sys.argv[2]], list) else e[sys.argv[2]]))" "$1" "$2"
}

if [ ${#ENGINES[@]} -eq 0 ]; then
  echo "Voice-cloning engines for PodCut:"
  echo
  "$PY" - <<'EOF'
import engines
for i, (k, e) in enumerate(engines.ENGINES.items(), 1):
    flag = "" if e["commercial_ok"] else "  [non-commercial]"
    print(f"  {i}) {k:<24} {e['name']} — {e['languages']}, {e['vram']}, {e['license']}{flag}")
    print(f"     {e['notes']}")
EOF
  echo
  read -r -p "Engines to install (numbers or names, space-separated) [1]: " picks
  picks="${picks:-1}"
  mapfile -t ALL < <("$PY" -c "import engines; print('\n'.join(engines.ENGINES))")
  for p in $picks; do
    if [[ "$p" =~ ^[0-9]+$ ]]; then ENGINES+=("${ALL[$((p-1))]}"); else ENGINES+=("$p"); fi
  done
fi

mkdir -p .venvs
for ENGINE in "${ENGINES[@]}"; do
  VENV="$(meta "$ENGINE" venv)"
  [ -n "$VENV" ] || { echo "Unknown engine: $ENGINE"; exit 1; }
  if [ "$(meta "$ENGINE" commercial_ok)" != "True" ] && [ $ACCEPT -eq 0 ]; then
    echo
    echo "$ENGINE is licensed '$(meta "$ENGINE" license)' — personal / non-commercial use only."
    if [ -t 0 ]; then
      read -r -p "Accept and install? [y/N] " ok
      [[ "$ok" =~ ^[Yy] ]] || { echo "Skipping $ENGINE"; continue; }
    else
      echo "Re-run with --accept-license to install it."; exit 2
    fi
  fi

  echo
  echo "==> Installing $ENGINE into .venvs/$VENV"
  [ -x ".venvs/$VENV/bin/python" ] || "$PY" -m venv ".venvs/$VENV"
  .venvs/$VENV/bin/python -m pip install --upgrade pip wheel >/dev/null
  PKGS="$(meta "$ENGINE" pip)"
  # shellcheck disable=SC2086
  .venvs/$VENV/bin/python -m pip install fastapi "uvicorn[standard]" python-multipart $PKGS
  if [ "$(meta "$ENGINE" commercial_ok)" != "True" ]; then touch ".venvs/$VENV/.license-accepted-$ENGINE"; fi
  touch ".venvs/$VENV/.installed-$ENGINE"
  echo "==> $ENGINE installed. Model weights download on first use."
done
