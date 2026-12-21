#!/bin/bash
# Exercise the published image's normal first-boot and persistence paths without paid inference.
set -euo pipefail
image=${1:?Supply an image reference}
stage=$(mktemp -d)
name=mars-smoke-${RANDOM}-$$
trap 'docker rm -fv "$name" >/dev/null 2>&1 || true; docker volume rm "$name-config" "$name-state" >/dev/null 2>&1 || true; rm -rf "$stage"' EXIT
(umask 077; echo integration-test-only > "$stage/key")
start() {
  docker run -d --name "$name" -p 127.0.0.1::8443 -e MARS_ADDRESS=127.0.0.1 -e MARS_USERS=alice,bob \
    -v "$name-config:/etc/mars" -v "$name-state:/var/lib" -v "$stage/key:/run/mars-private/provider.key:ro" "$image" >/dev/null
  port=$(docker port "$name" 8443/tcp | cut -d: -f2)
  for i in {1..240}; do
    if [[ $(docker inspect --format '{{.State.Running}}' "$name") != true ]]; then break; fi
    if docker logs "$name" 2>&1 | grep -F 'MARS ready at' >/dev/null; then return; fi
    sleep 3
  done
  docker logs "$name" --tail 30; return 1
}
api() { curl -fsS --cacert "$stage/ca.crt" "https://127.0.0.1:$port/$1" "${@:2}"; }
start
docker cp "$name:/etc/mars/tls/ca.crt" "$stage/ca.crt"
api v1/health | jq -e '.accounts'
api downloads/ | grep -F MARS-Setup.exe >/dev/null
for file in SHA256SUMS MARS-Setup.exe mars-desktop-amd64.deb; do api "downloads/$file" -o "$stage/$file"; done
(cd "$stage" && sha256sum -c SHA256SUMS)
code=$(docker exec "$name" mars-enroll alice)
password=$(openssl rand -hex 24)
api v1/account/password -H 'Content-Type: application/json' -d "$(jq -nc --arg c "$code" --arg p "$password" '{username:"alice",code:$c,password:$p}')" >/dev/null
docker rm -f "$name" >/dev/null
start
token=$(api v1/account/login -H 'Content-Type: application/json' -d "$(jq -nc --arg p "$password" '{username:"alice",password:$p}')" | jq -er .token)
api v1/models -H "Authorization: Bearer $token" | jq -e '.models | length > 0'
echo "Verified TLS, downloads, enrollment, persistent login and authenticated model discovery."
