#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
set -a; source "$DIR/.env"; set +a
cd "$DIR"
echo "[version] git: $(git -C "$DIR/.." rev-parse --short HEAD)"
echo "[version] images:"
source "$DIR/scripts/lib.sh"
echo "[version] project: $(compose_project)"
docker compose --env-file .env ps --format '{{.Service}}\t{{.Image}}\t{{.Status}}'
