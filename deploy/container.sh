#!/bin/bash
set -euo pipefail
etc=/etc/mars
rm -f /run/mars-ready
address=${MARS_ADDRESS:?Set MARS_ADDRESS to the host LAN or Tailscale IPv4 address}
users=${MARS_USERS:-owner}
[[ $address =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
IFS=. read -ra octets <<< "$address"
for n in "${octets[@]}"; do [[ $n =~ ^(0|[1-9][0-9]{0,2})$ ]] && (( n <= 255 )) || exit 1; done
a=${octets[0]}; b=${octets[1]}
(( a==10 || a==127 || (a==172 && b>=16 && b<=31) || (a==192 && b==168) || (a==100 && b>=64 && b<=127) )) || exit 1
[[ $users =~ ^[a-z][a-z0-9-]{0,19}(,[a-z][a-z0-9-]{0,19}){0,15}$ ]] || exit 1
jq -en --arg u "$users" '($u|split(",")) as $a | ($a|unique|length)==($a|length)' >/dev/null
test -s /run/mars-private/provider.key || { echo "Mount the provider key at /run/mars-private/provider.key" >&2; exit 1; }
settings=$(jq -cn --arg a "$address" --arg u "$users" '{address:$a,users:($u|split(","))}')
if [[ -e $etc/settings.json ]]; then
  [[ $(jq -c . "$etc/settings.json") == "$settings" ]] || { echo "Use the address and account list saved in the configuration volume." >&2; exit 1; }
else
  echo "$settings" > "$etc/settings.tmp" && mv "$etc/settings.tmp" "$etc/settings.json"
fi
install -d -m 0755 "$etc/tls" "$etc/downloads"
cd "$etc/tls"
if [[ ! -s ca.crt ]]; then
  openssl req -x509 -newkey rsa:3072 -noenc -days 3650 -subj '/CN=MARS private installation CA' \
    -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -keyout ca.key -out ca.tmp && mv ca.tmp ca.crt
fi
if ! openssl x509 -in server.crt -checkend 2592000 -noout >/dev/null 2>&1; then
  openssl req -new -newkey rsa:2048 -noenc -subj "/CN=$address" -keyout server.key -out server.csr
  openssl x509 -req -days 365 -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
    -extfile <(printf 'subjectAltName=IP:%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' "$address") \
    -out server.tmp && mv server.tmp server.crt
fi
cd /opt/mars/current
fingerprint=$(sha256sum desktop/* deploy/downloads.html | sha256sum)
if [[ ! -f downloads/.build || $(cat downloads/.build) != "$fingerprint" ]]; then
  echo "Preparing Windows and Linux downloads for https://$address:8443"
  stage=$(mktemp -d)
  trap 'rm -rf "$stage"' EXIT
  desktop/package.sh "https://$address:8443" "$stage/out" "$stage/cache"
  install -m 0644 "$stage/out/"* deploy/downloads.html downloads/
  mv downloads/downloads.html downloads/index.html
  echo "$fingerprint" > downloads/.build
  rm -rf "$stage"
  trap - EXIT
fi
umask 077
exec /opt/mars/bin/bun deploy/provision.ts --container
