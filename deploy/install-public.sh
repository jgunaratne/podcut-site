#!/bin/sh
# Serve PodCut publicly on port 8087 (http://your-hostname.example.com:8087). Run with sudo.
set -eu
DIR="$(cd "$(dirname "$0")" && pwd)"

install -m 644 "$DIR/nginx-podcut-public.conf" /etc/nginx/sites-available/podcut-public
ln -sf /etc/nginx/sites-available/podcut-public /etc/nginx/sites-enabled/podcut-public
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
    ufw allow 8087/tcp
fi
nginx -t
systemctl reload nginx
echo "PodCut listening on :8087 — forward external TCP 8087 to this host"
