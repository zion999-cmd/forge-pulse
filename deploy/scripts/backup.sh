#!/usr/bin/env bash
# PostgreSQL 逻辑备份（含业务事实/配置/身份/审计），默认写入 deploy/backups/
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"
set -a; source .env; set +a
OUT="${BACKUP_DIR:-$DIR/backups}"
mkdir -p "$OUT"
STAMP="$(date +%Y%m%d-%H%M%S)"
FILE="$OUT/forgepulse-$STAMP.dump"
# 使用容器内 pg_dump，避免宿主机安装依赖
DB_CID="$(docker ps --filter label=com.docker.compose.service=db -q | head -1)"
if ! docker exec "$DB_CID" pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc > "$FILE"; then
  rm -f "$FILE"
  echo "[backup] 失败：pg_dump 返回非零（详见上方错误）" >&2
  exit 1
fi
SIZE="$(wc -c < "$FILE" | tr -d ' ')"
[[ "${SIZE}" -gt 1000 ]] || { echo "[backup] 失败：备份文件过小（${SIZE}B）" >&2; exit 1; }
echo "[backup] 完成：${FILE}（${SIZE}B）"
