#!/usr/bin/env bash
# Wangbijib RMS — host bootstrap for a fresh Ubuntu 24.04 VM (prod or dev).
# Idempotent: safe to re-run. Contains no secrets (public repo).
#
# Usage (on the server, as the default sudo user, e.g. `ubuntu`):
#   sudo ./setup-host.sh --env prod                       # interactive Tailscale login (prints URL)
#   sudo TS_AUTHKEY=tskey-... ./setup-host.sh --env dev    # non-interactive Tailscale login
#   sudo ./setup-host.sh --env prod --close-public-ssh     # also block SSH outside Tailscale
#
# Steps: hostname · swap · apt upgrade · timezone · Docker · Tailscale · firewall (80/443) · /opt/wangbijib
# Manual steps that stay outside this script: Tailscale "Disable key expiry" (admin console),
# cloud firewall (OCI Security List: 80/443 in, no 22), DNS A records, .env files.
set -euo pipefail

ENV_NAME=""
CLOSE_PUBLIC_SSH=0
SWAP_SIZE="2G"
TIMEZONE="Asia/Seoul"
APP_DIR="/opt/wangbijib"

usage() { sed -n '2,13p' "$0"; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env) ENV_NAME="${2:-}"; shift 2 ;;
    --close-public-ssh) CLOSE_PUBLIC_SSH=1; shift ;;
    -h|--help) usage ;;
    *) echo "unknown option: $1" >&2; usage ;;
  esac
done

[[ "$ENV_NAME" == "prod" || "$ENV_NAME" == "dev" ]] || { echo "--env prod|dev is required" >&2; usage; }
[[ $EUID -eq 0 ]] || { echo "run with sudo" >&2; exit 1; }

HOSTNAME_NEW="wangbijib-rms-${ENV_NAME}-api"
APP_USER="${SUDO_USER:-ubuntu}"
log() { printf '\n==> %s\n' "$*"; }

# --- 1. hostname (keep it across reboots; cloud-init would reset it) ---
log "hostname: $HOSTNAME_NEW"
hostnamectl set-hostname "$HOSTNAME_NEW"
grep -qE "^127\.0\.1\.1\s+$HOSTNAME_NEW\$" /etc/hosts || echo "127.0.1.1 $HOSTNAME_NEW" >> /etc/hosts
if [[ -d /etc/cloud/cloud.cfg.d ]]; then
  echo "preserve_hostname: true" > /etc/cloud/cloud.cfg.d/99-hostname.cfg
fi

# --- 2. swap ---
if swapon --show=NAME --noheadings | grep -q .; then
  log "swap: already enabled, skip"
else
  log "swap: $SWAP_SIZE /swapfile"
  fallocate -l "$SWAP_SIZE" /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
fi
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
echo 'vm.swappiness=10' > /etc/sysctl.d/99-swap.conf
sysctl --quiet --system

# --- 3. packages + timezone ---
log "apt upgrade, timezone $TIMEZONE"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get upgrade -yq
apt-get install -yq ca-certificates curl unattended-upgrades
timedatectl set-timezone "$TIMEZONE"

# --- 4. Docker (official apt repo) ---
if command -v docker >/dev/null; then
  log "docker: already installed, skip"
else
  log "docker: install"
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get install -yq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
systemctl enable --now docker >/dev/null
usermod -aG docker "$APP_USER"

# --- 5. Tailscale ---
if ! command -v tailscale >/dev/null; then
  log "tailscale: install"
  curl -fsSL https://tailscale.com/install.sh | sh
fi
if tailscale status >/dev/null 2>&1; then
  log "tailscale: already logged in, skip login"
else
  log "tailscale: login (approve the URL with the Wangbijib tailnet admin if one is printed)"
  if [[ -n "${TS_AUTHKEY:-}" ]]; then
    tailscale up --hostname="$HOSTNAME_NEW" --authkey="$TS_AUTHKEY"
  else
    tailscale up --hostname="$HOSTNAME_NEW"
  fi
fi
TS_IP="$(tailscale ip -4 2>/dev/null || true)"

# --- 6. host firewall: allow 80/443, optionally block public 22 ---
RULES=/etc/iptables/rules.v4
SSH_RULE='-A INPUT -p tcp -m state --state NEW -m tcp --dport 22 -j ACCEPT'
if [[ -f "$RULES" ]] && grep -q 'icmp-host-prohibited' "$RULES"; then
  # OCI Ubuntu image: edit its default iptables rules (ufw conflicts with them).
  log "firewall: OCI iptables ($RULES)"
  [[ -f "$RULES.bak" ]] || cp "$RULES" "$RULES.bak"
  for port in 80 443; do
    line="-A INPUT -p tcp -m state --state NEW -m tcp --dport $port -j ACCEPT"
    if ! grep -qxF -- "$line" "$RULES"; then
      # insert just before the INPUT REJECT line
      sed -i "/^-A INPUT -j REJECT/i $line" "$RULES"
    fi
    iptables -C INPUT -p tcp -m state --state NEW -m tcp --dport "$port" -j ACCEPT 2>/dev/null \
      || iptables -I INPUT "$(iptables -L INPUT --line-numbers -n | awk '/REJECT/{print $1; exit}')" \
           -p tcp -m state --state NEW -m tcp --dport "$port" -j ACCEPT
  done
  if [[ $CLOSE_PUBLIC_SSH -eq 1 ]]; then
    [[ -n "$TS_IP" ]] || { echo "Tailscale is not up — refusing to close public SSH" >&2; exit 1; }
    sed -i "s|^$SSH_RULE\$|#&|" "$RULES"
    while iptables -D INPUT -p tcp -m state --state NEW -m tcp --dport 22 -j ACCEPT 2>/dev/null; do :; done
  fi
  iptables-restore --test < "$RULES"
  # never `netfilter-persistent save`: it would persist Tailscale's dynamic chains too
else
  # Other providers / plain Ubuntu: ufw.
  log "firewall: ufw"
  apt-get install -yq ufw
  ufw allow 80/tcp
  ufw allow 443/tcp
  ufw allow in on tailscale0
  if [[ $CLOSE_PUBLIC_SSH -eq 1 ]]; then
    [[ -n "$TS_IP" ]] || { echo "Tailscale is not up — refusing to close public SSH" >&2; exit 1; }
    ufw delete allow OpenSSH >/dev/null 2>&1 || true
    ufw delete allow 22/tcp >/dev/null 2>&1 || true
  elif ! ufw status | grep -q 'Status: active'; then
    ufw allow OpenSSH   # first run only, so a re-run never reopens a closed port 22
  fi
  ufw --force enable
fi

# --- 7. app directory ---
log "app dir: $APP_DIR"
install -d -o "$APP_USER" -g "$APP_USER" -m 0750 "$APP_DIR"
grep -q '^COMPOSE_FILE=' "$APP_DIR/.env" 2>/dev/null \
  || echo "COMPOSE_FILE=compose.${ENV_NAME}.yml" >> "$APP_DIR/.env"
chown "$APP_USER:$APP_USER" "$APP_DIR/.env"
chmod 600 "$APP_DIR/.env"

log "done"
echo "hostname : $(hostname)"
echo "swap     : $(swapon --show=SIZE --noheadings | head -1)"
echo "timezone : $(timedatectl show -p Timezone --value)"
echo "docker   : $(docker --version)"
echo "tailscale: ${TS_IP:-not connected}"
echo "public 22: $([[ $CLOSE_PUBLIC_SSH -eq 1 ]] && echo closed || echo 'unchanged (re-run with --close-public-ssh after testing Tailscale SSH)')"
[[ -f /var/run/reboot-required ]] && echo "NOTE: reboot required (sudo reboot)"
echo "Re-login for the docker group to apply to $APP_USER."
