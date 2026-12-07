#!/usr/bin/env bash
# ForgePulse 本地停止（单机、非容器）
#
# 用法：
#   ./scripts/stop.sh            # 停止 API + UI（默认）
#   ./scripts/stop.sh api|ui     # 只停其中一个
#   ./scripts/stop.sh --all      # 同默认
#
# 语义：先 SIGTERM 等待优雅退出（超时按 FP_STOP_TIMEOUT_MS，默认 20s），仍在则 SIGKILL；
#       只操作自己的 PID 文件并校验进程身份，不会误杀同机其它 node/vite 进程。
# 数据卷/数据库不受影响（本脚本不删除任何数据）。
set -euo pipefail
source "$(cd "$(dirname "$0")" && pwd)/runtime-lib.sh"
load_env
config
ensure_dirs

# 端口/主机优先取运行记录（start.sh 写入），避免停止时端口判断依赖重复传参
meta_get() { [[ -f "$1" ]] && grep -E "^$2=" "$1" | cut -d= -f2- || true; }
_api_host="$(meta_get "$META_API" host)"; [[ -n "$_api_host" ]] && FP_API_HOST="$_api_host"
_api_port="$(meta_get "$META_API" port)"; [[ -n "$_api_port" ]] && FP_API_PORT="$_api_port"
_ui_host="$(meta_get "$META_UI" host)";  [[ -n "$_ui_host" ]] && FP_UI_HOST="$_ui_host"
_ui_port="$(meta_get "$META_UI" port)";  [[ -n "$_ui_port" ]] && FP_UI_PORT="$_ui_port"

TARGETS=()
for arg in "$@"; do
  case "$arg" in
    api|ui|sim|collector) TARGETS+=("$arg") ;;
    --all) ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "[stop] 未知参数：$arg" >&2; exit 2 ;;
  esac
done
[[ ${#TARGETS[@]} -gt 0 ]] || TARGETS=(collector sim api ui)

stop_one() { # $1=name $2=pidfile $3=metafile $4=feature
  local name="$1" pidfile="$2" metafile="$3" feature="$4"
  local pid
  pid="$(pid_alive_ours "$pidfile" "$metafile" "$feature" || true)"
  if [[ -z "$pid" ]]; then
    echo "[stop] $name 未在运行（清理残留状态文件）"
    rm -f "$pidfile" "$metafile"
    return 0
  fi
  echo "[stop] 停止 ${name}（pid=${pid}）…"
  kill -TERM "$pid" 2>/dev/null || true
  local waited=0
  while (( waited < FP_STOP_TIMEOUT_MS )); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.2; waited=$(( waited + 200 ))
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo "[stop] $name 未在 ${FP_STOP_TIMEOUT_MS}ms 内退出 → SIGKILL" >&2
    kill -KILL "$pid" 2>/dev/null || true
    sleep 0.5
  fi
  if kill -0 "$pid" 2>/dev/null; then
    echo "[stop] 失败：${name}（pid=${pid}）仍然存活，请人工排查" >&2
    return 1
  fi
  rm -f "$pidfile" "$metafile"
  echo "[stop] $name 已停止"
}

rc=0
for target in "${TARGETS[@]}"; do
  case "$target" in
    api) stop_one api "$PID_API" "$META_API" 'server/src/api/index.ts' || rc=1 ;;
    ui) stop_one ui "$PID_UI" "$META_UI" 'vite' || rc=1 ;;
    sim) stop_one sim "$PID_SIM" "$META_SIM" 'server/src/modbus/sim/index.ts' || rc=1 ;;
    collector) stop_one collector "$PID_COLLECTOR" "$META_COLLECTOR" 'server/src/collector/index.ts' || rc=1 ;;
  esac
done

# 端口是否真的释放（防止子进程残留）
check_free() { # $1=port $2=host $3=label
  if port_busy "$1" "$2"; then
    local holder hpid hcmd hcwd
    holder="$(port_holder_info "$1")"
    IFS='|' read -r hpid hcmd hcwd <<< "$holder"
    echo "[stop] 注意：端口 $1（$3）仍被占用：pid=${hpid:-?} cwd=${hcwd:-?}" >&2
    echo "       命令：${hcmd:-?}" >&2
    echo "       处理：若是本项目旧进程，可用 ./scripts/start.sh --takeover 接管，或手动 kill ${hpid:-<pid>}" >&2
    return 1
  fi
  echo "[stop] 端口 $1（$3）已释放"
}
[[ " ${TARGETS[*]} " == *" api "* ]] && { check_free "$FP_API_PORT" "$FP_API_HOST" api || rc=1; }
[[ " ${TARGETS[*]} " == *" ui "* ]] && { check_free "$FP_UI_PORT" "$FP_UI_HOST" ui || rc=1; }

exit "$rc"
