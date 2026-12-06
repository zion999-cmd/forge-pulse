#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
set -a; source "$DIR/.env"; set +a
PORT="$(grep -E '^HTTPS_PORT=' "$DIR/.env" 2>/dev/null | cut -d= -f2 || true)"
PORT="${PORT:-8443}"
# 通过 HTTPS 走完整链路（Nginx → API）
# 先确认本项目 API 容器在运行（避免把其他项目/旧容器当作本服务）
CID="$(source "$DIR/scripts/lib.sh" && require_running api)"
code="$(curl -sk -o /dev/null -w '%{http_code}' "https://localhost:${PORT}/api/v1/health")"
echo "[health] HTTP $code"
[[ "$code" == "200" ]]
