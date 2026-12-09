#!/bin/sh
# Install PodCut as http://podcut.local. Run with sudo from anywhere.
set -eu
DIR="$(cd "$(dirname "$0")" && pwd)"

install -m 644 "$DIR/podcut.service"             /etc/systemd/system/podcut.service
install -m 644 "$DIR/avahi-alias-podcut.service" /etc/systemd/system/avahi-alias-podcut.service
install -m 644 "$DIR/nginx-podcut.conf"          /etc/nginx/sites-available/podcut
ln -sf /etc/nginx/sites-available/podcut /etc/nginx/sites-enabled/podcut

systemctl daemon-reload
systemctl enable --now podcut.service avahi-alias-podcut.service
nginx -t
systemctl reload nginx
echo "PodCut installed: http://podcut.local"
