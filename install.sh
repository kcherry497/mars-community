#!/bin/bash
set -euo pipefail
export LC_ALL=C
src=$(cd -- "$(dirname -- "$0")" && pwd)
. /etc/os-release
if [[ $EUID != 0 || $ID != ubuntu || $VERSION_ID != 24.04 || $(uname -m) != x86_64 || ! -d /run/systemd/system ]]; then
  echo "Run with sudo on Ubuntu Server 24.04 LTS x86-64 with systemd." >&2; exit 1
fi
exec 9>/run/lock/mars-install
flock -n 9 || { echo "Another installation is running." >&2; exit 1; }
etc=/etc/mars
base=/opt/mars
cache=/var/cache/mars-installer
install -d -m 0755 "$base"/{bin,releases} "$etc" "$etc/tls"
install -d -m 0700 "$cache"
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl unzip jq nsis openssl git ripgrep nodejs poppler-utils tesseract-ocr tesseract-ocr-eng qrencode
if [[ ! -s $etc/settings.json ]]; then
  address=${MARS_ADDRESS:-$(ip -4 route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++)if($i=="src"){print $(i+1);exit}}')}
  users=${MARS_USERS:-owner}
  IFS=. read -ra octets <<< "$address"
  [[ ${#octets[@]} == 4 ]] || { echo "Set MARS_ADDRESS to the VM's private IPv4 address." >&2; exit 1; }
  for n in "${octets[@]}"; do [[ $n =~ ^(0|[1-9][0-9]{0,2})$ ]] && ((n<=255)) || exit 1; done
  a=${octets[0]}; b=${octets[1]}
  ((a==10 || (a==172 && b>=16 && b<=31) || (a==192 && b==168) || (a==100 && b>=64 && b<=127))) || { echo "Use a private LAN or Tailscale address." >&2; exit 1; }
  ip -4 -o addr show | awk '{print $4}' | cut -d/ -f1 | grep -Fxq "$address" || { echo "Address must belong to this VM." >&2; exit 1; }
  [[ $users =~ ^[a-z][a-z0-9-]{0,19}(,[a-z][a-z0-9-]{0,19}){0,15}$ ]] || { echo "Use 1–16 comma-separated lowercase usernames." >&2; exit 1; }
  jq -en --arg users "$users" '($users|split(",")) as $u | ($u|unique|length)==($u|length)' >/dev/null || { echo "Duplicate usernames." >&2; exit 1; }
  jq -n --arg address "$address" --arg users "$users" '{address:$address,users:($users|split(","))}' > "$etc/settings.tmp"
  mv "$etc/settings.tmp" "$etc/settings.json"
fi
address=$(jq -er .address "$etc/settings.json")
origin="https://$address:8443"
if [[ ! -s $etc/provider.key ]]; then
  if [[ -n ${MARS_KEY_FILE:-} ]]; then IFS= read -r key < "$MARS_KEY_FILE" || [[ -n $key ]]
  else
    printf '%s\n' 'Oathbreaker creator code for MARS: myairelaysystem (reserved, activation pending).' >/dev/tty
    read -rsp 'Oathbreaker API key: ' key </dev/tty
    echo
  fi
  [[ $key =~ ^[[:graph:]]+$ ]] || { echo "Empty or invalid key." >&2; exit 1; }
  (umask 077; printf '%s' "$key" > "$etc/provider.tmp")
  unset key
  mv "$etc/provider.tmp" "$etc/provider.key"
fi
if [[ ! -s $etc/tls/ca.crt ]]; then
  openssl req -x509 -newkey rsa:3072 -noenc -days 3650 -subj '/CN=MARS private installation CA' \
    -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -keyout "$etc/tls/ca.key" -out "$etc/tls/ca.crt"
fi
if [[ ! -s $etc/tls/server.crt ]] || ! openssl x509 -checkend 2592000 -noout -in "$etc/tls/server.crt"; then
  openssl req -new -newkey rsa:2048 -noenc -subj "/CN=$address" -keyout "$etc/tls/server.key" -out "$etc/tls/server.csr"
  openssl x509 -req -days 365 -in "$etc/tls/server.csr" -CA "$etc/tls/ca.crt" -CAkey "$etc/tls/ca.key" -CAcreateserial \
    -extfile <(printf 'subjectAltName=IP:%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' "$address") -out "$etc/tls/server.crt"
fi
if [[ ! -x $base/bin/bun || $("$base/bin/bun" --version) != 1.3.12 ]]; then
  curl -fsSL --retry 3 https://github.com/oven-sh/bun/releases/download/bun-v1.3.12/bun-linux-x64-baseline.zip -o "$cache/bun.zip"
  echo "f8bb377a9ae93d44697ff91a2611164d2aedc9263415d623b0c3af24a6f55dab  $cache/bun.zip" | sha256sum -c -
  unzip -p "$cache/bun.zip" bun-linux-x64-baseline/bun > "$cache/bun"
  install -m 0755 "$cache/bun" "$base/bin/bun"
fi
release=$(mktemp -d "$base/releases/build-XXXXXXXX")
chmod 0755 "$release"
for path in bun.lock package.json server shared tools clients scripts deploy desktop; do
  tar -C "$src" --exclude=node_modules -cf - "$path" | tar -C "$release" --no-same-owner -xf -
done
cd "$release"
"$base/bin/bun" install --frozen-lockfile --ignore-scripts
mkdir downloads
"$release/desktop/package.sh" "$origin" "$release/downloads" "$cache"
install -m 0644 deploy/downloads.html downloads/index.html
previous=$(readlink "$base/current" || true)
if [[ -n $previous && ! -f $previous/.installed ]]; then previous=""; fi
switch_release() { ln -sfn "$1" "$base/next"; mv -Tf "$base/next" "$base/current"; }
if [[ -n $previous ]]; then "$release/deploy/backup.sh"; fi
switch_release "$release"
if ! (cd "$base/current" && "$base/bin/bun" deploy/provision.ts && "$base/bin/bun" deploy/check-provider.ts && curl -fsS --cacert "$etc/tls/ca.crt" "$origin/downloads/" >/dev/null); then
  if [[ -n $previous ]]; then
    switch_release "$previous"
    (cd "$base/current" && "$base/bin/bun" deploy/provision.ts)
  fi
  echo "MARS setup failed. Check journalctl -u 'mars-*'." >&2; exit 1
fi
touch "$release/.installed"
install -m 0755 deploy/enroll.sh /usr/local/sbin/mars-enroll
printf '\nMARS downloads: %s/downloads/\nPublic CA certificate: %s/tls/ca.crt\n' "$origin" "$etc"
openssl x509 -in "$etc/tls/ca.crt" -noout -sha256 -fingerprint
printf 'First login: sudo mars-enroll %s\n' "$(jq -r '.users[0]' "$etc/settings.json")"
