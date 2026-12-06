#!/usr/bin/env bash
# 生成本地自签名证书（仅用于隔离环境验证；生产请替换为正式证书）
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)/nginx/certs"
mkdir -p "$DIR"
HOST="${1:-localhost}"
if [[ -f "$DIR/forgepulse.crt" && -f "$DIR/forgepulse.key" ]]; then
  echo "[certs] 已存在，跳过（删除 $DIR 可重新生成）"
  exit 0
fi
openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
  -keyout "$DIR/forgepulse.key" -out "$DIR/forgepulse.crt" \
  -subj "/CN=$HOST" -addext "subjectAltName=DNS:$HOST,DNS:localhost,IP:127.0.0.1" >/dev/null 2>&1
chmod 600 "$DIR/forgepulse.key"
echo "[certs] 已生成 $DIR/forgepulse.crt"
