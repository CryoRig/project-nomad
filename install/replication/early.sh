#!/bin/sh
# NOMAD replication: runs inside the Ubuntu installer before anything is written
# to disk (autoinstall early-commands). Registers this machine with the source
# NOMAD, which answers OK or refuses (e.g. disk too small). Refusing here stops
# the installer before the disk is touched.
# @@NOMAD_VARS@@

source_host=$(echo "$NOMAD_BASE" | sed -e 's|^http://||' -e 's|[:/].*||')

http_post() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS -m 30 -H 'Content-Type: application/json' -d "$2" "$1"
  else
    wget -qO- -T 30 --header='Content-Type: application/json' --post-data="$2" "$1"
  fi
}

iface=$(ip -o route get "$source_host" 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n1)
mac=$(cat "/sys/class/net/${iface}/address" 2>/dev/null)
addr=$(ip -o -4 addr show dev "$iface" 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n1)
disk=$(lsblk -bdno SIZE,TYPE 2>/dev/null | awk '$2=="disk"{print $1}' | sort -n | tail -n1)
ram=$(awk '/MemTotal/{printf "%d", $2*1024}' /proc/meminfo)

if [ -z "$mac" ]; then
  echo "NOMAD: could not find the network interface that reaches ${source_host}" >&2
  exit 1
fi

reply=$(http_post "${NOMAD_BASE}/targets/${mac}/register" \
  "{\"ip\":\"${addr}\",\"diskBytes\":${disk:-0},\"ramBytes\":${ram:-0}}")

case "$reply" in
  OK*)
    echo "NOMAD: registered with the source as ${reply#OK }"
    ;;
  *)
    msg="${reply#ABORT }"
    [ -z "$msg" ] && msg="The source NOMAD did not answer."
    echo "NOMAD: installation refused: ${msg}" >&2
    for tty in /dev/console /dev/tty1; do
      printf '\n\n  NOMAD: installation refused, nothing was changed on this machine.\n  %s\n\n' "$msg" > "$tty" 2>/dev/null
    done
    exit 1
    ;;
esac
