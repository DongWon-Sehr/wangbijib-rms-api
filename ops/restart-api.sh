#!/usr/bin/env bash
# Usage: /opt/wangbijib/ops/restart-api.sh [--edit]   (prod·dev VM — infrastructure.md 5.3)
# Recreates the API container so .env changes apply (`docker compose restart` does not re-read env_file).
# Keeps the running image tag: API_<ENV>_TAG in .env can be older than what the deploy job started.
# --edit: open .env in $EDITOR (default vi) first.
set -Eeuo pipefail
# shellcheck source=ops/lib.sh
. "$(dirname "$0")/lib.sh"
cd "$APP_DIR"

if [[ "${1:-}" == "--edit" ]]; then "${EDITOR:-vi}" .env; fi

svc="$(docker compose config --services | grep -E '^api-(prod|dev)$')"
tag_var="API_$(tr '[:lower:]' '[:upper:]' <<<"${svc#api-}")_TAG"
tag="$(docker inspect --format '{{.Config.Image}}' "$(docker compose ps -q "$svc")" | sed 's/.*://')"
[[ -n "$tag" ]] || { echo "running $svc container not found" >&2; exit 1; }

echo "recreating $svc with tag $tag"
export "$tag_var=$tag"
docker compose up -d --no-deps --force-recreate --wait "$svc"
docker compose ps "$svc"
