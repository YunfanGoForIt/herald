#!/bin/bash
set -euo pipefail
. "$(dirname "$0")/instance.sh"
unit_dir="${HERALD_SYSTEMD_DIR:-/etc/systemd/system}"
install -d -m 700 "$HERALD_ETC_DIR" "$HERALD_DATA"
if [ ! -f "$HERALD_KEY" ]; then
  (umask 077; head -c 32 /dev/urandom > "$HERALD_KEY")
fi
if [ ! -f "$HERALD_CONFIG" ]; then
  install -m 644 "$HERALD_APP_DIR/config/profile.example.json" "$HERALD_CONFIG"
  echo "Created $HERALD_CONFIG from the example. Edit it, then run systemctl restart $HERALD_SERVICE"
fi
# The task networks have no route out. The egress proxy is the only way to the web.
docker network inspect "$HERALD_NET_INTERNAL" >/dev/null 2>&1 || docker network create --internal --subnet "$HERALD_SUBNET_INTERNAL" --gateway "$HERALD_GW_INTERNAL" "$HERALD_NET_INTERNAL"
docker network inspect "$HERALD_NET_GUEST" >/dev/null 2>&1 || docker network create --internal --subnet "$HERALD_SUBNET_GUEST" --gateway "$HERALD_GW_GUEST" "$HERALD_NET_GUEST"
unit=$(node "$instance_dir/instance.mjs" unit)
printf '%s\n' "$instance_settings" > "$HERALD_ETC_DIR/instance.env"
printf '%s\n' "$unit" > "$unit_dir/$HERALD_SERVICE.service"
chmod 644 "$unit_dir/$HERALD_SERVICE.service"
systemctl daemon-reload
systemctl enable --now "$HERALD_SERVICE"
echo "Dashboard (port $HERALD_PORT): open it and enter the setup token from $HERALD_DATA/control/setup-token"
