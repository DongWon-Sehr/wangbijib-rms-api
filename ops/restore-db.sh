#!/usr/bin/env bash
# Usage: ops/restore-db.sh --identity <age-secret-key-file> [--keep] <wangbijib-*.dump.age>
# Restore verification (infrastructure.md 5.2): decrypts a backup into a throwaway postgres:16-alpine
# container, pg_restore, prints exact row counts per table ("table<TAB>count") and the elapsed seconds.
# Runs where the offline age secret key lives (operator machine with Docker), never on the VM.
# --keep leaves the container running (name printed) for manual inspection.
set -euo pipefail

IDENTITY=""
KEEP=0
FILE=""
usage() { sed -n '2p' "$0" >&2; exit 1; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --identity) IDENTITY="${2:-}"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    -h|--help) usage ;;
    *) [[ -z "$FILE" ]] || usage; FILE="$1"; shift ;;
  esac
done
[[ -f "$IDENTITY" && -f "$FILE" ]] || usage
command -v age >/dev/null || { echo "age is not installed" >&2; exit 1; }

START=$SECONDS
NAME="wangbijib-restore-$$"
docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=restore -e POSTGRES_DB=restore postgres:16-alpine >/dev/null
[[ $KEEP -eq 1 ]] || trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT

# TCP check: the image's init-phase temp server is socket-only, so only the final server answers on 127.0.0.1.
WAIT="${RESTORE_WAIT_SECONDS:-60}"
ready=0
for _ in $(seq 1 "$WAIT"); do
  if docker exec "$NAME" pg_isready -h 127.0.0.1 -U postgres -d restore >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[[ $ready -eq 1 ]] || { echo "restore postgres not ready within ${WAIT}s" >&2; exit 1; }

age -d -i "$IDENTITY" "$FILE" \
  | docker exec -i "$NAME" pg_restore -U postgres -d restore --no-owner --no-privileges --exit-on-error

psql() { docker exec -i "$NAME" psql -U postgres -d restore -XAt -v ON_ERROR_STOP=1 "$@"; }
tables="$(psql -c "select format('%I.%I', schemaname, tablename) from pg_tables
  where schemaname not in ('pg_catalog','information_schema') order by 1")"
for t in $tables; do
  printf '%s\t%s\n' "$t" "$(psql -c "select count(*) from $t")"
done
echo "restore ok in $((SECONDS - START))s"
[[ $KEEP -eq 0 ]] || echo "container kept: $NAME (docker rm -f $NAME)"
