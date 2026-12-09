#!/bin/sh
# Install PodCut as http://podcut.local. Run with sudo from anywhere.
#
# Runs the app as the user who invoked sudo, from this checkout. Override with
#   PODCUT_USER=name  PODCUT_PORT=3007  sudo -E deploy/install.sh
set -eu
DIR="$(cd "$(dirname "$0")" && pwd)"
REPO="$(dirname "$DIR")"
RUN_USER="${PODCUT_USER:-${SUDO_USER:-$(id -un)}}"
RUN_HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)"
PORT="${PODCUT_PORT:-3007}"
NODE="$(command -v node || true)"
[ -n "$NODE" ] || NODE="$(sudo -u "$RUN_USER" -i sh -c 'command -v node' 2>/dev/null || true)"
[ -n "$NODE" ] || { echo "node not found; install Node.js first" >&2; exit 1; }

render() { # render <template> <dest>
    sed -e "s|@USER@|$RUN_USER|g" -e "s|@HOME@|$RUN_HOME|g" -e "s|@DIR@|$REPO|g" \
        -e "s|@PORT@|$PORT|g" -e "s|@NODE@|$NODE|g" "$DIR/$1" > "$2"
    chmod 644 "$2"
}

render podcut.service             /etc/systemd/system/podcut.service
render avahi-alias-podcut.service /etc/systemd/system/avahi-alias-podcut.service
render nginx-podcut.conf          /etc/nginx/sites-available/podcut
ln -sf /etc/nginx/sites-available/podcut /etc/nginx/sites-enabled/podcut

systemctl daemon-reload
systemctl enable --now podcut.service avahi-alias-podcut.service
nginx -t
systemctl reload nginx
echo "PodCut installed: http://podcut.local (running as $RUN_USER from $REPO on port $PORT)"
