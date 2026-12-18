#!/usr/bin/env bash
# Usage: ops/backup-db.sh   (prod VM only, run by wangbijib-backup.timer — infrastructure.md 5.2·5.3)
# pg_dump --format=custom | age -> R2 db/, and tar(.env, Caddyfile, compose file) | age -> R2 dr-config/.
# Plaintext never touches disk. Retention is the R2 lifecycle rule (30 days), not this script.
# Overrides: APP_DIR (default in lib.sh), PG_SERVICE (default postgres-prod),
#   BACKUP_LOCAL_DIR (copy encrypted files there instead of uploading to R2 — tests / manual runs).
set -Eeuo pipefail
# shellcheck source=ops/lib.sh
. "$(dirname "$0")/lib.sh"

PG_SERVICE="${PG_SERVICE:-postgres-prod}"
STEP="config"
WORK=""
trap 'send_alert "[서버] DB 백업 - 실패 (단계: ${STEP}, 종료 코드 $?)"' ERR
trap '[[ -z "$WORK" ]] || rm -rf "$WORK"' EXIT

cd "$APP_DIR"
RECIPIENT="$(env_get BACKUP_AGE_PUBLIC_KEY)"
[[ -n "$RECIPIENT" ]] || { echo "BACKUP_AGE_PUBLIC_KEY is empty" >&2; false; }
command -v age >/dev/null || { echo "age is not installed (sudo apt-get install -y age)" >&2; false; }
if [[ -z "${BACKUP_LOCAL_DIR:-}" ]]; then
  for k in R2_ENDPOINT R2_BUCKET R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY; do
    [[ -n "$(env_get "$k")" ]] || { echo "$k is empty" >&2; false; }
  done
fi

STAMP="$(date -u '+%Y%m%dT%H%M%SZ')"
WORK="$(mktemp -d)"
DB_NAME="wangbijib-$STAMP.dump.age"
CFG_NAME="wangbijib-config-$STAMP.tar.age"

STEP="pg_dump"
# shellcheck disable=SC2016 # expanded inside the container
docker compose exec -T "$PG_SERVICE" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' \
  | age -r "$RECIPIENT" -o "$WORK/$DB_NAME"

STEP="dr-config"
cfg=(.env)
for f in Caddyfile "$(env_get COMPOSE_FILE)"; do if [[ -n "$f" && -f "$f" ]]; then cfg+=("$f"); fi; done
tar -cf - "${cfg[@]}" | age -r "$RECIPIENT" -o "$WORK/$CFG_NAME"

STEP="upload"
if [[ -n "${BACKUP_LOCAL_DIR:-}" ]]; then
  mkdir -p "$BACKUP_LOCAL_DIR/db" "$BACKUP_LOCAL_DIR/dr-config"
  cp "$WORK/$DB_NAME" "$BACKUP_LOCAL_DIR/db/"
  cp "$WORK/$CFG_NAME" "$BACKUP_LOCAL_DIR/dr-config/"
else
  # rclone runs from its image so the host needs no install; remote "r2" is defined by env vars only
  r2() {
    docker run --rm -v "$WORK:/data:ro" \
      -e RCLONE_CONFIG_R2_TYPE=s3 -e RCLONE_CONFIG_R2_PROVIDER=Cloudflare \
      -e RCLONE_CONFIG_R2_ENDPOINT="$(env_get R2_ENDPOINT)" \
      -e RCLONE_CONFIG_R2_ACCESS_KEY_ID="$(env_get R2_ACCESS_KEY_ID)" \
      -e RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$(env_get R2_SECRET_ACCESS_KEY)" \
      -e RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true \
      rclone/rclone:1 "$@"
  }
  bucket="$(env_get R2_BUCKET)"
  r2 copyto "/data/$DB_NAME" "r2:$bucket/db/$DB_NAME"
  r2 copyto "/data/$CFG_NAME" "r2:$bucket/dr-config/$CFG_NAME"
fi

echo "backup ok: db/$DB_NAME dr-config/$CFG_NAME"
