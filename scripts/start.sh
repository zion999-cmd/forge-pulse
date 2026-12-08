#!/usr/bin/env bash
# ForgePulse 本地启动（单机、非容器）：API + Web
#
# 用法：
#   ./scripts/start.sh                 # 启动 API + UI（UI 默认 preview，需已有 dist）
#   ./scripts/start.sh --build         # 先构建前端（VITE_API_BASE 注入）再启动
#   ./scripts/start.sh --dev           # UI 用 Vite 开发服务器（热更新）
#   ./scripts/start.sh api|ui          # 只启动其中一个
#   ./scripts/start.sh --force         # 已在运行时先停止再启动
#   ./scripts/start.sh --takeover      # 端口被本项目的旧进程（vite / API）占用时接管它
#   ./scripts/start.sh --with-sim      # 本地联调：额外启动 Modbus 模拟从站 + Collector（正式环境不要用）
#   npm run start -- --with-sim        # 同上（npm 需要 `--` 分隔；也兼容 `npm run start --with-sim`）
#   npm run start:chain               # 等价快捷方式
#
# 正式/容器化部署请用 deploy/scripts/up.sh（docker compose + Nginx + PostgreSQL）。
set -euo pipefail
source "$(cd "$(dirname "$0")" && pwd)/runtime-lib.sh"
load_env
config
ensure_dirs

TARGETS=()
DO_BUILD=0
FORCE=0
TAKEOVER=0
WITH_SIM=0
# npm 会把 `--with-sim` 当作 npm 配置（不进 argv），只能通过 npm_config_with_sim 看到：
# 这样 `npm run start --with-sim` 与 `npm run start -- --with-sim` 都能生效。
if [[ "${npm_config_with_sim:-}" == "true" ]]; then WITH_SIM=1; fi
for arg in "$@"; do
  case "$arg" in
    api|ui) TARGETS+=("$arg") ;;
    --build) DO_BUILD=1 ;;
    --dev) FP_UI_MODE=dev ;;
    --force) FORCE=1 ;;
    --takeover) TAKEOVER=1 ;;
    --with-sim) WITH_SIM=1 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "[start] 未知参数：$arg" >&2; exit 2 ;;
  esac
done
[[ ${#TARGETS[@]} -gt 0 ]] || TARGETS=(api ui)

log_line() { echo "[start] $*"; }

# ---------- 前置检查 ----------
command -v node >/dev/null || { echo "[start] 未找到 node（需要 Node.js 20+）" >&2; exit 3; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' \
  || { echo "[start] Node.js 版本过低：$(node -v)（需要 20+）" >&2; exit 3; }

for target in "${TARGETS[@]}"; do
  if [[ "$target" == api ]]; then
    pid="$(pid_alive_ours "$PID_API" "$META_API" 'server/src/api/index.ts' || true)"
    [[ -z "$pid" ]] || {
      if [[ "$FORCE" == 1 ]]; then log_line "API 已在运行（pid=${pid}），按 --force 先停止"; "$(dirname "$0")/stop.sh" api
      else log_line "API 已在运行（pid=${pid}）→ http://$FP_API_HOST:$FP_API_PORT"; continue; fi
    }
    if port_busy "$FP_API_PORT" "$FP_API_HOST"; then
      holder="$(port_holder_info "$FP_API_PORT")"
      IFS='|' read -r hpid hcmd hcwd <<< "$holder"
      echo "[start] 端口 $FP_API_PORT 已被占用：pid=${hpid:-?} cwd=${hcwd:-?}" >&2
      echo "        命令：${hcmd:-?}" >&2
      if [[ "$TAKEOVER" == 1 ]] && holder_is_ours "$hcmd"; then
        takeover_pid "$hpid" "端口 $FP_API_PORT" || { echo "[start] 接管失败（进程仍存活）" >&2; exit 4; }
      else
        echo "        处理：先停止该进程，或改用其它端口（FP_API_PORT=…），或加 --takeover 由脚本接管本项目旧进程" >&2
        [[ "$TAKEOVER" == 1 ]] && echo "        --takeover 仅接管 vite / server/src/api/index.ts 进程，当前占用者不匹配，拒绝接管" >&2
        exit 4
      fi
    fi
  else
    pid="$(pid_alive_ours "$PID_UI" "$META_UI" 'vite' || true)"
    [[ -z "$pid" ]] || {
      if [[ "$FORCE" == 1 ]]; then log_line "UI 已在运行（pid=${pid}），按 --force 先停止"; "$(dirname "$0")/stop.sh" ui
      else log_line "UI 已在运行（pid=${pid}）→ http://$FP_UI_HOST:$FP_UI_PORT"; continue; fi
    }
    if port_busy "$FP_UI_PORT" "$FP_UI_HOST"; then
      holder="$(port_holder_info "$FP_UI_PORT")"
      IFS='|' read -r hpid hcmd hcwd <<< "$holder"
      echo "[start] 端口 $FP_UI_PORT 已被占用：pid=${hpid:-?} cwd=${hcwd:-?}" >&2
      echo "        命令：${hcmd:-?}" >&2
      if [[ "$TAKEOVER" == 1 ]] && holder_is_ours "$hcmd"; then
        takeover_pid "$hpid" "端口 $FP_UI_PORT" || { echo "[start] 接管失败（进程仍存活）" >&2; exit 4; }
      else
        echo "        处理：先停止该进程，或改用其它端口（FP_UI_PORT=…），或加 --takeover 由脚本接管本项目旧进程" >&2
        [[ "$TAKEOVER" == 1 ]] && echo "        --takeover 仅接管 vite / server/src/api/index.ts 进程，当前占用者不匹配，拒绝接管" >&2
        exit 4
      fi
    fi
  fi
done

log_line "数据源：$(db_summary)"
require_postgres || exit 3
check_db || { log_line "数据库自检失败：API 不会启动（详见上方诊断）"; exit 4; }
check_db

# ---------- 启动 API ----------
if [[ " ${TARGETS[*]} " == *" api "* ]]; then
  if [[ "$(pid_alive_ours "$PID_API" "$META_API" 'server/src/api/index.ts' || true)" == "" ]]; then
    log_line "启动 API（$FP_API_HOST:${FP_API_PORT}）…"
    {
      echo "=== $(date '+%F %T') start api ==="
      echo "target=$(mask_dsn) plantConfig=$FP_PLANT_CONFIG"
    } >> "$LOG_DIR/api.log"
    PORT="$FP_API_PORT" HOST="$FP_API_HOST" \
    INGEST_TOKEN="$FP_INGEST_TOKEN" \
    PLANT_CONFIG="$FP_PLANT_CONFIG" \
    FORGEPULSE_COOKIE_AUTH="$FP_COOKIE_AUTH" \
    FORGEPULSE_COOKIE_SECURE="$FP_COOKIE_SECURE" \
    FORGEPULSE_ALLOWED_ORIGINS="$FP_ALLOWED_ORIGIN" \
      nohup "$ROOT/node_modules/.bin/tsx" server/src/api/index.ts >> "$LOG_DIR/api.log" 2>&1 &
    echo $! > "$PID_API"
    write_meta "$META_API" "$(cat "$PID_API")" "port=$FP_API_PORT
host=$FP_API_HOST
dbKind=$(db_kind)
dbTarget=$(mask_dsn)"
    if ! wait_healthy "http://$FP_API_HOST:$FP_API_PORT/api/v1/health" "$FP_READY_TIMEOUT_MS" api; then
      echo "[start] API 未能就绪，日志尾部：" >&2
      tail_log "$LOG_DIR/api.log" 30
      "$(dirname "$0")/stop.sh" api || true
      exit 5
    fi
    log_line "API 就绪：http://$FP_API_HOST:${FP_API_PORT}（日志 $LOG_DIR/api.log）"
  fi
fi

# ---------- 本地联调：模拟从站 + Collector（仅 --with-sim） ----------
if [[ "$WITH_SIM" == 1 ]]; then
  if [[ "$(pid_alive_ours "$PID_SIM" "$META_SIM" 'server/src/modbus/sim/index.ts' || true)" == "" ]]; then
    log_line "启动 Modbus 模拟从站（${FP_SIM_CONFIG}）…"
    : > "$LOG_DIR/sim.log"
    nohup "$ROOT/node_modules/.bin/tsx" server/src/modbus/sim/index.ts "$FP_SIM_CONFIG" >> "$LOG_DIR/sim.log" 2>&1 &
    echo $! > "$PID_SIM"
    write_meta "$META_SIM" "$(cat "$PID_SIM")" "config=$FP_SIM_CONFIG"
    # 就绪判据：从站端口可连（不是固定 sleep）
    sim_ready=0
    for attempt in $(seq 1 60); do
      if node -e '
        const net=require("node:net");const ports=process.argv[1].split(",").map(Number);
        let ok=0;for(const port of ports){const s=net.createConnection({host:"127.0.0.1",port});s.on("connect",()=>{s.destroy();if(++ok===ports.length)process.exit(0)});s.on("error",()=>process.exit(1));}
      ' "$FP_SIM_PORTS" 2>/dev/null; then sim_ready=1; break; fi
      sleep 0.5
    done
    if [[ "$sim_ready" == 1 ]]; then log_line "模拟从站就绪：$FP_SIM_PORTS"; else echo "[start] 模拟从站未就绪，见 $LOG_DIR/sim.log" >&2; tail_log "$LOG_DIR/sim.log" 20; "$(dirname "$0")/stop.sh" sim || true; exit 8; fi
  fi
  if [[ "$(pid_alive_ours "$PID_COLLECTOR" "$META_COLLECTOR" 'server/src/collector/index.ts' || true)" == "" ]]; then
    log_line "生成本地 Collector 配置（设备/unitId/寄存器取自 API **当前有效**配置，host/port 指向模拟从站）…"
    API_BASE="http://$FP_API_HOST:$FP_API_PORT" \
    INGEST_URL="http://$FP_API_HOST:$FP_API_PORT/api/v1/ingest" \
    INGEST_TOKEN="$FP_INGEST_TOKEN" \
    SIMULATOR_CONFIG="$FP_SIM_CONFIG" \
    COLLECTOR_CONFIG_OUT="$FP_COLLECTOR_CONFIG" \
      node "$ROOT/scripts/gen-collector-local.mjs" >> "$LOG_DIR/collector.log" 2>&1 \
      || { echo "[start] 生成 Collector 配置失败，见 $LOG_DIR/collector.log" >&2; tail_log "$LOG_DIR/collector.log" 20; exit 9; }
    log_line "启动 Collector（投递 $FP_API_BASE/api/v1/ingest）…"
    INGEST_URL="http://$FP_API_HOST:$FP_API_PORT/api/v1/ingest" \
    INGEST_TOKEN="$FP_INGEST_TOKEN" \
    COLLECTOR_CONFIG="$FP_COLLECTOR_CONFIG" \
      nohup "$ROOT/node_modules/.bin/tsx" server/src/collector/index.ts "$FP_COLLECTOR_CONFIG" >> "$LOG_DIR/collector.log" 2>&1 &
    echo $! > "$PID_COLLECTOR"
    write_meta "$META_COLLECTOR" "$(cat "$PID_COLLECTOR")" "ingestUrl=http://$FP_API_HOST:$FP_API_PORT/api/v1/ingest"
    log_line "Collector 已启动（日志 $LOG_DIR/collector.log）"
  fi
fi

# ---------- 启动 UI ----------
if [[ " ${TARGETS[*]} " == *" ui "* ]]; then
  if [[ "$(pid_alive_ours "$PID_UI" "$META_UI" 'vite' || true)" == "" ]]; then
    if [[ "$FP_UI_MODE" == preview ]]; then
      # preview 服务的是**已构建产物**：API 地址在构建期被写死。构建记录缺失或与当前 FP_API_BASE 不一致时
      # 必须重建，否则页面会请求到旧地址（真实踩坑：dist 里 baked 的是 8090，而 API 跑在 8104）。
      baked=""
      [[ -f "$ROOT/dist/.fp-api-base" ]] && baked="$(cat "$ROOT/dist/.fp-api-base" 2>/dev/null || true)"
      if [[ -f "$ROOT/dist/index.html" && "$baked" != "$FP_API_BASE" ]]; then
        log_line "检测到构建产物的 API 地址（${baked:-未记录}）与当前（${FP_API_BASE}）不一致 → 需要重建前端"
        DO_BUILD=1
      fi
      # 记录文件可能被手工改动（例如另一次不带 VITE_API_BASE 的 `npm run build` 覆盖了 dist）：
      # 以**产物实际内容**为准再校验一次，避免页面请求到错误地址。
      if [[ "$DO_BUILD" == 0 && -f "$ROOT/dist/index.html" ]] && ! grep -rqsF "$FP_API_BASE" "$ROOT/dist/assets"; then
        log_line "构建产物内未找到当前 API 地址（${FP_API_BASE}）→ 需要重建前端"
        DO_BUILD=1
      fi
      if [[ "$DO_BUILD" == 1 || ! -f "$ROOT/dist/index.html" ]]; then
        log_line "构建前端（VITE_API_BASE=${FP_API_BASE}）…"
        VITE_API_BASE="$FP_API_BASE" VITE_DATA_SOURCE=live npm run build >> "$LOG_DIR/ui-build.log" 2>&1 \
          || { echo "[start] 前端构建失败，见 $LOG_DIR/ui-build.log" >&2; tail_log "$LOG_DIR/ui-build.log" 20; exit 6; }
        printf '%s' "$FP_API_BASE" > "$ROOT/dist/.fp-api-base"
      fi
      # 运行时 API 地址：让 UI 始终请求**实际启动的 API**（即使 dist 是旧构建或改过端口）
      printf '{"apiBase":"%s","dbKind":"%s","dbTarget":"%s","generatedAt":%s}\n' \
        "$FP_API_BASE" "$(db_kind)" "$(mask_dsn)" "$(now_ms)" > "$ROOT/dist/fp-runtime.json"
      # 同时注入 index.html：内联同步可用（不依赖异步读取），并给静态资源加版本参数，
      # 避免浏览器继续使用上一次启动时缓存的 html/js（旧包可能仍指向旧端口）。
      node - "$ROOT/dist" "$FP_API_BASE" "$(now_ms)" <<'NODEINJECT'
const fs = require('node:fs')
const path = require('node:path')
const [distDir, apiBase, stamp] = process.argv.slice(2)
const file = path.join(distDir, 'index.html')
let html = fs.readFileSync(file, 'utf8')
html = html.replace(/(src|href)="(\/(?:assets|favicon)[^"?]*)(\?[^"]*)?"/g, (_m, attr, url) => `${attr}="${url}?v=${stamp}"`)
const inline = `<script>window.__FP_API_BASE__=${JSON.stringify(apiBase)};</script>`
html = html.includes('__FP_API_BASE__') ? html.replace(/<script>window\.__FP_API_BASE__=[^<]*<\/script>/, inline) : html.replace('</head>', `  ${inline}\n</head>`)
fs.writeFileSync(file, html)
process.stdout.write(`[start] index.html 已注入运行时 API 地址与资源版本 ${stamp}\n`)
NODEINJECT
      log_line "启动 UI（preview，$FP_UI_HOST:${FP_UI_PORT}，运行时 API 地址=${FP_API_BASE}）…"
      {
        echo "=== $(date '+%F %T') start ui (preview) ==="
        echo "apiBase=$FP_API_BASE  dist=dist/"
      } >> "$LOG_DIR/ui.log"
      nohup "$ROOT/node_modules/.bin/vite" preview --host "$FP_UI_HOST" --port "$FP_UI_PORT" --strictPort >> "$LOG_DIR/ui.log" 2>&1 &
    else
      log_line "启动 UI（dev，$FP_UI_HOST:${FP_UI_PORT}）…"
      {
        echo "=== $(date '+%F %T') start ui (dev) ==="
        echo "apiBase=$FP_API_BASE"
      } >> "$LOG_DIR/ui.log"
      VITE_API_BASE="$FP_API_BASE" VITE_DATA_SOURCE=live \
        nohup "$ROOT/node_modules/.bin/vite" --host "$FP_UI_HOST" --port "$FP_UI_PORT" --strictPort >> "$LOG_DIR/ui.log" 2>&1 &
    fi
    echo $! > "$PID_UI"
    write_meta "$META_UI" "$(cat "$PID_UI")" "port=$FP_UI_PORT
host=$FP_UI_HOST
mode=$FP_UI_MODE"
    if ! wait_healthy "http://$FP_UI_HOST:$FP_UI_PORT/" "$FP_READY_TIMEOUT_MS" ui; then
      echo "[start] UI 未能就绪，日志尾部：" >&2
      tail_log "$LOG_DIR/ui.log" 30
      "$(dirname "$0")/stop.sh" ui || true
      exit 7
    fi
    log_line "UI 就绪：http://$FP_UI_HOST:${FP_UI_PORT}（日志 $LOG_DIR/ui.log）"
  fi
fi

log_line "打开页面：http://$FP_UI_HOST:$FP_UI_PORT/  （API：${FP_API_BASE}）"
log_line "提示：若浏览器此前已打开该页面，请强制刷新一次（⌘⇧R / Ctrl+F5）以加载本次构建与运行时 API 地址"

"$(dirname "$0")/status.sh" || true
