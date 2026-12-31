#!/bin/bash
# NOMAD replication: first boot of a freshly installed replica. Installs Docker
# from the source's replication kit, installs NOMAD from the source, then waits
# while the new admin copies the content over (ReplicationImportJob). Progress is
# shown on the screen and on the source's Replicate page.
#
# When it is done the machine beeps and, by default, powers off: no screen is
# needed to know it finished. On an error it keeps beeping and stays on; this
# service stays enabled, so a restart resumes where it stopped.

set -u
. /etc/nomad-replication.env

BASE="${NOMAD_SOURCE}/api/replication/peer/${NOMAD_TOKEN}"
NOMAD_DIR=/opt/project-nomad
RESULT="${NOMAD_DIR}/storage/.replication-import-result.json"
LOG=/var/log/nomad-firstboot.log

say() {
  echo "[NOMAD] $*" | tee -a "$LOG"
  printf '\r\n  NOMAD %s: %s\r\n' "$NOMAD_HOSTNAME" "$*" > /dev/tty1 2>/dev/null || true
}

report() {
  local stage="$1" message="$2"
  message=${message//\"/\'}
  curl -fsS -m 10 -H 'Content-Type: application/json' \
    -d "{\"stage\":\"${stage}\",\"message\":\"${message}\"}" \
    "${BASE}/targets/${NOMAD_MAC}/status" >/dev/null 2>&1 || true
}

beep() {
  local count="$1" i
  modprobe pcspkr 2>/dev/null || true
  for ((i = 0; i < count; i++)); do
    printf '\a' > /dev/tty1 2>/dev/null || true
    printf '\a' > /dev/console 2>/dev/null || true
    sleep 0.4
  done
}

fail() {
  say "ERROR: $*"
  say "Fix the problem and restart this machine to try again. Log: ${LOG}"
  report error "$*"
  while true; do
    beep 5
    sleep 30
  done
}

say "Setting up NOMAD from ${NOMAD_SOURCE}. Do not unplug this machine."

until curl -fsS -m 5 "${BASE}/ping" >/dev/null 2>&1; do
  say "Waiting for the source NOMAD at ${NOMAD_SOURCE}..."
  sleep 10
done

report installing-nomad "Installing Docker"
if ! command -v docker >/dev/null 2>&1; then
  say "Installing Docker from the source..."
  list=/etc/apt/sources.list.d/nomad-replication.list
  echo "deb [trusted=yes] ${BASE}/kit/apt ./" > "$list"
  apt_opts=(-o "Dir::Etc::sourcelist=${list}" -o "Dir::Etc::sourceparts=-" -o "APT::Get::List-Cleanup=0")
  DEBIAN_FRONTEND=noninteractive apt-get "${apt_opts[@]}" update >> "$LOG" 2>&1 \
    || fail "Could not read the Docker packages from the source"
  DEBIAN_FRONTEND=noninteractive apt-get "${apt_opts[@]}" install -y --no-install-recommends \
    docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >> "$LOG" 2>&1 \
    || fail "Docker installation failed"
  rm -f "$list"
  systemctl enable --now docker >> "$LOG" 2>&1 || true
fi

if [[ ! -f "${NOMAD_DIR}/compose.yml" ]] || ! docker inspect nomad_admin >/dev/null 2>&1; then
  report installing-nomad "Installing NOMAD"
  say "Installing NOMAD..."
  curl -fsS "${BASE}/scripts/install_nomad.sh" -o /tmp/install_nomad.sh || fail "Could not download the installer"
  bash /tmp/install_nomad.sh --replica-of "$BASE" --replica-mac "$NOMAD_MAC" \
    --replica-hostname "$NOMAD_HOSTNAME" >> "$LOG" 2>&1 \
    || fail "NOMAD installation failed (see ${LOG})"
else
  # Resuming after a restart: the admin picks up the import marker on its own boot.
  docker start nomad_admin >/dev/null 2>&1 || true
fi

say "NOMAD is installed. Copying content from the source, this can take a while..."
last=""
while true; do
  status=$(sed -n 's/.*"status" *: *"\([a-z]*\)".*/\1/p' "$RESULT" 2>/dev/null)
  message=$(sed -n 's/.*"message" *: *"\([^"]*\)".*/\1/p' "$RESULT" 2>/dev/null)
  if [[ "$status" == "done" ]]; then
    break
  elif [[ "$status" == "error" ]]; then
    fail "Copying content failed: ${message}"
  fi
  if [[ -n "$message" && "$message" != "$last" ]]; then
    say "$message"
    last="$message"
  fi
  sleep 15
done

systemctl disable nomad-firstboot.service >/dev/null 2>&1 || true
rm -f /etc/nomad-replication.env

say "DONE. This NOMAD is ready."
case "${NOMAD_FINISH_ACTION:-poweroff}" in
  poweroff)
    say "Powering off in 30 seconds."
    beep 3
    sleep 30
    systemctl poweroff
    ;;
  reboot)
    beep 3
    systemctl reboot
    ;;
  *)
    beep 3
    ;;
esac
