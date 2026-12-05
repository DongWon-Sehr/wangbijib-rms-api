# shellcheck shell=bash
# Shared helpers for ops/*.sh (sourced). Never `set -x`: values read here are secrets.
APP_DIR="${APP_DIR:-/opt/wangbijib}"

# env_get KEY: last KEY=value in $APP_DIR/.env, surrounding quotes stripped.
# The file is not sourced, so values are never evaluated by the shell.
env_get() {
  local v
  v="$(sed -n "s/^$1=//p" "$APP_DIR/.env" 2>/dev/null | tail -n 1)"
  v="${v%$'\r'}"
  if [[ "$v" =~ ^\"(.*)\"$ || "$v" =~ ^\'(.*)\'$ ]]; then v="${BASH_REMATCH[1]}"; fi
  printf '%s' "$v"
}

# send_alert TEXT: [시스템] message to TELEGRAM_CHAT_ID_ALERT (Bot API direct); skipped if unset.
send_alert() {
  local token chat text
  token="$(env_get TELEGRAM_BOT_TOKEN)"
  chat="$(env_get TELEGRAM_CHAT_ID_ALERT)"
  text="$(printf '[시스템] %s\n호스트: %s\n시각: %s' "$1" "$(hostname)" "$(date '+%Y-%m-%d %H:%M:%S %Z')")"
  echo "ALERT: $text" >&2
  if [[ -z "$token" || -z "$chat" ]]; then
    echo "TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID_ALERT not set: alert not sent" >&2
    return 0
  fi
  curl -fsS -o /dev/null --max-time 20 "${TELEGRAM_API_BASE:-https://api.telegram.org}/bot${token}/sendMessage" \
    --data-urlencode "chat_id=${chat}" --data-urlencode "text=${text}" \
    || echo "telegram send failed" >&2
}
