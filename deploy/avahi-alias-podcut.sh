#!/bin/sh
# Publish podcut.local as an mDNS A record for this host (same approach as
# other.local). The address is resolved at start, since it is DHCP-assigned.
set -eu

IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{print $7; exit}')"
if [ -z "${IP:-}" ]; then
    echo "avahi-alias: could not determine primary IPv4 address" >&2
    exit 1
fi

echo "avahi-alias: publishing podcut.local -> $IP"
# -R: no PTR record; the host's own name already owns the reverse mapping.
exec avahi-publish -a -R podcut.local "$IP"
