#!/usr/bin/env bash
# ForgePulse 本地运行状态（单机、非容器）
#
# 显示：API/UI 进程与端口、健康检查结果、数据库目标（只显示库名）、本地联调组件（sim/collector）、日志位置。
# 退出码：0 = API/UI 均健康；1 = 有未运行/不健康的组件。
set -euo pipefail
source "$(cd "$(dirname "$0")" && pwd)/runtime-lib.sh"
load_env
config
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
  local port="" mode="" health="unhealthy"
  [[ -f "$metafile" ]] && { port="$(grep -E '^port=' "$metafile" | cut -d= -f2 || true)"; mode="$(grep -E '^mode=' "$metafile" | cut -d= -f2 || true)"; }
  http_ok "$url" 1500 && health="ok"
  [[ "$health" == ok ]] || rc=1
  printf '%-4s pid=%-7s port=%-5s %shealth=%s  %s\n' "$name" "$pid" "${port:--}" "${mode:+mode=$mode }" "$health" "$url"
}

describe api "$PID_API" "$META_API" 'server/src/api/index.ts' "http://${FP_API_HOST}:${FP_API_PORT}/api/v1/health"
describe ui "$PID_UI" "$META_UI" 'vite' "http://${FP_UI_HOST}:${FP_UI_PORT}/"

describe_proc() { # $1=name $2=pidfile $3=metafile $4=feature $5=note
  local name="$1" pidfile="$2" metafile="$3" feature="$4" note="$5" pid
  pid="$(pid_alive_ours "$pidfile" "$metafile" "$feature" || true)"
  if [[ -z "$pid" ]]; then printf '%-10s %-10s %s\n' "$name" "未运行" "$note"; return; fi
  printf '%-10s pid=%-7s %s\n' "$name" "$pid" "$note"
}
describe_proc sim "$PID_SIM" "$META_SIM" 'server/src/modbus/sim/index.ts' "模拟从站（Modbus TCP ${FP_SIM_PORTS}）"
describe_proc collector "$PID_COLLECTOR" "$META_COLLECTOR" 'server/src/collector/index.ts' "Collector（ingest http://${FP_API_HOST}:${FP_API_PORT}/api/v1/ingest）"

# 数据源：唯一 PostgreSQL（ADR-postgresql-only）；优先显示运行中 API 实际使用的库（不含凭据）
recorded="$( [[ -f "$META_API" ]] && grep -E '^dbTarget=' "$META_API" | cut -d= -f2- || true )"
if [[ -n "$recorded" ]]; then
  echo "source  ${recorded}"
else
  echo "source  $(db_summary)"
fi
db_warning || true
echo "logs    ${LOG_DIR}（api.log / ui.log / ui-build.log）"
exit "$rc"
