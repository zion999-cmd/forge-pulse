#!/usr/bin/env bash
# Forge Pulse · 宇翔设备采集 Dashboard 生产部署脚本
#
# 用法:
#   1) 在仓库根目录创建 .env.deploy（已加入 .gitignore），写入：
#        DEPLOY_HOST=root@<服务器地址>
#        SITE_URL=https://<域名>/
#        # SSHPASS=xxx          # 仅密码登录时需要，且本机需装 sshpass
#   2) ./scripts/deploy.sh
#
# 也可直接用环境变量覆盖：DEPLOY_HOST=root@1.2.3.4 ./scripts/deploy.sh
#
# 前置条件: node >= 20、npm、与服务器 SSH 可达；
#           服务器侧目录已按 docs/deployment.md 初始化（nginx 指向该目录的 dist）。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# 本地部署配置（不入库）
if [[ -f "$ROOT/.env.deploy" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT/.env.deploy"
  set +a
fi

: "${DEPLOY_HOST:?未设置 DEPLOY_HOST，请在 .env.deploy 或环境变量中指定，例如 root@1.2.3.4}"
REMOTE_DIR="${REMOTE_DIR:-/opt/oee}"
SITE_URL="${SITE_URL:-}"

# 有 SSHPASS 时走 sshpass，否则用默认 ssh（密钥认证）
if [[ -n "${SSHPASS:-}" ]]; then
  SSH=(sshpass -e ssh -o StrictHostKeyChecking=accept-new)
  SCP=(sshpass -e scp -o StrictHostKeyChecking=accept-new)
else
  SSH=(ssh)
  SCP=(scp)
fi

cd "$ROOT"

echo "==> [1/4] 生产构建 (npm run build)"
npm run build

echo "==> [2/4] 打包 dist"
TARBALL="$(mktemp -t forge-pulse-dist.XXXXXX).tgz"
trap 'rm -f "$TARBALL"' EXIT
tar -C dist -czf "$TARBALL" .

echo "==> [3/4] 上传并解压到 ${DEPLOY_HOST}:${REMOTE_DIR}/dist"
"${SCP[@]}" "$TARBALL" "${DEPLOY_HOST}:${REMOTE_DIR}/forge-pulse-dist.tgz"
"${SSH[@]}" "$DEPLOY_HOST" 'set -e
  DIR="'"$REMOTE_DIR"'"
  mkdir -p "$DIR/dist" "$DIR/backup"
  # 保留上一版本用于回滚
  if [ -d "$DIR/dist" ] && [ "$(ls -A "$DIR/dist" 2>/dev/null)" ]; then
    rm -rf "$DIR/backup/prev"
    cp -a "$DIR/dist" "$DIR/backup/prev"
  fi
  tar -xzf "$DIR/forge-pulse-dist.tgz" -C "$DIR/dist"
  rm -f "$DIR/forge-pulse-dist.tgz"
  echo "deployed files:"; ls "$DIR/dist"'

if [[ -z "$SITE_URL" ]]; then
  echo "==> [4/4] 未设置 SITE_URL，跳过健康检查"
  exit 0
fi

echo "==> [4/4] 健康检查 ${SITE_URL}"
CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$SITE_URL")"
if [[ "$CODE" != "200" ]]; then
  echo "ERROR: 站点返回 HTTP $CODE，请检查 nginx 与挂载目录" >&2
  exit 1
fi
echo "OK: ${SITE_URL} 返回 200，部署完成"
echo "回滚命令: ssh ${DEPLOY_HOST} 'rm -rf ${REMOTE_DIR}/dist && mv ${REMOTE_DIR}/backup/prev ${REMOTE_DIR}/dist'"
