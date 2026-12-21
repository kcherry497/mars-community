#!/bin/bash
set -euo pipefail
# Called only with a validated server origin and a new, private staging directory.
origin=$1
out=$2
cache=$3
src=$(cd "$(dirname "$0")" && pwd)
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
mkdir -p "$cache" "$out"
for platform in win32 linux; do
  archive=electron-v45.8.2-$platform-x64.zip
  hash=$(awk -v name="*$archive" '$2==name {print $1}' "$src/checksums")
  if [[ ! -f $cache/$archive ]] || ! (cd "$cache" && echo "$hash  $archive" | sha256sum --check --status); then
    curl --fail --location --silent --show-error --retry 3 "https://github.com/electron/electron/releases/download/v45.8.2/$archive" -o "$cache/$archive.part"
    (cd "$cache" && echo "$hash  $archive.part" | sha256sum --check --status)
    mv "$cache/$archive.part" "$cache/$archive"
  fi
  payload=$build/$platform
  if [[ $platform == linux ]]; then payload=$build/deb/opt/mars-desktop; fi
  mkdir -p "$payload/resources/app"
  unzip -qo "$cache/$archive" -d "$payload"
  cp "$src"/{main.cjs,package.json,mars.png} "$payload/resources/app/"
  jq -n --arg origin "$origin" '{origin:$origin}' > "$payload/resources/app/server.json"
  if [[ $platform == win32 ]]; then
    mv "$payload/electron.exe" "$payload/MARS.exe"
    cp "$src/mars.ico" "$payload/mars.ico"
    makensis -V2 "-DPAYLOAD=$payload" "-DOUTPUT=$out/MARS-Setup.exe" "$src/installer.nsi"
  else
    mv "$payload/electron" "$payload/mars"
    chmod 4755 "$payload/chrome-sandbox"
    mkdir -p "$build/deb"/{DEBIAN,usr/share/applications}
    cat > "$build/deb/DEBIAN/control" <<'CONTROL'
Package: mars-desktop
Version: 0.1.0
Architecture: amd64
Maintainer: MARS Community
Depends: libgtk-3-0t64 | libgtk-3-0, libnss3, libasound2t64 | libasound2 (>= 1.0.17), libgbm1, libxss1, libxkbcommon0, libatk-bridge2.0-0t64 | libatk-bridge2.0-0
Description: MARS desktop client for your self-hosted server
CONTROL
    cat > "$build/deb/usr/share/applications/mars.desktop" <<'ENTRY'
[Desktop Entry]
Type=Application
Name=MARS
Icon=/opt/mars-desktop/resources/app/mars.png
Exec=/opt/mars-desktop/mars
Categories=Network;
ENTRY
    dpkg-deb -Zgzip -z1 --root-owner-group --build "$build/deb" "$out/mars-desktop-amd64.deb"
  fi
done
(cd "$out" && sha256sum MARS-Setup.exe mars-desktop-amd64.deb > SHA256SUMS)
