# 部署说明

前端为纯静态产物（`vite build` → `dist/`），可在任意静态服务器 / nginx 上托管。

## 1. 构建

```bash
npm ci
npm run build          # 产物在 dist/
npm run preview        # 本地预览 dist（http://localhost:4173）
```

产物为 `index.html` + `assets/*`，无需 Node 运行时。

## 2. 服务器目录约定

`scripts/deploy.sh` 默认使用以下目录，可通过 `REMOTE_DIR` 覆盖：

```
/opt/forge-pulse/
  dist/          # 当前版本（nginx root 指向此处）
  backup/prev/   # 上一版本，用于回滚
```

首次初始化：

```bash
ssh root@<server>
mkdir -p /opt/forge-pulse/dist /opt/forge-pulse/backup
```

## 3. nginx 配置

```nginx
server {
    listen 80;
    server_name example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name example.com;

    ssl_certificate     /etc/letsencrypt/live/example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/example.com/privkey.pem;

    root /opt/forge-pulse/dist;
    index index.html;

    # 应用使用 HashRouter，静态托管无需额外 rewrite；如需切换 BrowserRouter 请启用下行
    # try_files $uri $uri/ /index.html;

    location /assets/ {
        expires 30d;
        add_header Cache-Control "public, immutable";
    }

    location = /index.html {
        add_header Cache-Control "no-cache";
    }
}
```

> 当前使用 `HashRouter`（`src/main.tsx`），直接托管静态文件即可，刷新任意路由不会 404。

## 4. 部署

```bash
cat > .env.deploy <<'EOF'
DEPLOY_HOST=root@<server>
REMOTE_DIR=/opt/oee
SITE_URL=https://devapi.dpdns.org/
# SSHPASS=xxx        # 服务器仅支持密码登录且本机已装 sshpass 时使用
EOF

./scripts/deploy.sh
```

当前生产环境：`https://devapi.dpdns.org/`。

脚本流程：构建 → 打包 `dist` → 上传解压（自动备份上一版本）→ 健康检查（`SITE_URL` 为空则跳过）。

回滚：

```bash
ssh root@<server> 'rm -rf /opt/forge-pulse/dist && mv /opt/forge-pulse/backup/prev /opt/forge-pulse/dist'
```

> `.env.deploy` 已加入 `.gitignore`，服务器地址与密码不会进入仓库。

## 5. 部署前检查清单

- [ ] `npm run lint` 无告警
- [ ] `npm run build` 通过
- [ ] `npm run smoke:prod` 通过（五页面 + 控制台零错误）
- [ ] 部署后打开首页，确认顶部显示「演示模式 · Mock 数据」
- [ ] 设置 `VITE_DATA_SOURCE=live` 前，确认采集服务已上线；未接入时工厂会回退 Mock 并在控制台告警

## 6. 数据源配置

构建期变量（`vite` 前缀），写入 `.env` / `.env.local`：

```bash
VITE_DATA_SOURCE=mock      # mock | live
# VITE_API_BASE=http://10.0.0.10:8080
# VITE_WS_URL=ws://10.0.0.10:8080/ws/signals
```

参见 [`modbus-integration.md`](modbus-integration.md) 与仓库根目录 `.env.example`。
