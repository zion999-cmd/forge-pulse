#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
PORT="$(grep -E '^HTTPS_PORT=' "$DIR/.env" 2>/dev/null | cut -d= -f2 || true)"
PORT="${PORT:-8443}"
# 通过 HTTPS 走完整链路（Nginx → API）
code="$(curl -sk -o /dev/null -w '%{http_code}' "https://localhost:${PORT}/api/v1/health")"
echo "[health] HTTP $code"
[[ "$code" == "200" ]]
