#!/bin/bash
set -euo pipefail
# Called under the install lock before an upgrade to an existing installation.
mapfile -t users < <(jq -r '.users[]' /etc/mars/settings.json)
units=(mars-auth.service)
paths=(etc/mars var/lib/mars-auth)
for name in "${users[@]}"; do
  units+=("mars-u-$name-gateway.service" "mars-u-$name-model.service")
  paths+=("var/lib/mars-u-$name")
done
install -d -m 0700 /var/backups/mars
archive=$(mktemp /var/backups/mars/before-upgrade-XXXXXXXX.tar.gz)
# Quiesce writers so that SQLite, attachments, and routing credentials match.
trap 'systemctl start "${units[@]}"' EXIT
systemctl stop "${units[@]}"
tar -C / -czf "$archive" "${paths[@]}"
tar -tzf "$archive" >/dev/null
echo "Recovery archive: $archive"
