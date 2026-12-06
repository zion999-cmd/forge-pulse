#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
set -a; source "$DIR/.env"; set +a
cd "$DIR"
# 保留数据卷（业务事实不可丢）；如需彻底清理：docker compose down -v（会丢数据，勿在正式环境执行）
source "$DIR/scripts/lib.sh"
echo "[down] 仅停止本项目 $(compose_project)（数据卷保留）"
docker compose --env-file .env down
