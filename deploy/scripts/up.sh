#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
set -a; source "$DIR/.env"; set +a
cd "$DIR"
[[ -f .env ]] || { echo "[up] 缺少 deploy/.env（参考 deploy/.env.example）" >&2; exit 1; }
"$DIR/scripts/gen-certs.sh" localhost
"$DIR/scripts/build-web.sh"
docker compose --env-file .env up -d --build
echo "[up] 等待健康检查…"
for i in $(seq 1 60); do
  if "$DIR/scripts/health.sh" >/dev/null 2>&1; then echo "[up] 就绪"; exit 0; fi
  sleep 3
done
echo "[up] 超时未就绪，请查看 docker compose logs api" >&2
exit 1
