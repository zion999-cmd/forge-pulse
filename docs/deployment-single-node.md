# 单实例部署与运维手册（ForgePulse + PostgreSQL 16 + Nginx/HTTPS）

> 适用：办公室 Linux 服务器单机单实例。隔离环境实跑：**PASS 10 / FAIL 0 / NOT VERIFIED 2**（共 12 项，见 §7）。
> 密钥只存在 `deploy/.env`（已 gitignore），不进入仓库与日志。

## 1. 架构与目录

```
浏览器 ──HTTPS──▶ Nginx(443) ──┬─▶ /            前端静态（dist/，卷 forgepulse_dist）
                              └─▶ /api/*       ForgePulse API(8090，仅容器网络)
                                                        └──▶ PostgreSQL 16（仅容器网络，卷 forgepulse_pgdata）
```

| 路径 | 职责 |
| --- | --- |
| `deploy/docker-compose.yml` | 三服务编排（db / api / web） |
| `deploy/nginx/forgepulse.conf` | HTTPS、静态托管、`/api` 反代、安全响应头 |
| `deploy/nginx/certs/` | 本地自签证书（生产替换为正式证书） |
| `deploy/.env` | 密钥与端口（**不入库**） |
| `deploy/scripts/` | `up/down/health/backup/restore/version/gen-certs/build-web/seed-admin/verify-deploy` |
| 卷 `forgepulse_pgdata` | 数据库持久化（**事实/配置/身份/审计**） |
| 卷 `forgepulse_dist` | 前端静态产物（由 `build-web.sh` 通过 `ensure_volume` 创建，带 Compose 标签） |
| 卷 `forgepulse_artifacts` | API 运行产物（Collector 配置等） |
| `deploy/backups/` | 备份文件（**需纳入异地备份**） |

## 1.1 卷生命周期（单一来源）

- `docker-compose.yml` 以 `external: true` 引用 `forgepulse_dist`，因此该卷必须先存在；
- **唯一创建入口**是 `scripts/lib.sh: ensure_volume`（带 `com.docker.compose.project` 与
  `com.docker.compose.volume` 标签），`build-web.sh` 通过它创建并写入静态产物；
- 查询卷同样只按 **project + volume 标签**定位，绝不按名称后缀猜测，也不会误用其他项目的卷；
- 普通 `down.sh` 保留全部数据卷；只有显式 `docker compose down -v`（或删除卷）才会清空，
  **切勿在正式环境执行**。

```bash
cd deploy
cp .env.example .env          # 修改 POSTGRES_PASSWORD / INGEST_TOKEN / PUBLIC_ORIGIN
# COMPOSE_PROJECT_NAME 必须与团队约定一致（默认 forgepulse）：容器/网络/卷名都由它派生
./scripts/up.sh               # 生成证书 → 构建前端到卷 → 启动 → 等待健康
# 初始化平台账号（显式设备清单，不自动授予全厂）
# 容器名按本项目解析（不要用固定名字，同机可能有其他项目）
API_CID="$(source scripts/lib.sh && require_running api)"
docker exec -e SEED_ADMIN_SUBJECT=acct:admin \
  -e SEED_ADMIN_PASSWORD='<至少12位强口令>' \
  -e SEED_ADMIN_EQUIPMENT='press01,press02,press03,welder01' \
  "$API_CID" npx tsx deploy/scripts/seed-admin.ts
```

访问 `https://<服务器>:8443`（自签证书需在浏览器信任或使用正式证书）。API 仅容器网络可达，PostgreSQL 未映射宿主机端口。

## 3. 日常操作

| 操作 | 命令 |
| --- | --- |
| 启动/停止 | `./scripts/up.sh` / `./scripts/down.sh`（**保留数据卷**） |
| 健康检查 | `./scripts/health.sh`（HTTPS 200 才算健康） |
| 查看版本 | `./scripts/version.sh`（git SHA + 镜像状态） |
| API 日志 | `docker compose -f deploy/docker-compose.yml logs -f --tail 100 api`（密钥已脱敏） |
| 数据库连通 | `docker exec "$(source scripts/lib.sh && require_running db)" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c 'select 1'` |
| 只读健康检查 | `./scripts/health.sh`（**只读**，可用于日常巡检） |
| 破坏性部署验收 | `FORGEPULSE_DEPLOY_VERIFY_CONFIRM=isolated-test FORGEPULSE_DEPLOY_VERIFY_DISPOSABLE=1 node scripts/verify-deploy.mjs`（会撤销会话/写事实/停库/重启，**禁止**在日常/正式环境执行） |
| 安全防护负例 | `./scripts/verify-guards.sh`（隔离环境） |

## 4. 备份与恢复

```bash
./scripts/backup.sh                                   # → deploy/backups/forgepulse-<时间戳>.dump
./scripts/restore.sh deploy/backups/<file>.dump       # 恢复到独立库 forgepulse_restore_test
```
- 恢复脚本**拒绝**覆盖运行中的正式库（防误操作）；正式回滚需停机后按变更单执行。
- 备份内容含业务事实、配置版本、身份/凭据摘要、审计与评价（`pg_dump -Fc` 全库）。
- 失败处理：`backup.sh` 返回非零且不留半截文件；`restore.sh` 使用 `--exit-on-error`。
- 建议：每日备份 + 异地保存；升级前额外备份一次。

## 5. 升级与回滚

```bash
git fetch && git checkout <target-sha>
cd deploy && ./scripts/backup.sh && ./scripts/up.sh      # 重建镜像并滚动重启
./scripts/verify-deploy.mjs                              # 冒烟（需 VERIFY_PASSWORD 环境变量）
```
- 迁移在 API 启动时执行（幂等、前向）；**迁移失败即退出**，不会以半迁移状态服务。
- 回滚：`git checkout <previous-sha> && ./scripts/up.sh`；若涉及不可逆数据变更，用停机 + `restore.sh` 到临时库校验后再切库。

## 6. 故障排查顺序

1. `./scripts/health.sh` 是否 200 → 否则看 Nginx 502：`docker compose logs web`（多为 API 未就绪/DNS 缓存）。
2. `docker compose ps` 三容器是否 healthy；`api` 重启循环 → `logs api` 找 `拒绝启动`（缺 `PLANT_CONFIG`/`DATABASE_URL`、迁移失败）。
3. 数据库连接：上面 psql 探针；PG 未就绪时 `/health` 返回非 200，**不会**回退 SQLite。
4. 登录失败：确认 Cookie `Secure` + HTTPS、`FORGEPULSE_ALLOWED_ORIGINS` 与浏览器地址一致。
5. 权限问题：403 与会话无关（会话仍有效）；401 才需要重新登录。
6. 磁盘：`docker system df`、`deploy/backups` 体积。

## 7. 本次验证记录（**全新隔离环境首次部署后执行**）

> 该轮验证前已删除旧镜像与全部卷、重命名项目为 `forgepulse`，从零执行 `up.sh` → `seed-admin` → 验收，
> 期间**未**手工补标签或预建卷。


环境：macOS + Docker 20.10.6（compose v1）+ PostgreSQL **16.16**（容器）+ Node 22 + 本地自签 HTTPS（CN=localhost，仅隔离验证）。

命令：
```bash
cd deploy
./scripts/up.sh                                  # 生成证书 → 构建前端卷 → 启动 → 等健康
API_CID="$(source scripts/lib.sh && require_running api)"
docker exec -e SEED_ADMIN_SUBJECT=acct:admin -e SEED_ADMIN_PASSWORD='<强口令>' \
  -e SEED_ADMIN_EQUIPMENT='press01,press02,press03,welder01' \
  "$API_CID" npx tsx deploy/scripts/seed-admin.ts
./scripts/verify-guards.sh                       # 安全防护负例（6/6）
VERIFY_PASSWORD=... VERIFY_LOW_PASSWORD=... \
FORGEPULSE_DEPLOY_VERIFY_CONFIRM=isolated-test FORGEPULSE_DEPLOY_VERIFY_DISPOSABLE=1 \
node scripts/verify-deploy.mjs
```

| ID | 项目 | 结果 |
| --- | --- | --- |
| D1 | HTTPS 健康检查（Nginx→API） | **PASS** 200 |
| D2 | HTTPS 静态页面 | **PASS**（`index.html` 含 `#root`） |
| D3 | HTTPS 登录 + Cookie 属性 | **PASS**（`HttpOnly`/`Secure`/`SameSite=Strict`/`Path=/`；响应体无 token） |
| D4 | Cookie 会话读业务接口（真实 PG） | **PASS** 200 |
| D5 | 未授权设备 | **PASS** 403 且会话仍 200 |
| D6 | 撤销会话 | **PASS** 401 |
| D7 | 通过部署 API 写事实 → 落 PG | **PASS**（DB `DRAFT`/`acct:admin`） |
| D7b | OEE READY / ORIGINAL Replay（部署库） | **NOT VERIFIED**（部署库为新库，未重复编排；替代证据：`verify:p012.s24` 在真实 PG 覆盖） |
| D8 | 数据库停机 | **PASS** `/health` 非 200，无 SQLite 回退 |
| D9 | API 重启 | **PASS** 重启前后 fact 数不变 |
| D10 | 备份→独立库恢复（指纹级） | **PASS**（事实/配置/审计/身份/授权/会话/评价 指纹一致） |
| D10b | 恢复库 OEE 历史查询 / Replay 数据 | **NOT VERIFIED**（部署库无 OEE 行；替代证据同上） |

**统计：PASS 10 / FAIL 0 / NOT VERIFIED 2。**

安全防护负例（`verify-guards.sh`，6/6 PASS）：
G1 拒绝恢复到业务库、G2 拒绝任意库名、G3 缺隔离确认被拒、G4/G5 `verify-deploy` 缺授权/缺 disposable 声明被拒、
G6 同机存在**其他 Compose 项目同名 db 服务**时仍精确定位本项目容器。

其它核查：镜像内无 `.env`/`.env.pg`；API 日志无密钥明文；HTTP(8080) → HTTPS 301；
证书重复执行 `gen-certs.sh` 不会被覆盖（md5 稳定）；API 重启后数据不丢。

## 8. 已知边界（单实例）

- 登录限流为**进程内**滑动窗口（重启清零、多实例不共享）；扩容前需共享计数器（本任务不引入 Redis）。
- 进程内会话表在 PostgreSQL（`business_session`），重启不丢；限流计数不持久化。
- 生产必须 HTTPS：`NODE_ENV=production` 下 `Secure` 强制，显式关闭会**拒绝启动**。
- 配置审计查询 API 未实现（待业务权限决策）。
- 本任务不接入真实设备；Collector/Modbus/4G 保持既有架构。
