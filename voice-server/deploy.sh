#!/usr/bin/env bash
# Deploy the voice server to a GPU computer and run it there as a service.
#
#   voice-server/deploy.sh [user@]host [engine]      (engine defaults to chatterbox)
#
# Run from the machine that serves PodCut. It:
#   1. copies voice-server/ to ~/podcut-voice-server on the GPU computer,
#   2. installs the engine there (its own virtualenv; downloads PyTorch, so it takes a while),
#   3. installs a systemd user service that starts the server on boot (port 8002),
#      protected by the VOICE_SERVER_TOKEN from PodCut's .env,
#   4. loads the engine, so PodCut's "GPU computer" setting can use it straight away.
set -euo pipefail
cd "$(dirname "$0")"

HOST="${1:?usage: deploy.sh [user@]host [engine]}"
ENGINE="${2:-chatterbox}"
TOKEN="$(grep -E '^VOICE_SERVER_TOKEN=' ../.env 2>/dev/null | cut -d= -f2- || true)"
[ -n "$TOKEN" ] || { echo "Set VOICE_SERVER_TOKEN in PodCut's .env first"; exit 1; }
PORT="${VOICE_PORT:-8002}"

echo "→ Copying voice-server to $HOST"
rsync -az --delete \
  --exclude .venvs --exclude logs --exclude state.json --exclude __pycache__ --exclude deploy.sh \
  ./ "$HOST:podcut-voice-server/"

echo "→ Installing $ENGINE and the service on $HOST"
# The token goes over stdin, never on a command line where `ps` could show it.
ssh "$HOST" "ENGINE='$ENGINE' PORT='$PORT' bash -s" <<EOF
set -euo pipefail
TOKEN='$TOKEN'
cd ~/podcut-voice-server
command -v nvidia-smi >/dev/null && nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader \
  || echo "warning: nvidia-smi not found — the model will run on CPU, slowly"
./install.sh "\$ENGINE"

mkdir -p ~/.config/podcut ~/.config/systemd/user
umask 077
printf 'VOICE_SERVER_TOKEN=%s\nVOICE_PORT=%s\n' "\$TOKEN" "\$PORT" > ~/.config/podcut/voice-server.env
cat > ~/.config/systemd/user/podcut-voice.service <<'UNIT'
[Unit]
Description=PodCut voice-clone server
After=network-online.target

[Service]
WorkingDirectory=%h/podcut-voice-server
EnvironmentFile=%h/.config/podcut/voice-server.env
ExecStart=%h/podcut-voice-server/start.sh
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable podcut-voice.service
systemctl --user restart podcut-voice.service
# Keep it running without an open login session, and start it at boot.
loginctl enable-linger "\$USER" 2>/dev/null || sudo -n loginctl enable-linger "\$USER" 2>/dev/null \
  || echo "note: run 'sudo loginctl enable-linger \$USER' on this machine so the service starts at boot"

# Wait for the server, then load the engine.
for i in \$(seq 1 60); do
  curl -sf -H "Authorization: Bearer \$TOKEN" "http://127.0.0.1:\$PORT/api/health" >/dev/null && break
  sleep 2
done
curl -sf -X POST -H "Authorization: Bearer \$TOKEN" "http://127.0.0.1:\$PORT/api/engines/\$ENGINE/activate" >/dev/null
echo "Voice server is up; loading \$ENGINE (first load downloads the model weights)."
EOF

echo "→ Done. Watch it come up with:"
echo "   curl -s -H 'Authorization: Bearer \$VOICE_SERVER_TOKEN' http://${HOST#*@}:$PORT/api/health"
