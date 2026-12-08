#!/usr/bin/env bash
# ForgePulse 本地单实例运行库（start.sh / stop.sh / status.sh 共用）
#
# 设计约束：
#  - **不误杀**：只操作自己写下的 PID 文件，并且校验进程启动时间 + 命令行特征，防止 PID 复用误杀；
#  - **不以固定 sleep 判定就绪**：一律轮询健康检查（有超时与明确失败）；
#  - 所有路径、端口、日志可被环境变量覆盖；不读取/不打印任何密钥。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

RUN_DIR="${FP_RUN_DIR:-$ROOT/.run}"
LOG_DIR="$RUN_DIR/logs"
PID_API="$RUN_DIR/api.pid"
PID_UI="$RUN_DIR/ui.pid"
PID_SIM="$RUN_DIR/sim.pid"
PID_COLLECTOR="$RUN_DIR/collector.pid"
META_API="$RUN_DIR/api.meta"
META_UI="$RUN_DIR/ui.meta"
META_SIM="$RUN_DIR/sim.meta"
META_COLLECTOR="$RUN_DIR/collector.meta"

# ---- 可覆盖配置（也可写入 .env.local，见 load_env） ----
load_env() {
  local file="${FP_ENV_FILE:-$ROOT/.env.local}"
  if [[ -f "$file" ]]; then
    # 只导出形如 KEY=VALUE 的行；忽略注释与空行
    set -a
    # shellcheck disable=SC1090
    source <(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$file")
    set +a
  fi
}

config() {
  FP_API_HOST="${FP_API_HOST:-127.0.0.1}"
  FP_API_PORT="${FP_API_PORT:-8104}"
  FP_UI_HOST="${FP_UI_HOST:-127.0.0.1}"
  FP_UI_PORT="${FP_UI_PORT:-5279}"
  FP_UI_MODE="${FP_UI_MODE:-preview}"          # preview（默认，服务已构建产物）| dev（Vite 开发服务器）
  FP_READY_TIMEOUT_MS="${FP_READY_TIMEOUT_MS:-60000}"
  FP_STOP_TIMEOUT_MS="${FP_STOP_TIMEOUT_MS:-20000}"
  FP_PLANT_CONFIG="${FP_PLANT_CONFIG:-server/config/plant.poc.json}"
  # ADR：服务端唯一业务数据库是 PostgreSQL（无 SQLite 后备）
  if [[ -z "${DATABASE_URL:-}" && -f .env.local ]]; then
    DATABASE_URL="$(grep -E '^DATABASE_URL=' .env.local 2>/dev/null | tail -1 | cut -d= -f2- || true)"
  fi
  DATABASE_URL="${DATABASE_URL:-}"
  # 子进程（API / Collector / CLI / 自检）需要看到同一个连接目标
  export DATABASE_URL
  # 本地联调链路（模拟从站 + Collector）默认端口与配置
  FP_SIM_CONFIG="${FP_SIM_CONFIG:-server/config/simulator.example.json}"
  FP_SIM_PORTS="${FP_SIM_PORTS:-15021,15022,15023,15024}"
  FP_COLLECTOR_CONFIG="${FP_COLLECTOR_CONFIG:-$RUN_DIR/collector.local.json}"
  FP_INGEST_TOKEN="${FP_INGEST_TOKEN:-local-dev-token}"      # 仅本地；正式环境用 deploy/.env
  FP_COOKIE_AUTH="${FP_COOKIE_AUTH:-1}"
  FP_COOKIE_SECURE="${FP_COOKIE_SECURE:-0}"                  # 本机 http；生产必须 1（见 deploy/）
  export FP_API_BASE="${FP_API_BASE:-http://$FP_API_HOST:$FP_API_PORT}"
  # 允许来源：**显式白名单**（不使用通配）。本机 UI 同时可通过 127.0.0.1 与 localhost 访问，
  # 两者是不同的 Origin；只放行其中一个会让另一个在浏览器里表现为 "Failed to fetch"（CORS 拦截）。
  if [[ -z "${FP_ALLOWED_ORIGIN:-}" ]]; then
    if [[ "$FP_UI_HOST" == "127.0.0.1" || "$FP_UI_HOST" == "localhost" ]]; then
      FP_ALLOWED_ORIGIN="http://127.0.0.1:$FP_UI_PORT,http://localhost:$FP_UI_PORT"
    else
      FP_ALLOWED_ORIGIN="http://$FP_UI_HOST:$FP_UI_PORT"
    fi
  fi
  export FP_ALLOWED_ORIGIN
}

ensure_dirs() { mkdir -p "$RUN_DIR" "$LOG_DIR"; }

now_ms() { node -e 'process.stdout.write(String(Date.now()))'; }

http_ok() { # $1=url  $2=timeoutMs(默认 1500)
  node -e '
    const [url, t] = [process.argv[1], Number(process.argv[2] || 1500)]
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), t)
    fetch(url, { signal: ctl.signal })
      .then((r) => process.exit(r.ok ? 0 : 1))
      .catch(() => process.exit(1))
      .finally(() => clearTimeout(timer))
  ' "$1" "${2:-1500}"
}

port_busy() { # $1=port  $2=host
  node -e '
    const net = require("node:net")
    const [port, host] = [Number(process.argv[1]), process.argv[2]]
    const srv = net.createServer()
    srv.once("error", (e) => process.exit(e.code === "EADDRINUSE" ? 0 : 2))
    srv.once("listening", () => srv.close(() => process.exit(1)))
    srv.listen({ port, host, exclusive: true })
  ' "$1" "$2"
}

wait_healthy() { # $1=url $2=timeoutMs $3=label
  local url="$1" timeout_ms="$2" label="$3" waited=0
  while (( waited < timeout_ms )); do
    if http_ok "$url" 1500; then return 0; fi
    sleep 0.5; waited=$(( waited + 500 ))
  done
  echo "[$label] 健康检查超时（${timeout_ms}ms）：$url" >&2
  return 1
}

# 进程身份校验：PID 存在 且 命令行包含特征串 且 启动时间与记录一致（防 PID 复用）
pid_alive_ours() { # $1=pidfile $2=metafile $3=cmdline-feature
  local pidfile="$1" metafile="$2" feature="$3"
  [[ -f "$pidfile" ]] || return 1
  local pid; pid="$(cat "$pidfile" 2>/dev/null || true)"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  local cmd; cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  [[ "$cmd" == *"$feature"* ]] || return 1
  if [[ -f "$metafile" ]]; then
    local recorded; recorded="$(grep -E '^lstart=' "$metafile" | cut -d= -f2- || true)"
    local current; current="$(ps -p "$pid" -o lstart= 2>/dev/null | sed 's/^ *//;s/ *$//' || true)"
    [[ -z "$recorded" || "$recorded" == "$current" ]] || return 1
  fi
  echo "$pid"
}

write_meta() { # $1=metafile $2=pid $3=extra lines
  {
    echo "pid=$2"
    echo "lstart=$(ps -p "$2" -o lstart= 2>/dev/null | sed 's/^ *//;s/ *$//')"
    echo "startedAt=$(now_ms)"
    printf '%s\n' "$3"
  } > "$1"
}

# 端口占用者信息：pid|命令行(截断)|工作目录（无占用时输出空）
port_holder_info() { # $1=port
  local port="$1" pid cmd cwd
  pid="$(lsof -nP -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null | head -1 || true)"
  [[ -n "$pid" ]] || return 0
  cmd="$(ps -p "$pid" -o command= 2>/dev/null | cut -c1-160 || true)"
  cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1 || true)"
  printf '%s|%s|%s\n' "$pid" "$cmd" "$cwd"
}

# 占用者看起来就是本项目自己的进程（vite / API 入口）才允许接管
holder_is_ours() { # $1=cmdline
  [[ "$1" == *"vite"* || "$1" == *"server/src/api/index.ts"* ]]
}

# 接管：先 SIGTERM，等待 5s，仍在则 SIGKILL
takeover_pid() { # $1=pid $2=label
  local pid="$1" label="$2" waited=0
  kill -TERM "$pid" 2>/dev/null || true
  while (( waited < 5000 )); do
    kill -0 "$pid" 2>/dev/null || { echo "[takeover] 已停止占用 $label 的进程 $pid"; return 0; }
    sleep 0.2; waited=$(( waited + 200 ))
  done
  kill -KILL "$pid" 2>/dev/null || true
  sleep 0.5
  kill -0 "$pid" 2>/dev/null && return 1
  echo "[takeover] 已强制停止占用 $label 的进程 $pid"
  return 0
}

# ADR-postgresql-only：必须提供 PostgreSQL 连接串（不降级到 SQLite）
require_postgres() {
  if [[ -z "${DATABASE_URL:-}" ]]; then
    echo "[preflight] 未配置 DATABASE_URL：ForgePulse 只使用 PostgreSQL（见 docs/decisions/ADR-postgresql-only.md），不提供 SQLite 本地库。" >&2
    echo "  请设置 DATABASE_URL=postgres://<user>:<pass>@<host>:5432/<db>（开发/测试请使用独立的隔离库），" >&2
    echo "  或写入 .env.local： DATABASE_URL=postgres://…" >&2
    return 1
  fi
  case "${DATABASE_URL}" in
    postgres://*|postgresql://*) return 0 ;;
    *) echo "[preflight] DATABASE_URL 协议必须是 postgres://（当前：${DATABASE_URL%%:*}…）" >&2; return 1 ;;
  esac
}

mask_dsn() { # 只显示库名，不泄露凭据
  local dsn="${DATABASE_URL:-}"
  if [[ -z "$dsn" ]]; then echo "未配置（需要 DATABASE_URL=postgres://…）"; return; fi
  node -e '
    try { const u = new URL(process.argv[1]); console.log(`PostgreSQL ${u.hostname}:${u.port || 5432}/${u.pathname.replace(/^\//, "")}`) }
    catch { console.log("PostgreSQL (DATABASE_URL 无法解析)") }
  ' "$dsn"
}

# 数据源：唯一 PostgreSQL（ADR-postgresql-only）
db_kind() { echo "PostgreSQL"; }
db_summary() {
  if [[ -n "${DATABASE_URL:-}" ]]; then echo "$(mask_dsn)"; else echo "未配置 DATABASE_URL（API 将拒绝启动）"; fi
}
db_warning() {
  [[ -n "${DATABASE_URL:-}" ]] && return 0
  echo "⚠ 未配置 DATABASE_URL：ForgePulse 只使用 PostgreSQL，不提供 SQLite 本地库（ADR-postgresql-only）。"
  echo "  请在 .env.local 设置 DATABASE_URL=postgres://<user>:<pass>@<host>:5432/<db>，或使用隔离的测试库。"
}

check_db() {
  # PostgreSQL 连接自检（5s 超时，只读）。失败按原因分类打印，绝不回退 SQLite。
  [[ -z "${DATABASE_URL:-}" ]] && return 1
  local out status code
  status=0
  out="$(node "${ROOT}/scripts/lib/db-probe.mjs" 2>&1)" || status=$?
  if [[ $status -eq 0 && "$out" == OK\ * ]]; then echo "[preflight] 数据库：${out#OK }"; return 0; fi
  code="${out#ERR }"; code="${code%% *}"
  echo "[preflight] 无法连接 PostgreSQL（$(mask_dsn)）：" >&2
  case "$code" in
    28P01) echo "  凭据无效（28P01）：核对 DATABASE_URL 中的用户名/口令。" >&2 ;;
    28000) echo "  认证被拒绝（28000）：核对 pg_hba.conf 与账号口令。" >&2 ;;
    3D000) echo "  数据库不存在（3D000）：createdb -h <host> -p <port> -U <user> <db>，或改用已存在的隔离库。" >&2 ;;
    ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|NO_DSN)
      echo "  ${code}：PostgreSQL 未运行或地址/端口不对。本机 Docker：docker start postgres（映射端口通常 5433）。" >&2 ;;
    *) echo "  ${code}：${out#ERR }" >&2 ;;
  esac
  echo "  ForgePulse 只使用 PostgreSQL（docs/decisions/ADR-postgresql-only.md），不会退回 SQLite。" >&2
  return 1
}

tail_log() { # $1=file $2=lines
  [[ -f "$1" ]] && tail -n "${2:-20}" "$1" >&2 || true
}
