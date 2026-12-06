#!/usr/bin/env bash
# 构建前端静态产物并写入共享卷 forgepulse_dist
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
set -a; source "$ROOT/deploy/.env"; set +a
cd "$ROOT"
npm run build >/dev/null
# 卷：统一由 lib.sh 的 ensure_volume 创建（带 Compose 标签），不再手工创建无标签卷
source "$ROOT/deploy/scripts/lib.sh"
VOL="$(ensure_volume forgepulse_dist)"
[[ -n "$VOL" ]] || { echo "[build-web] 无法解析 forgepulse_dist 卷" >&2; exit 1; }
echo "[build-web] 目标卷：${VOL}（项目 $(compose_project)）"
docker run --rm -v "$VOL":/dest -v "$ROOT/dist":/src alpine:3.20 \
  sh -c 'rm -rf /dest/* && cp -a /src/. /dest/ && ls /dest | head -5'
echo "[build-web] 静态产物已写入卷 ${VOL}"
