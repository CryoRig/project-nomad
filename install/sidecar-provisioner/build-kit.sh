#!/usr/bin/env bash
# Downloads the replication kit while this NOMAD is online:
#   ubuntu.iso                 Ubuntu Server live ISO (same release as the host)
#   netboot/bootx64.efi        signed shim  } from Ubuntu's netboot tarball
#   netboot/grubx64.efi        signed GRUB  }
#   netboot/casper/{vmlinuz,initrd}  extracted from the ISO so they always match it
#   apt/*.deb, apt/Packages(.gz)     Docker Engine packages for the release
#   kit.json                   file list with sizes (what the admin checks and serves)
# Usage: build-kit.sh <versionId> <codename>. Progress goes to /shared/kit-build.json.

set -euo pipefail

VERSION_ID=${1:?version id}
CODENAME=${2:?codename}
STORAGE=/storage
KIT_DIR="$STORAGE/replication/kit"
WORK="$STORAGE/replication/kit.new"
PROGRESS_FILE=/shared/kit-build.json
UBUNTU_BASE="https://releases.ubuntu.com/${VERSION_ID}"
DOCKER_BASE="https://download.docker.com/linux/ubuntu"
DOCKER_PACKAGES="containerd.io docker-ce docker-ce-cli docker-buildx-plugin docker-compose-plugin"

progress() {
  jq -n --arg stage "$1" --argjson progress "$2" --arg message "$3" --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{stage:$stage, progress:$progress, message:$message, timestamp:$ts}' > "$PROGRESS_FILE.tmp"
  mv "$PROGRESS_FILE.tmp" "$PROGRESS_FILE"
}

fail() {
  echo "[build-kit] ERROR: $*" >&2
  progress error 0 "$*"
  exit 1
}
trap 'fail "Unexpected error on line $LINENO"' ERR

# download <url> <dest> <pct-from> <pct-to> <label>: resumable, with progress
download() {
  local url=$1 dest=$2 from=$3 to=$4 label=$5 total pid size pct
  total=$(curl -fsSLI "$url" | tr -d '\r' | awk 'tolower($1)=="content-length:"{v=$2} END{print v+0}')
  if [ "$total" -gt 0 ] && [ "$(stat -c %s "$dest" 2>/dev/null || echo 0)" = "$total" ]; then return 0; fi
  curl -fsSL --retry 5 --retry-delay 5 -C - -o "$dest" "$url" &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    size=$(stat -c %s "$dest" 2>/dev/null || echo 0)
    pct=$from
    [ "$total" -gt 0 ] && pct=$((from + (to - from) * size / total))
    progress running "$pct" "$label ($((size / 1000000)) of $((total / 1000000)) MB)"
    sleep 3
  done
  wait "$pid" || fail "Download failed: $url"
}

echo "[build-kit] building kit for Ubuntu ${VERSION_ID} (${CODENAME})"
progress running 0 "Looking up Ubuntu ${VERSION_ID}"
mkdir -p "$WORK/netboot/casper" "$WORK/apt"

sums=$(curl -fsSL "$UBUNTU_BASE/SHA256SUMS") || fail "Could not reach releases.ubuntu.com. Is this NOMAD online?"
iso=$(echo "$sums" | grep -oE 'ubuntu-[0-9.]+-live-server-amd64\.iso' | sort -uV | tail -n1)
netboot=$(echo "$sums" | grep -oE 'ubuntu-[0-9.]+-netboot-amd64\.tar\.gz' | sort -uV | tail -n1)
[ -n "$iso" ] || fail "No Ubuntu Server ISO found for ${VERSION_ID}"
[ -n "$netboot" ] || fail "No netboot files found for Ubuntu ${VERSION_ID}"

download "$UBUNTU_BASE/$iso" "$WORK/ubuntu.iso" 2 85 "Downloading $iso"
progress running 85 "Checking the ISO"
expected=$(echo "$sums" | awk -v f="*$iso" -v g="$iso" '$2==f || $2==g {print $1; exit}')
actual=$(sha256sum "$WORK/ubuntu.iso" | awk '{print $1}')
if [ "$expected" != "$actual" ]; then
  rm -f "$WORK/ubuntu.iso"
  fail "The downloaded ISO is corrupt (checksum mismatch). Try again."
fi

download "$UBUNTU_BASE/$netboot" "$WORK/netboot.tar.gz" 86 88 "Downloading network boot files"
expected=$(echo "$sums" | awk -v f="*$netboot" -v g="$netboot" '$2==f || $2==g {print $1; exit}')
actual=$(sha256sum "$WORK/netboot.tar.gz" | awk '{print $1}')
[ "$expected" = "$actual" ] || { rm -f "$WORK/netboot.tar.gz"; fail "Netboot download is corrupt. Try again."; }

progress running 89 "Extracting boot files"
tmp=$(mktemp -d)
tar -xzf "$WORK/netboot.tar.gz" -C "$tmp"
for f in bootx64.efi grubx64.efi; do
  src=$(find "$tmp" -type f -name "$f" | head -n1)
  [ -n "$src" ] || fail "$f missing from the netboot files"
  cp -f "$src" "$WORK/netboot/$f"
done
rm -rf "$tmp"
bsdtar -xf "$WORK/ubuntu.iso" -C "$WORK/netboot" casper/vmlinuz casper/initrd || fail "Could not read the kernel from the ISO"

progress running 91 "Downloading Docker packages"
docker_index=$(curl -fsSL "$DOCKER_BASE/dists/${CODENAME}/stable/binary-amd64/Packages") \
  || fail "Docker does not publish packages for Ubuntu ${CODENAME}"
# Keep only the newest stanza of each wanted package, with Filename flattened.
echo "$docker_index" | awk -v want=" $DOCKER_PACKAGES " '
  BEGIN { RS=""; FS="\n" }
  {
    pkg=""; ver="";
    for (i=1;i<=NF;i++) {
      if ($i ~ /^Package: /) pkg=substr($i,10);
      if ($i ~ /^Version: /) ver=substr($i,10);
    }
    if (index(want, " " pkg " ")) { print pkg "\t" ver "\t" NR }
  }' | sort -t$'\t' -k1,1 -k2,2V | awk -F'\t' '{last[$1]=$3} END {for (p in last) print last[p]}' > "$WORK/apt/.records"
: > "$WORK/apt/Packages"
while read -r rec; do
  stanza=$(echo "$docker_index" | awk -v n="$rec" 'BEGIN{RS=""} NR==n{print; exit}')
  file=$(echo "$stanza" | sed -n 's/^Filename: //p')
  sha=$(echo "$stanza" | sed -n 's/^SHA256: //p')
  name=$(basename "$file")
  download "$DOCKER_BASE/$file" "$WORK/apt/$name" 92 97 "Downloading $name"
  [ "$(sha256sum "$WORK/apt/$name" | awk '{print $1}')" = "$sha" ] || fail "$name is corrupt. Try again."
  echo "$stanza" | sed "s|^Filename: .*|Filename: ./$name|" >> "$WORK/apt/Packages"
  echo >> "$WORK/apt/Packages"
done < "$WORK/apt/.records"
rm -f "$WORK/apt/.records"
[ "$(grep -c '^Package: ' "$WORK/apt/Packages")" -ge 5 ] || fail "Some Docker packages are missing for ${CODENAME}"
gzip -kf "$WORK/apt/Packages"

progress running 98 "Finishing"
rm -f "$WORK/netboot.tar.gz"
files=$(cd "$WORK" && find . -type f ! -name kit.json | sed 's|^\./||' | sort | while read -r f; do
  jq -n --arg p "$f" --argjson s "$(stat -c %s "$f")" '{path:$p, size:$s}'
done | jq -s .)
jq -n --arg v "$VERSION_ID" --arg c "$CODENAME" --arg iso "$iso" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --argjson files "$files" \
  '{version:1, ubuntu:{versionId:$v, codename:$c, isoName:$iso}, builtAt:$at, files:$files}' > "$WORK/kit.json"

rm -rf "$KIT_DIR.old"
[ -d "$KIT_DIR" ] && mv "$KIT_DIR" "$KIT_DIR.old"
mv "$WORK" "$KIT_DIR"
rm -rf "$KIT_DIR.old"
progress done 100 "Kit ready: Ubuntu ${VERSION_ID} (${iso})"
echo "[build-kit] done"
