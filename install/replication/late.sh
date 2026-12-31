#!/bin/sh
# NOMAD replication: runs inside the Ubuntu installer after the OS is on disk
# (autoinstall late-commands), with the new system mounted at /target. Installs
# the first-boot service that installs NOMAD and copies the content over, and
# makes sure the machine boots from its disk from now on instead of the network.
# @@NOMAD_VARS@@

set -e

source_host=$(echo "$NOMAD_BASE" | sed -e 's|^http://||' -e 's|[:/].*||')

http_get() {
  if command -v curl >/dev/null 2>&1; then curl -fsS -m 60 "$1"; else wget -qO- -T 60 "$1"; fi
}

iface=$(ip -o route get "$source_host" 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n1)
mac=$(cat "/sys/class/net/${iface}/address")

http_get "${NOMAD_BASE}/targets/${mac}/env" > /target/etc/nomad-replication.env
chmod 600 /target/etc/nomad-replication.env
. /target/etc/nomad-replication.env

http_get "${NOMAD_BASE}/scripts/firstboot.sh" > /target/usr/local/sbin/nomad-firstboot.sh
chmod 755 /target/usr/local/sbin/nomad-firstboot.sh

cat > /target/etc/systemd/system/nomad-firstboot.service <<'UNIT'
[Unit]
Description=Install Project NOMAD from the replication source
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/nomad-firstboot.sh
StandardOutput=journal+console
StandardError=journal+console
TimeoutStartSec=infinity
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
UNIT
mkdir -p /target/etc/systemd/system/multi-user.target.wants
ln -sf /etc/systemd/system/nomad-firstboot.service \
  /target/etc/systemd/system/multi-user.target.wants/nomad-firstboot.service

if [ -n "$NOMAD_HOSTNAME" ]; then
  echo "$NOMAD_HOSTNAME" > /target/etc/hostname
  sed -i "s/^127\.0\.1\.1.*/127.0.1.1 ${NOMAD_HOSTNAME}/" /target/etc/hosts || true
fi

# PXE-installed machines often keep the network first in the boot order, which
# would reinstall them on the next boot. Put the new Ubuntu entry first.
if command -v efibootmgr >/dev/null 2>&1; then
  entry=$(efibootmgr | sed -n 's/^Boot\([0-9A-Fa-f]\{4\}\)\*\{0,1\} *ubuntu.*/\1/Ip' | head -n1)
  order=$(efibootmgr | sed -n 's/^BootOrder: *//p')
  if [ -n "$entry" ] && [ -n "$order" ]; then
    rest=$(echo "$order" | tr ',' '\n' | grep -vi "^${entry}\$" | paste -sd, -)
    efibootmgr -o "${entry}${rest:+,$rest}" >/dev/null || true
  fi
fi

if command -v curl >/dev/null 2>&1; then
  curl -fsS -m 10 -H 'Content-Type: application/json' \
    -d '{"stage":"installing-nomad","message":"Ubuntu installed, restarting"}' \
    "${NOMAD_BASE}/targets/${mac}/status" >/dev/null 2>&1 || true
fi
