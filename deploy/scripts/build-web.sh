#!/usr/bin/env bash
# 构建前端静态产物并写入共享卷 forgepulse_dist
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
npm run build >/dev/null
docker volume create "$(source "$ROOT/deploy/scripts/lib.sh" && echo "$(compose_project)_forgepulse_dist")" >/dev/null 2>&1 || true
# 精确卷定位（本项目 + compose 卷标签），不按名称后缀猜测
VOL="$(source "$ROOT/deploy/scripts/lib.sh" && volume_name forgepulse_dist)"
[[ -n "$VOL" ]] || { echo "[build-web] 未找到 forgepulse_dist 卷" >&2; exit 1; }
docker run --rm -v "$VOL":/dest -v "$ROOT/dist":/src alpine:3.20 \
  sh -c 'rm -rf /dest/* && cp -a /src/. /dest/ && ls /dest | head -5'
echo "[build-web] 静态产物已写入卷 $VOL"
