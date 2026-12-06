#!/usr/bin/env bash
# 恢复：**只允许**恢复到独立目标库（默认 forgepulse_restore_test），禁止覆盖运行中的正式库
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"
set -a; source .env; set +a
FILE="${1:-}"
[[ -n "$FILE" && -f "$FILE" ]] || { echo "用法：restore.sh <backup.dump> [TARGET_DB]" >&2; exit 2; }
TARGET="${2:-forgepulse_restore_test}"
if [[ "$TARGET" == "$POSTGRES_DB" ]]; then
  echo "[restore] 拒绝恢复到运行中的正式库 $TARGET" >&2
  exit 3
fi
DB_CID="$(docker ps --filter label=com.docker.compose.service=db -q | head -1)"
docker exec "$DB_CID" psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS \"$TARGET\"" -c "CREATE DATABASE \"$TARGET\" OWNER \"$POSTGRES_USER\""
docker exec -i "$DB_CID" pg_restore -U "$POSTGRES_USER" -d "$TARGET" --no-owner --exit-on-error < "$FILE"
echo "[restore] 已恢复到 $TARGET"
