#!/usr/bin/env bash
# ForgePulse 进程/端口盘点（回答"现在到底有哪些本项目的进程在跑"）
#
# 用法：./scripts/ps.sh            # 列出本项目相关进程与监听端口
#       ./scripts/ps.sh --ports    # 只列监听端口
#
# 识别方式：命令行包含本项目路径 / 本项目脚本名，或监听本脚本记录的端口。
# **不会**列出、也不会动其它项目的进程（如别的仓库的 5173）。
set -euo pipefail
source "$(cd "$(dirname "$0")" && pwd)/runtime-lib.sh"
load_env
config

meta_get() { [[ -f "$1" ]] && grep -E "^$2=" "$1" | cut -d= -f2- || true; }
_api_port="$(meta_get "$META_API" port)"; _api_port="${_api_port:-$FP_API_PORT}"
_ui_port="$(meta_get "$META_UI" port)";   _ui_port="${_ui_port:-$FP_UI_PORT}"

PORTS_ONLY=0
[[ "${1:-}" == "--ports" ]] && PORTS_ONLY=1

echo "项目目录：$ROOT"
echo "脚本管理的端口：api=${_api_port} ui=${_ui_port}"
echo

echo "—— 监听端口（本项目相关）——"
lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR==1 || $9 ~ /:(8104|8190|5279|5273|8090|8111|8115|5280|5281|5282|5283|5284|5290|5291|8106|8107)$/ {print $1, $2, $9}' | column -t || true

if [[ "$PORTS_ONLY" == 0 ]]; then
  echo
  echo "—— 本项目进程（vite / API / demo / verify / collector / sim）——"
  ps -eo pid,ppid,etime,command | grep -E "$ROOT/(node_modules/.bin/(vite|tsx)|server/src/(api/index|verify|collector|modbus/sim))|npm run (demo|start|dev)" | grep -v grep | grep -v "$0" | cut -c1-160 || echo "(无)"

  echo
  echo "—— 脚本管理的实例 ——"
  for pair in "api:$PID_API:$META_API:server/src/api/index.ts" "ui:$PID_UI:$META_UI:vite"; do
    IFS=':' read -r name pidfile metafile feature <<< "$pair"
    pid="$(pid_alive_ours "$pidfile" "$metafile" "$feature" || true)"
    if [[ -n "$pid" ]]; then
      port="$(meta_get "$metafile" port)"; mode="$(meta_get "$metafile" mode)"
      echo "$name  pid=$pid port=${port:--} ${mode:+mode=$mode}"
    else
      echo "$name  未运行（无有效 PID 记录）"
    fi
  done

  echo
  echo "提示：以上未由脚本管理的同类进程（例如遗留的 npm run demo）可用 ./scripts/stop.sh 之外的方式结束；"
  echo "      demo 栈默认占用 UI 5273 / API 8190，与正式栈 5279/8104 是两套，别在同一浏览器标签里混看。"
fi
