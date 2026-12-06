#!/usr/bin/env bash
# 备份恢复：**只允许**恢复到约定的隔离恢复库（默认 <POSTGRES_DB>_restore_test）
# 安全门：①目标名必须匹配允许清单；②目标库不得等于业务库；③必须显式确认测试环境；
#         ④DROP 前核对目标库所在 Connection 与本项目 db 服务一致。
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"
# shellcheck source=lib.sh
source "$DIR/scripts/lib.sh"
set -a; source .env; set +a

FILE="${1:-}"
TARGET="${2:-${POSTGRES_DB}_restore_test}"
[[ -n "$FILE" && -f "$FILE" ]] || { echo "用法：restore.sh <backup.dump> [<POSTGRES_DB>_restore_test]" >&2; exit 2; }

# ① 目标库允许清单（只允许 <业务库>_restore_test）
if [[ "$TARGET" != "${POSTGRES_DB}_restore_test" ]]; then
  echo "[restore] 拒绝：目标库 '$TARGET' 不在允许清单（仅允许 '${POSTGRES_DB}_restore_test'）" >&2
  exit 3
fi
# ② 保护业务库及其他既有库
if [[ "$TARGET" == "$POSTGRES_DB" ]]; then
  echo "[restore] 拒绝：禁止覆盖运行中的业务库 $TARGET" >&2
  exit 3
fi
# ③ 显式确认隔离环境（防止在正式环境误触发破坏性操作）
if [[ "${FORGEPULSE_RESTORE_CONFIRM:-}" != "isolated-test" ]]; then
  echo "[restore] 拒绝：必须显式设置 FORGEPULSE_RESTORE_CONFIRM=isolated-test 才能执行破坏性恢复" >&2
  exit 3
fi

DB_CID="$(require_running db)"
# ④ 核对目标库不属于其他 Compose 项目/其他实例：本项目 db 容器必须是唯一能连到该库的实例
PROJECT="$(compose_project)"
CIDS_IN_PROJECT="$(docker ps -q --filter "label=com.docker.compose.project=${PROJECT}" --filter "label=com.docker.compose.service=db" | wc -l | tr -d ' ')"
[[ "$CIDS_IN_PROJECT" == "1" ]] || { echo "[restore] 拒绝：项目 ${PROJECT} 内 db 容器数异常（${CIDS_IN_PROJECT}）" >&2; exit 4; }

echo "[restore] 目标库=${TARGET}（项目=${PROJECT}）；开始恢复 $FILE"
docker exec "$DB_CID" psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS \"$TARGET\"" -c "CREATE DATABASE \"$TARGET\" OWNER \"$POSTGRES_USER\""
docker exec -i "$DB_CID" pg_restore -U "$POSTGRES_USER" -d "$TARGET" --no-owner --exit-on-error < "$FILE"
echo "[restore] 完成：$TARGET"
