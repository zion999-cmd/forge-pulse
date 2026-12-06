#!/usr/bin/env bash
# 部署安全防护负例（隔离环境）：危险恢复目标、缺确认、跨项目隔离
# 用法：./scripts/verify-guards.sh   （需要 deploy/.env 与已启动的 stack）
set -uo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"
source "$DIR/scripts/lib.sh"
set -a; source .env; set +a

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "PASS | $1 | $2"; }
bad()  { FAIL=$((FAIL+1)); echo "FAIL | $1 | $2"; }
expect_reject() { # id desc expected-substr cmd...
  local id="$1" desc="$2" want="$3"; shift 3
  local out code
  # 注意：lib.sh 打开了 set -e，必须在失败时不触发脚本退出
  if out="$("$@" 2>&1)"; then code=0; else code=$?; fi
  if [[ $code -ne 0 && "$out" == *"$want"* ]]; then ok "$id" "${desc}（退出码 ${code}，命中拒绝原因）"
  else bad "$id" "${desc}（退出码 ${code}；输出：${out:0:160}）"; fi
}

DUMP="$(ls -1 backups/*.dump 2>/dev/null | tail -1 || true)"
[[ -n "$DUMP" ]] || { echo "[guards] 需要先执行 backup.sh 生成备份" >&2; exit 2; }

# G1 业务库目标被拒绝
expect_reject G1 "拒绝恢复到业务库" "不在允许清单" \
  env FORGEPULSE_RESTORE_CONFIRM=isolated-test bash scripts/restore.sh "$DUMP" "$POSTGRES_DB"
# G2 任意第三方库名被拒绝
expect_reject G2 "拒绝任意目标库名（postgres）" "不在允许清单" \
  env FORGEPULSE_RESTORE_CONFIRM=isolated-test bash scripts/restore.sh "$DUMP" "postgres"
# G3 缺显式隔离确认被拒绝
expect_reject G3 "缺 FORGEPULSE_RESTORE_CONFIRM 被拒绝" "isolated-test" \
  env -u FORGEPULSE_RESTORE_CONFIRM bash scripts/restore.sh "$DUMP"
# G4 缺破坏性确认时 verify-deploy 被拒绝
expect_reject G4 "verify-deploy 缺授权被拒绝" "拒绝执行" \
  env -u FORGEPULSE_DEPLOY_VERIFY_CONFIRM node scripts/verify-deploy.mjs
# G5 缺 DISPOSABLE 声明被拒绝
expect_reject G5 "verify-deploy 缺 disposable 声明被拒绝" "DISPOSABLE" \
  env -u FORGEPULSE_DEPLOY_VERIFY_DISPOSABLE FORGEPULSE_DEPLOY_VERIFY_CONFIRM=isolated-test node scripts/verify-deploy.mjs

# G6 跨项目隔离：用显式标签创建"另一个项目"的同名服务容器，确认定位仍指向本项目
OTHER_NAME="forgepulse_other_db_$$"
docker run -d --name "$OTHER_NAME" \
  --label com.docker.compose.project=forgepulse_other \
  --label com.docker.compose.service=db \
  alpine:3.20 sleep 120 >/dev/null 2>&1 \
  || docker run -d --name "$OTHER_NAME" alpine:3.20 sleep 120 >/dev/null 2>&1
OTHER_CID="$(docker ps -q --filter "name=${OTHER_NAME}" | head -1)"
MINE="$(require_running db)"
if [[ -n "$OTHER_CID" && "$OTHER_CID" != "$MINE" ]]; then
  LOCATED="$(service_cid db)"
  # 本项目定位必须命中本项目容器，且绝不能命中另一个项目的容器
  if [[ "$LOCATED" == "$MINE" && "$LOCATED" != "$OTHER_CID" ]]; then
    ok G6 "跨项目隔离：同机存在其他项目同名 db 服务时，仍精确定位本项目容器"
  else
    bad G6 "跨项目隔离：定位结果错误（located=${LOCATED} mine=${MINE} other=${OTHER_CID}）"
  fi
else
  bad G6 "跨项目隔离：未能创建对照容器（other=${OTHER_CID} mine=${MINE}）"
fi
docker rm -f "$OTHER_NAME" >/dev/null 2>&1

echo "=============================================================="
echo "部署安全防护负例：PASS ${PASS} / FAIL ${FAIL}"
[[ "$FAIL" -eq 0 ]]
