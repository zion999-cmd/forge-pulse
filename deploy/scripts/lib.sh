#!/usr/bin/env bash
# 部署脚本公共函数：按 **Compose 项目 + 服务** 精确定位容器/卷，避免误操作同机其他项目
set -euo pipefail

deploy_dir() { cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd; }

# 当前 Compose 项目名：优先 COMPOSE_PROJECT_NAME，否则取 deploy 目录的 compose 项目名
compose_project() {
  # 项目名来源优先级：显式环境变量 → compose 配置 → 目录名
  # **禁止**从"任意 db 容器"反推项目名（同机可能存在其他项目的同名服务）
  if [[ -n "${COMPOSE_PROJECT_NAME:-}" ]]; then echo "$COMPOSE_PROJECT_NAME"; return; fi
  # 脚本可能未 source .env：从 deploy/.env 读取项目名（与 compose 使用的一致）
  if [[ -f "$(deploy_dir)/.env" ]]; then
    local fromfile
    fromfile="$(grep -E '^COMPOSE_PROJECT_NAME=' "$(deploy_dir)/.env" | tail -1 | cut -d= -f2- | tr -d '\r')"
    if [[ -n "$fromfile" ]]; then echo "$fromfile"; return; fi
  fi
  local name=""
  name="$( cd "$(deploy_dir)" && docker compose --env-file .env config --format json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).name||"")}catch{console.log("")}})' 2>/dev/null || true )"
  [[ -n "$name" ]] || name="$(basename "$(deploy_dir)")"
  echo "$name"
}

# 精确容器：project + service 双标签
service_cid() {
  local service="$1" project="${2:-$(compose_project)}"
  docker ps -a \
    --filter "label=com.docker.compose.project=${project}" \
    --filter "label=com.docker.compose.service=${service}" \
    -q | head -1
}

# 精确卷：project + compose 卷标签
volume_name() {
  local logical="$1" project="${2:-$(compose_project)}"
  docker volume ls -q \
    --filter "label=com.docker.compose.project=${project}" \
    --filter "label=com.docker.compose.volume=${logical}" | head -1
}

# 卷生命周期唯一入口：**带 Compose 标签**创建/返回本项目卷（与 compose 的 external 声明一致）
ensure_volume() {
  local logical="$1" project="${2:-$(compose_project)}"
  local existing
  existing="$(volume_name "$logical" "$project")"
  if [[ -n "$existing" ]]; then echo "$existing"; return; fi
  local name="${project}_${logical}"
  docker volume create \
    --label "com.docker.compose.project=${project}" \
    --label "com.docker.compose.volume=${logical}" \
    "$name" >/dev/null
  echo "$name"
}

require_running() {
  local service="$1" cid
  cid="$(service_cid "$service")"
  [[ -n "$cid" ]] || { echo "[guard] 未找到本项目($(compose_project))的服务 ${service} 容器" >&2; exit 4; }
  [[ "$(docker inspect -f '{{.State.Running}}' "$cid")" == "true" ]] || { echo "[guard] 服务 ${service} 未运行" >&2; exit 4; }
  echo "$cid"
}
