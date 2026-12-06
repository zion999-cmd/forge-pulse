#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"
echo "[version] git: $(git -C "$DIR/.." rev-parse --short HEAD)"
echo "[version] images:"
docker compose --env-file .env ps --format '{{.Service}}\t{{.Image}}\t{{.Status}}'
