#!/bin/bash
set -euo pipefail
qr=false
if [[ ${1:-} == --qr ]]; then qr=true; shift; fi
[[ $EUID == 0 && $# == 1 ]] || { echo "Usage: sudo mars-enroll [--qr] USERNAME" >&2; exit 1; }
users=$(jq -er '.users|join(",")' /etc/mars/settings.json)
issuer=(runuser -u mars-auth -- env "MARS_USERS=$users" /opt/mars/bin/bun /opt/mars/current/deploy/enroll.ts /var/lib/mars-auth/accounts.db "$1")
if ! "$qr"; then exec "${issuer[@]}"; fi
command -v qrencode >/dev/null || { echo "Install qrencode before issuing a QR." >&2; exit 1; }
origin=$(jq -er '"https://" + .address + ":8443"' /etc/mars/settings.json)
"${issuer[@]}" | jq -Rcer --arg u "$1" --arg o "$origin" \
  'select(test("^[a-f0-9]{24}$")) | {type:"mars-enrollment-v1",origin:$o,username:$u,code:.}' |
  qrencode -t ANSIUTF8 -m 4
