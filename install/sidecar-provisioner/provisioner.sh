#!/usr/bin/env bash
# NOMAD provisioner sidecar (Settings > Replicate).
#
# Runs with host networking. Reads /shared/config.json (written by the admin),
# writes /shared/status.json every few seconds. While a session is active it runs
# dnsmasq (DHCP + TFTP for UEFI PXE) on ONE port only:
#   spare mode - a free Ethernet port that is not the uplink;
#   armed mode - the uplink itself, after the user unplugged it from the LAN.
# Before serving, and every PROBE_INTERVAL while serving, it asks for a DHCP
# lease itself; if any other DHCP server answers, it goes quiet. That is what
# keeps it from ever disturbing a real network.

set -u

SHARED=/shared
STORAGE=/storage
CONFIG_FILE="$SHARED/config.json"
STATUS_FILE="$SHARED/status.json"
KIT_REQUEST_FILE="$SHARED/kit-request.json"
KIT_BUILD_FILE="$SHARED/kit-build.json"
OS_RELEASE=/host/os-release
KIT_DIR="$STORAGE/replication/kit"
TFTP_ROOT="$STORAGE/replication/tftp"
RUN_DIR=/run/nomad-provisioner
PROBE_RESULT_FILE="$RUN_DIR/dhcp-probe-result"
LOOP_SECONDS=3
PROBE_INTERVAL=20
SUBNETS="10.77.0 10.78.0 10.79.0 172.31.77"

mkdir -p "$RUN_DIR" "$SHARED"
export PROBE_RESULT_FILE

log() { echo "[provisioner] $(date -u +%H:%M:%S) $*"; }

# --------------------------------------------------------------------- state
state="DISABLED"
reason=""
iface=""
address=""
foreign=""
link_up="null"
serving_iface=""
serving_ip=""
last_probe=0
armed_phase=""
arm_session=""
last_kit_request=""
kit_build_pid=""

os_field() { sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}$/\1/p" "$OS_RELEASE" 2>/dev/null | head -n1; }

json_or_null() { if [ -n "$1" ]; then jq -Rn --arg v "$1" '$v'; else echo null; fi; }

write_status() {
  local candidates_json kit_build host_json
  candidates_json=$(printf '%s\n' $(spare_candidates) | jq -R . | jq -s 'map(select(length>0))')
  kit_build=$(cat "$KIT_BUILD_FILE" 2>/dev/null || echo '{"stage":"idle","progress":0,"message":"","timestamp":null}')
  echo "$kit_build" | jq -e . >/dev/null 2>&1 || kit_build='{"stage":"idle","progress":0,"message":"","timestamp":null}'
  host_json=$(jq -n \
    --arg id "$(os_field ID)" --arg v "$(os_field VERSION_ID)" \
    --arg c "$(os_field VERSION_CODENAME)" --arg p "$(os_field PRETTY_NAME)" \
    '{id:($id|select(length>0)), versionId:($v|select(length>0)), codename:($c|select(length>0)), prettyName:($p|select(length>0))}
     | with_entries(.value //= null)')
  jq -n \
    --arg state "$state" --arg reason "$reason" \
    --argjson iface "$(json_or_null "$iface")" \
    --argjson candidates "$candidates_json" \
    --argjson uplink "$(json_or_null "$(uplink_iface)")" \
    --argjson address "$(json_or_null "$address")" \
    --argjson linkUp "$link_up" \
    --argjson foreign "$(json_or_null "$foreign")" \
    --argjson host "$host_json" \
    --argjson kitBuild "$kit_build" \
    --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{state:$state, reason:$reason, interface:$iface, candidates:$candidates, uplink:$uplink,
      address:$address, linkUp:$linkUp, foreignDhcpServer:$foreign, host:$host,
      kitBuild:$kitBuild, timestamp:$ts}' > "$STATUS_FILE.tmp" && mv "$STATUS_FILE.tmp" "$STATUS_FILE"
}

set_state() {
  if [ "$state" != "$1" ]; then log "state $state -> $1${2:+ ($2)}"; fi
  state="$1"
  reason="${2:-}"
}

# ---------------------------------------------------------------- interfaces
uplink_iface() { ip -4 route show default 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n1; }

# Wired, physical NICs (no bridges, veths, Wi-Fi, docker, tunnels).
physical_ifaces() {
  local dev name
  for dev in /sys/class/net/*; do
    name=$(basename "$dev")
    [ -e "$dev/device" ] || continue
    [ -d "$dev/wireless" ] && continue
    [ "$(cat "$dev/type" 2>/dev/null)" = "1" ] || continue
    echo "$name"
  done
}

has_ipv4() { ip -4 -o addr show dev "$1" 2>/dev/null | grep -v "${serving_ip:-__none__}/" | grep -q inet; }

# A spare port: physical, not the uplink, and not configured by the host.
spare_candidates() {
  local up name
  up=$(uplink_iface)
  for name in $(physical_ifaces); do
    [ "$name" = "$up" ] && continue
    [ "$name" = "$serving_iface" ] || ! has_ipv4 "$name" || continue
    echo "$name"
  done
}

carrier() {
  ip link set dev "$1" up 2>/dev/null
  [ "$(cat "/sys/class/net/$1/carrier" 2>/dev/null)" = "1" ]
}

host_macs() {
  local dev
  for dev in /sys/class/net/*; do
    [ -e "$dev/device" ] && cat "$dev/address" 2>/dev/null
  done | sort -u
}

pick_subnet() {
  local s
  for s in $SUBNETS; do
    if ! ip -4 -o addr show 2>/dev/null | grep -v " ${serving_iface:-__none__} " | grep -q " inet ${s}\."; then
      echo "$s"
      return
    fi
  done
  echo "10.77.0"
}

# ---------------------------------------------------------------------- DHCP
# Returns 0 and sets $foreign if another DHCP server answered on $1.
probe_foreign_dhcp() {
  local dev=$1 server
  rm -f "$PROBE_RESULT_FILE"
  foreign=""
  timeout 12 udhcpc -i "$dev" -f -q -n -t 3 -T 2 -s /usr/local/bin/udhcpc-probe.sh >/dev/null 2>&1
  server=$(cat "$PROBE_RESULT_FILE" 2>/dev/null)
  last_probe=$(date +%s)
  if [ -n "$server" ] && [ "$server" != "$serving_ip" ]; then
    foreign="$server"
    return 0
  fi
  return 1
}

sync_tftp() {
  local f
  mkdir -p "$TFTP_ROOT/casper" "$TFTP_ROOT/grub"
  for f in bootx64.efi grubx64.efi casper/vmlinuz casper/initrd; do
    if [ "$(stat -c %s "$KIT_DIR/netboot/$f" 2>/dev/null)" != "$(stat -c %s "$TFTP_ROOT/$f" 2>/dev/null)" ]; then
      cp -f "$KIT_DIR/netboot/$f" "$TFTP_ROOT/$f.tmp" && mv -f "$TFTP_ROOT/$f.tmp" "$TFTP_ROOT/$f" || return 1
    fi
  done
}

kit_ready() {
  [ -s "$KIT_DIR/kit.json" ] && [ -s "$KIT_DIR/ubuntu.iso" ] && [ -s "$KIT_DIR/netboot/bootx64.efi" ] \
    && [ -s "$KIT_DIR/netboot/grubx64.efi" ] && [ -s "$TFTP_ROOT/grub/grub.cfg" ]
}

start_serving() {
  local dev=$1 net ip conf mac
  net=$(pick_subnet)
  ip="${net}.1"
  sync_tftp || { set_state ERROR "Could not copy the network boot files."; return 1; }

  ip addr add "${ip}/24" dev "$dev" 2>/dev/null
  conf="$RUN_DIR/dnsmasq.conf"
  {
    echo "interface=$dev"
    echo "bind-interfaces"
    echo "except-interface=lo"
    echo "listen-address=$ip"
    echo "user=root"
    echo "dhcp-range=${net}.20,${net}.250,255.255.255.0,2h"
    echo "dhcp-leasefile=$RUN_DIR/dnsmasq.leases"
    echo "dhcp-authoritative"
    # No gateway: new boxes must not route anywhere through this cable.
    echo "dhcp-option=3"
    echo "dhcp-option=6,$ip"
    # Captive DNS: any name a viewer's browser asks for leads to the status page.
    echo "address=/#/$ip"
    echo "no-resolv"
    # UEFI x64 PXE only (client-arch 7 and 9); everything else just gets an address.
    echo "dhcp-match=set:efi64,option:client-arch,7"
    echo "dhcp-match=set:efi64,option:client-arch,9"
    echo "dhcp-boot=tag:efi64,bootx64.efi"
    echo "enable-tftp"
    echo "tftp-root=$TFTP_ROOT"
    echo "log-facility=-"
    for mac in $(host_macs); do echo "dhcp-host=$mac,ignore"; done
  } > "$conf"

  dnsmasq --conf-file="$conf" --pid-file="$RUN_DIR/dnsmasq.pid" || {
    ip addr del "${ip}/24" dev "$dev" 2>/dev/null
    set_state ERROR "Could not start the DHCP/TFTP server on $dev."
    return 1
  }

  mkdir -p "$RUN_DIR/www"
  cat > "$RUN_DIR/www/index.html" <<EOF
<!doctype html><html><head><meta charset="utf-8"><title>NOMAD Replicate</title>
<meta http-equiv="refresh" content="0; url=http://${ip}:8080/replicate/status"></head>
<body style="font-family:sans-serif"><p>Opening <a href="http://${ip}:8080/replicate/status">the NOMAD replication status page</a>...</p></body></html>
EOF
  busybox-extras httpd -p "${ip}:80" -h "$RUN_DIR/www" 2>/dev/null || busybox httpd -p "${ip}:80" -h "$RUN_DIR/www" 2>/dev/null || true

  serving_iface="$dev"
  serving_ip="$ip"
  address="$ip"
  log "serving on $dev ($ip)"
}

stop_serving() {
  [ -z "$serving_iface" ] && return
  log "stopping on $serving_iface"
  [ -f "$RUN_DIR/dnsmasq.pid" ] && kill "$(cat "$RUN_DIR/dnsmasq.pid")" 2>/dev/null
  pkill -f "httpd -p ${serving_ip}:80" 2>/dev/null
  ip addr del "${serving_ip}/24" dev "$serving_iface" 2>/dev/null
  rm -f "$RUN_DIR/dnsmasq.pid" "$RUN_DIR/dnsmasq.leases"
  serving_iface=""
  serving_ip=""
  address=""
}

trap 'stop_serving; exit 0' TERM INT

# ------------------------------------------------------------------- kit build
handle_kit_request() {
  if [ -n "$kit_build_pid" ] && ! kill -0 "$kit_build_pid" 2>/dev/null; then
    kit_build_pid=""
  fi
  [ -f "$KIT_REQUEST_FILE" ] || return
  local id
  id=$(jq -r '.requestId // empty' "$KIT_REQUEST_FILE" 2>/dev/null)
  [ -z "$id" ] || [ "$id" = "$last_kit_request" ] && return
  [ -n "$kit_build_pid" ] && return
  last_kit_request="$id"
  log "kit build requested ($id)"
  /usr/local/bin/build-kit.sh \
    "$(jq -r .versionId "$KIT_REQUEST_FILE")" "$(jq -r .codename "$KIT_REQUEST_FILE")" &
  kit_build_pid=$!
  rm -f "$KIT_REQUEST_FILE"
}

# ------------------------------------------------------------------ main loop
config_get() { jq -r "$1 // empty" "$CONFIG_FILE" 2>/dev/null; }

tick_spare() {
  local wanted
  wanted=$(config_get .interface)
  if [ -z "$wanted" ] || [ "$wanted" = "auto" ]; then
    iface=$(spare_candidates | head -n1)
  else
    iface="$wanted"
  fi
  if [ -z "$iface" ] || [ ! -e "/sys/class/net/$iface" ] || [ "$iface" = "$(uplink_iface)" ]; then
    stop_serving
    link_up="null"
    set_state NO_SPARE_PORT
    return
  fi
  if ! carrier "$iface"; then
    stop_serving
    link_up="false"
    set_state NO_LINK
    return
  fi
  link_up="true"
  local now
  now=$(date +%s)
  if [ -z "$serving_iface" ]; then
    # Re-probe at most every PROBE_INTERVAL while a foreign server is around.
    if [ "$state" = "FOREIGN_DHCP" ] && [ $((now - last_probe)) -lt $PROBE_INTERVAL ]; then return; fi
    set_state PROBING
    write_status
    if probe_foreign_dhcp "$iface"; then
      set_state FOREIGN_DHCP
      return
    fi
    start_serving "$iface" && set_state SERVING
  elif [ $((now - last_probe)) -ge $PROBE_INTERVAL ]; then
    if probe_foreign_dhcp "$iface"; then
      stop_serving
      set_state FOREIGN_DHCP
    fi
  fi
}

tick_armed() {
  local session expires now wanted
  session=$(config_get .sessionId)
  if [ "$session" != "$arm_session" ]; then
    arm_session="$session"
    armed_phase="unplug"
  fi
  # Terminal states stay until the admin ends the session.
  if [ "$armed_phase" = "expired" ] || [ "$armed_phase" = "returned" ]; then return; fi

  wanted=$(config_get .interface)
  if [ -n "$wanted" ] && [ "$wanted" != "auto" ]; then
    iface="$wanted"
  elif [ -z "$serving_iface" ] && [ "$armed_phase" = "unplug" ]; then
    iface=$(uplink_iface)
    [ -z "$iface" ] && iface=$(physical_ifaces | head -n1)
  fi
  if [ -z "$iface" ] || [ ! -e "/sys/class/net/$iface" ]; then
    set_state NO_SPARE_PORT "No wired network port found."
    return
  fi

  now=$(date +%s)
  if carrier "$iface"; then link_up="true"; else link_up="false"; fi
  case "$armed_phase" in
    unplug)
      expires=0
      local expires_iso
      expires_iso=$(config_get .armExpiresAt)
      [ -n "$expires_iso" ] && expires=$(date -d "$expires_iso" +%s 2>/dev/null || echo 0)
      if [ "$expires" -gt 0 ] && [ "$now" -gt "$expires" ]; then
        armed_phase="expired"
        set_state ARM_EXPIRED
        return
      fi
      if [ "$link_up" = "false" ]; then armed_phase="link"; set_state ARMED_WAITING_LINK; else set_state ARMED_WAITING_UNPLUG; fi
      ;;
    link)
      if [ "$link_up" = "true" ]; then
        set_state PROBING
        write_status
        sleep 5 # give a returning LAN switch port time to come up fully
        if probe_foreign_dhcp "$iface"; then
          armed_phase="returned"
          set_state DISARMED_RETURNED
          return
        fi
        start_serving "$iface" && { armed_phase="serving"; set_state SERVING; }
      else
        set_state ARMED_WAITING_LINK
      fi
      ;;
    serving)
      if [ "$link_up" = "false" ]; then
        # Cable pulled: keep the address, wait for the next machine/switch.
        set_state ARMED_WAITING_LINK "Cable unplugged. Connect the next machine, or plug the network back in to finish."
        return
      fi
      if [ $((now - last_probe)) -ge $PROBE_INTERVAL ] || [ "$state" = "ARMED_WAITING_LINK" ]; then
        if probe_foreign_dhcp "$iface"; then
          stop_serving
          armed_phase="returned"
          set_state DISARMED_RETURNED
          return
        fi
      fi
      set_state SERVING
      ;;
  esac
}

log "started"
while true; do
  handle_kit_request

  enabled=$(config_get .enabled)
  mode=$(config_get .mode)
  if [ "$enabled" != "true" ]; then
    stop_serving
    iface=""
    link_up="null"
    foreign=""
    armed_phase=""
    arm_session=""
    set_state DISABLED
  elif ! kit_ready; then
    stop_serving
    set_state KIT_MISSING
  elif [ "$mode" = "armed" ]; then
    tick_armed
  else
    tick_spare
  fi

  write_status
  sleep "$LOOP_SECONDS"
done
