#!/usr/bin/env bash
# Usage: sudo /opt/wangbijib/ops/install-systemd.sh --env prod|dev
# Installs/updates ops/systemd units and enables the timers: host check (prod·dev), backup (prod only).
# Manual on purpose: the deploy job only copies ops/, it never installs or starts units. Re-run after unit changes.
set -euo pipefail

ENV_NAME=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --env) ENV_NAME="${2:-}"; shift 2 ;;
    *) sed -n '2p' "$0" >&2; exit 1 ;;
  esac
done
[[ "$ENV_NAME" == "prod" || "$ENV_NAME" == "dev" ]] || { sed -n '2p' "$0" >&2; exit 1; }
[[ $EUID -eq 0 ]] || { echo "run with sudo" >&2; exit 1; }

SRC="$(cd "$(dirname "$0")/systemd" && pwd)"
APP_USER="${SUDO_USER:-ubuntu}"
units=(wangbijib-check-host)
if [[ "$ENV_NAME" == prod ]]; then
  units+=(wangbijib-backup)
  command -v age >/dev/null || apt-get install -yq age
fi

for u in "${units[@]}"; do
  for ext in service timer; do
    sed "s/^User=.*/User=$APP_USER/" "$SRC/$u.$ext" > "/etc/systemd/system/$u.$ext"
  done
done
systemctl daemon-reload
for u in "${units[@]}"; do systemctl enable --now "$u.timer"; done
systemctl list-timers 'wangbijib-*' --no-pager
