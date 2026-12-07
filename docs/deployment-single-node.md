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

## 2.9 本地启动/停止脚本（非容器，单机开发与现场试运行）

容器化正式部署用 `deploy/scripts/up.sh` / `down.sh`（见下文 §3）。若只需在本机直接跑
API + Web（如现场调试、无 Docker 环境），使用仓库根目录的三个脚本：

| 脚本 | 作用 |
| --- | --- |
| `./scripts/start.sh` | 启动 API（`tsx server/src/api/index.ts`）+ UI（`vite preview`，默认服务已构建的 `dist/`） |
| `./scripts/stop.sh` | 停止（先 SIGTERM，超时 SIGKILL），不删除任何数据 |
| `./scripts/status.sh` | 显示进程 PID、端口、健康检查、数据库目标（只显示库名）、日志位置 |
| `./scripts/ps.sh` | 盘点本项目所有相关进程与监听端口（含 verify/collector），用于确认端口占用 |

常用写法：

```bash
./scripts/start.sh                # API + UI（UI 无 dist 时自动构建）
./scripts/start.sh --build        # 强制重新构建前端（注入当前 API 地址）
./scripts/start.sh --dev          # UI 用 Vite 开发服务器（热更新）
./scripts/start.sh api            # 只启动 API
./scripts/start.sh api --force    # 已在运行则先停止再启动
./scripts/start.sh --takeover     # 端口被本项目旧进程（vite / API 入口）占用时接管它
./scripts/status.sh               # 查看状态（0=健康，1=有未运行/不健康组件）
./scripts/stop.sh                 # 全部停止
./scripts/stop.sh api             # 只停 API
```

配置（环境变量或 `./.env.local`；可从 `.env.local.example` 复制，该文件已 gitignore）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `FP_API_HOST` / `FP_API_PORT` | `127.0.0.1` / `8104` | API 监听 |
| `FP_UI_HOST` / `FP_UI_PORT` | `127.0.0.1` / `5279` | Web 监听 |
| `FP_UI_MODE` | `preview` | `preview`（构建产物）或 `dev` |
| `FP_READY_TIMEOUT_MS` | `60000` | 就绪等待上限（轮询健康检查，**不是**固定 sleep） |
| `FP_STOP_TIMEOUT_MS` | `20000` | 优雅停止等待上限，超时后 SIGKILL |
| `FP_PLANT_CONFIG` | `server/config/plant.poc.json` | 运行配置包 |
| `FP_INGEST_TOKEN` | `local-dev-token` | **仅本地**；正式环境用 `deploy/.env` 的随机令牌 |
| `FP_COOKIE_AUTH` / `FP_COOKIE_SECURE` | `1` / `0` | 本机 http 用 0；生产必须 1（HTTPS） |
| `DATABASE_URL` | 未设置→SQLite | 设置则连 PostgreSQL，并在启动前做一次 5s 超时连接自检 |
| `P002_DB` | `.data/p002.sqlite` | 未设置 `DATABASE_URL` 时的 SQLite 文件 |

运行期文件（均 gitignore）：`.run/api.pid`、`.run/ui.pid`、`.run/*.meta`、`.run/logs/{api,ui,ui-build}.log`。

安全语义（脚本实测行为）：

1. **不误杀**：只读自己的 PID 文件，并用「PID 存在 + 命令行特征 + 进程启动时间一致」三重校验；
   PID 被复用或记录过期时判定为"未运行"并清理状态文件，不会杀别的进程（实测：伪造 PID 指向无关进程 → 该进程存活）。
2. **端口占用保护**：目标端口被非本脚本进程占用时直接拒绝启动（退出码 4），不会抢占。
3. **就绪判定**：轮询 `/api/v1/health` 与 UI 根路径，超时打印日志尾部并回滚已启动的部分。
4. **幂等**：重复 `start.sh` 只报告"已在运行"；`--force` 才重启。
5. **停止**：SIGTERM → 等待 `FP_STOP_TIMEOUT_MS` → SIGKILL，并复查端口是否真正释放；数据卷/数据库不受影响。
6. **端口被占用时给出占用者**：打印 `pid / 工作目录 / 命令行`，并提示三种处理方式（停掉它、换端口、`--takeover`）。
   `--takeover` **只**接管命令行匹配 `vite` 或 `server/src/api/index.ts` 的进程（即本项目旧实例），其它占用者一律拒绝。
7. **数据源可见性**：`start.sh` 启动时打印数据源类型与目标（仅库名，不含凭据）；未设置 `DATABASE_URL` 时明确输出
   `SQLite 本地开发数据源 → <文件>（非 PostgreSQL 正式验收库）` 并给出 ⚠ 提示；`status.sh` 以**运行中 API 的记录**为准
   （启动时的 `DATABASE_URL` 可能已不在当前 shell 环境），避免把本地 SQLite 误当成正式库。设置 `DATABASE_URL` 时启动前会做
   一次 5 秒超时的连接自检，连不上直接失败。
8. **配置来源（无演示分支）**：正式库启动只接受 ①库内生效配置版本 ②显式 `PLANT_CONFIG`；
   两者都没有时**拒绝启动且不写入任何预设设备**（PG）。SQLite 本地开发库才允许内置起始配置，运行来源记为
   `BUILTIN`/`UNSIGNED`。`FORGEPULSE_DEMO=1` 已移除，不再开启任何演示运行模式。
9. **运行时 API 地址注入**：`start.sh` 每次启动会 ①写 `dist/fp-runtime.json`；②在 `dist/index.html` 内联
   `window.__FP_API_BASE__`（同步生效，优先级高于构建期 `VITE_API_BASE`）；③给 `assets/*` 加 `?v=<启动时间戳>`
   版本参数。实测：即使 `dist` 是被 `:8190` 构建的旧包，页面请求仍落到实际启动的 `:8104`。
   **注意**：已打开页面不会自动重载，改端口/重建后需强制刷新一次（脚本启动末尾会提示）。
   原始设计（等价能力）：`dist/fp-runtime.json`：`start.sh` 每次启动 UI 前写入
   `{"apiBase":"http://<api-host>:<port>"}`，页面在挂载前读取它并覆盖构建期常量。因此即使 `dist` 是旧构建
   （例如曾被另一个端口构建过）或临时改了 `FP_API_PORT`，UI 也始终请求**实际启动的 API**；读取不到时回退到
   构建期 `VITE_API_BASE`。
10. **环回别名同站**：页面用 `localhost:5279` 而 API 用 `127.0.0.1:8104` 时两者是跨站点，`SameSite=Strict`
   会话 Cookie 不会被浏览器保存/回传（表现为"登录 200 但仍在登录页"）。前端会把 API 的环回 Host 对齐成页面
   Host，服务端白名单默认同时放行 `127.0.0.1` 与 `localhost`（仍为显式白名单，不是通配）。Cookie 的
   `Secure/HttpOnly/SameSite` 与 CSRF 校验均未放宽。
11. **构建产物与 API 地址一致性**：`preview` 服务的是构建产物，API 地址在构建期写死。`start.sh` 会把
   `VITE_API_BASE` 记进 `dist/.fp-api-base`；下次启动若发现与当前 `FP_API_BASE` 不一致（或记录缺失），
   自动重建前端；并且**以产物实际内容为准**再校验一次（防止记录文件与产物不一致，例如另跑过一次不带
   `VITE_API_BASE` 的 `npm run build`）。**这是真实踩坑**：旧的 `dist/` 里 baked 的是 `127.0.0.1:8090`，而 API 跑在 8104，
   页面会报"无法连接正式后端"。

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
