#!/usr/bin/env bash
# ForgePulse 本地运行状态（单机、非容器）
#
# 显示：API/UI 进程与端口、健康检查结果、数据库目标（只显示库名）、日志位置。
# 退出码：0 = 目标都健康；1 = 有未运行/不健康的组件。
set -euo pipefail
source "$(cd "$(dirname "$0")" && pwd)/runtime-lib.sh"
load_env
config

# 端口/主机优先取运行记录（start.sh 写入），其次才用配置默认值
meta_get() { [[ -f "$1" ]] && grep -E "^$2=" "$1" | cut -d= -f2- || true; }
_api_host="$(meta_get "$META_API" host)"; [[ -n "$_api_host" ]] && FP_API_HOST="$_api_host"
_api_port="$(meta_get "$META_API" port)"; [[ -n "$_api_port" ]] && FP_API_PORT="$_api_port"
_ui_host="$(meta_get "$META_UI" host)";  [[ -n "$_ui_host" ]] && FP_UI_HOST="$_ui_host"
_ui_port="$(meta_get "$META_UI" port)";  [[ -n "$_ui_port" ]] && FP_UI_PORT="$_ui_port"

rc=0
describe() { # $1=name $2=pidfile $3=metafile $4=feature $5=url
  local name="$1" pidfile="$2" metafile="$3" feature="$4" url="$5"
  local pid
  pid="$(pid_alive_ours "$pidfile" "$metafile" "$feature" || true)"
  if [[ -z "$pid" ]]; then
    printf '%-4s %-10s\n' "$name" "未运行"
    rc=1
    return
  fi
  local port="" mode=""
  [[ -f "$metafile" ]] && { port="$(grep -E '^port=' "$metafile" | cut -d= -f2 || true)"; mode="$(grep -E '^mode=' "$metafile" | cut -d= -f2 || true)"; }
  local health="unhealthy"
  http_ok "$url" 1500 && health="ok"
  [[ "$health" == ok ]] || rc=1
  printf '%-4s pid=%-7s port=%-5s %s%s health=%s  %s\n' \
    "$name" "$pid" "${port:--}" "${mode:+mode=$mode }" "" "$health" "$url"
}

describe api "$PID_API" "$META_API" 'server/src/api/index.ts' "http://$FP_API_HOST:$FP_API_PORT/api/v1/health"
describe ui  "$PID_UI"  "$META_UI"  'vite'                        "http://$FP_UI_HOST:$FP_UI_PORT/"

# 数据源以**运行中的 API 记录**为准（启动时的 DATABASE_URL 可能已不在当前 shell 环境里）
_recorded_kind="$(meta_get "$META_API" dbKind)"
_recorded_target="$(meta_get "$META_API" dbTarget)"
if [[ -n "$_recorded_kind" ]]; then
  if [[ "$_recorded_kind" == PostgreSQL ]]; then
    # 本地联调组件（模拟从站 / Collector）：按进程判断，不用 HTTP 健康检查
describe_proc() { # $1=name $2=pidfile $3=metafile $4=feature $5=note
  local name="$1" pidfile="$2" metafile="$3" feature="$4" note="$5" pid
  pid="$(pid_alive_ours "$pidfile" "$metafile" "$feature" || true)"
  if [[ -z "$pid" ]]; then printf '%-4s %-10s %s\n' "$name" "未运行" "$note"; return; fi
  printf '%-4s pid=%-7s %s\n' "$name" "$pid" "$note"
}
describe_proc sim "$PID_SIM" "$META_SIM" 'server/src/modbus/sim/index.ts' "模拟从站（Modbus TCP ${FP_SIM_PORTS}）"
describe_proc collector "$PID_COLLECTOR" "$META_COLLECTOR" 'server/src/collector/index.ts' "Collector（ingest http://${FP_API_HOST}:${FP_API_PORT}/api/v1/ingest）"

echo "source  ${_recorded_target}（正式库：API 启动时由 DATABASE_URL 指定）"
  else
    # 本地联调组件（模拟从站 / Collector）：按进程判断，不用 HTTP 健康检查
describe_proc() { # $1=name $2=pidfile $3=metafile $4=feature $5=note
  local name="$1" pidfile="$2" metafile="$3" feature="$4" note="$5" pid
  pid="$(pid_alive_ours "$pidfile" "$metafile" "$feature" || true)"
  if [[ -z "$pid" ]]; then printf '%-4s %-10s %s\n' "$name" "未运行" "$note"; return; fi
  printf '%-4s pid=%-7s %s\n' "$name" "$pid" "$note"
}
describe_proc sim "$PID_SIM" "$META_SIM" 'server/src/modbus/sim/index.ts' "模拟从站（Modbus TCP ${FP_SIM_PORTS}）"
describe_proc collector "$PID_COLLECTOR" "$META_COLLECTOR" 'server/src/collector/index.ts' "Collector（ingest http://${FP_API_HOST}:${FP_API_PORT}/api/v1/ingest）"

echo "source  SQLite 本地开发数据源 → ${_recorded_target#SQLite }（非 PostgreSQL 正式验收库）"
    echo "⚠ 运行中的 API 使用本地 SQLite：页面数据不代表 PostgreSQL 正式验收数据。"
  fi
elif [[ -n "$(pid_alive_ours "$PID_API" "$META_API" 'server/src/api/index.ts' || true)" ]]; then
  # 本地联调组件（模拟从站 / Collector）：按进程判断，不用 HTTP 健康检查
describe_proc() { # $1=name $2=pidfile $3=metafile $4=feature $5=note
  local name="$1" pidfile="$2" metafile="$3" feature="$4" note="$5" pid
  pid="$(pid_alive_ours "$pidfile" "$metafile" "$feature" || true)"
  if [[ -z "$pid" ]]; then printf '%-4s %-10s %s\n' "$name" "未运行" "$note"; return; fi
  printf '%-4s pid=%-7s %s\n' "$name" "$pid" "$note"
}
describe_proc sim "$PID_SIM" "$META_SIM" 'server/src/modbus/sim/index.ts' "模拟从站（Modbus TCP ${FP_SIM_PORTS}）"
describe_proc collector "$PID_COLLECTOR" "$META_COLLECTOR" 'server/src/collector/index.ts' "Collector（ingest http://${FP_API_HOST}:${FP_API_PORT}/api/v1/ingest）"

echo "source  （运行中但启动记录缺失）$(db_summary)"
else
  # 本地联调组件（模拟从站 / Collector）：按进程判断，不用 HTTP 健康检查
describe_proc() { # $1=name $2=pidfile $3=metafile $4=feature $5=note
  local name="$1" pidfile="$2" metafile="$3" feature="$4" note="$5" pid
  pid="$(pid_alive_ours "$pidfile" "$metafile" "$feature" || true)"
  if [[ -z "$pid" ]]; then printf '%-4s %-10s %s\n' "$name" "未运行" "$note"; return; fi
  printf '%-4s pid=%-7s %s\n' "$name" "$pid" "$note"
}
describe_proc sim "$PID_SIM" "$META_SIM" 'server/src/modbus/sim/index.ts' "模拟从站（Modbus TCP ${FP_SIM_PORTS}）"
describe_proc collector "$PID_COLLECTOR" "$META_COLLECTOR" 'server/src/collector/index.ts' "Collector（ingest http://${FP_API_HOST}:${FP_API_PORT}/api/v1/ingest）"

echo "source  （API 未运行）$(db_summary)"
  db_warning || true
fi
echo "logs    ${LOG_DIR}（api.log / ui.log / ui-build.log）"
exit "$rc"
