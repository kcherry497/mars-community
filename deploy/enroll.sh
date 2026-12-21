#!/bin/bash
set -euo pipefail
[[ $EUID == 0 && $# == 1 ]] || { echo "Usage: sudo mars-enroll USERNAME" >&2; exit 1; }
users=$(jq -er '.users|join(",")' /etc/mars/settings.json)
exec runuser -u mars-auth -- env "MARS_USERS=$users" /opt/mars/bin/bun /opt/mars/current/deploy/enroll.ts /var/lib/mars-auth/accounts.db "$1"
