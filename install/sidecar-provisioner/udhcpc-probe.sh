#!/bin/sh
# udhcpc hook used only to detect other DHCP servers on the replication port.
# Never configures the interface: it just records which server answered.
case "$1" in
  bound|renew)
    echo "${serverid:-unknown}" > "${PROBE_RESULT_FILE:-/tmp/dhcp-probe-result}"
    ;;
esac
exit 0
