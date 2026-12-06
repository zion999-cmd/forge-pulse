#!/bin/sh
set -eu
# 生产必须使用 PostgreSQL：拒绝在缺少 DATABASE_URL 时启动（不允许静默回退 SQLite）
if [ -z "${P002_DB:-}" ] && [ -z "${DATABASE_URL:-}" ]; then
  echo "[forgepulse] 致命：未配置 DATABASE_URL / P002_DB，拒绝以 SQLite 启动生产实例" >&2
  exit 78
fi
# 迁移：由 API 启动路径执行（migrate:true），失败即退出
exec npx tsx server/src/api/index.ts
