#!/bin/sh
# Serve PodCut publicly on port 8087. Run with sudo, after deploy/install.sh.
#
#   PODCUT_PUBLIC_HOST=your-name.example.com  sudo -E deploy/install-public.sh
#
# PODCUT_PUBLIC_HOST is optional (any hostname is accepted without it).
set -eu
DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${PODCUT_PORT:-3007}"
PUBLIC_HOST="${PODCUT_PUBLIC_HOST:-_}"

sed -e "s|@PUBLIC_HOST@|$PUBLIC_HOST|g" -e "s|@PORT@|$PORT|g" \
    "$DIR/nginx-podcut-public.conf" > /etc/nginx/sites-available/podcut-public
chmod 644 /etc/nginx/sites-available/podcut-public
ln -sf /etc/nginx/sites-available/podcut-public /etc/nginx/sites-enabled/podcut-public
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
    ufw allow 8087/tcp
fi
nginx -t
systemctl reload nginx
echo "PodCut listening on :8087 — forward external TCP 8087 to this host"
