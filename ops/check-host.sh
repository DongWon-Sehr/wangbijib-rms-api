#!/usr/bin/env bash
# Usage: ops/check-host.sh   (prod·dev VM, run every 5 min by wangbijib-check-host.timer — infrastructure.md 5.3)
# [서버] Telegram alert when: disk usage of / >= DISK_ALERT_PERCENT (80), memory used >= MEM_ALERT_PERCENT (90),
# a compose container's RestartCount increased, or a container became unhealthy.
# Disk/memory/unhealthy alert once on entering the state (again only after it cleared); state in $APP_DIR/.state/.
set -Eeuo pipefail
# shellcheck source=ops/lib.sh
. "$(dirname "$0")/lib.sh"

DISK_ALERT_PERCENT="${DISK_ALERT_PERCENT:-80}"
MEM_ALERT_PERCENT="${MEM_ALERT_PERCENT:-90}"
STATE_DIR="$APP_DIR/.state"
STATE="$STATE_DIR/check-host.state"
mkdir -p "$STATE_DIR"
touch "$STATE"
trap 'send_alert "[서버] 호스트 점검 - 스크립트 오류 (종료 코드 $?)"' ERR

cd "$APP_DIR"
now=()      # current state lines: "alarm <key>" / "restarts <container-id> <count>"
msgs=()

disk="$(df -P / | awk 'NR==2 {sub("%", "", $5); print $5}')"
if (( disk >= DISK_ALERT_PERCENT )); then now+=("alarm disk"); fi

if [[ -r /proc/meminfo ]]; then
  mem="$(awk '/^MemTotal:/ {t=$2} /^MemAvailable:/ {a=$2} END {printf "%d", (t-a)*100/t}' /proc/meminfo)"
  if (( mem >= MEM_ALERT_PERCENT )); then now+=("alarm mem"); fi
fi

ids="$(docker compose ps -aq)"
if [[ -n "$ids" ]]; then
  # shellcheck disable=SC2086 # word splitting of ids is intended
  info="$(docker inspect --format '{{.Id}} {{.Name}} {{.RestartCount}}' $ids)"
  while read -r id name restarts; do
    name="${name#/}"
    prev="$(awk -v id="$id" '$1 == "restarts" && $2 == id {print $3}' "$STATE")"
    if (( restarts > ${prev:-0} )); then msgs+=("컨테이너 비정상 재시작: $name (재시작 ${prev:-0} → ${restarts}회)"); fi
    now+=("restarts $id $restarts")
  done <<<"$info"
  unhealthy="$(docker compose ps -a --format '{{.Name}} {{.Health}}' | awk '$2 == "unhealthy" {print $1}')"
  for name in $unhealthy; do now+=("alarm unhealthy:$name"); done
fi

for line in ${now[@]+"${now[@]}"}; do
  [[ "$line" == alarm\ * ]] || continue
  grep -qxF "$line" "$STATE" && continue
  case "${line#alarm }" in
    disk) msgs+=("디스크 사용률 ${disk}% (기준 ${DISK_ALERT_PERCENT}%)") ;;
    mem) msgs+=("메모리 사용률 ${mem}% (기준 ${MEM_ALERT_PERCENT}%)") ;;
    unhealthy:*) msgs+=("컨테이너 unhealthy: ${line#alarm unhealthy:}") ;;
  esac
done

printf '%s\n' ${now[@]+"${now[@]}"} > "$STATE"
if (( ${#msgs[@]} > 0 )); then send_alert "$(printf '[서버] 호스트 - 경고\n%s' "$(printf -- '- %s\n' "${msgs[@]}")")"; fi
