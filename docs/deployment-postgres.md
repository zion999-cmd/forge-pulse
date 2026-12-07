# PostgreSQL 部署与运维（P005）

- 适用：ForgePulse 正式后端（事件持久化 / 派生计算 / 历史查询）
- 已验证版本：**PostgreSQL 16.16**（Docker，Alpine），驱动 `pg` 8.x
- 验收记录：[`docs/p005-verification.md`](p005-verification.md)（真实 PG 10/10）

---

## 1. 数据库选择

| 场景 | 配置 | 说明 |
| --- | --- | --- |
| 本地开发 / 前端演示 | 不配置（默认） | SQLite，文件 `.data/p002.sqlite`，零依赖 |
| 正式部署 / 验收 | `DATABASE_URL=postgres://…` | **必须显式配置**；连接失败直接抛错退出，**不会**静默回退 SQLite |
| 自动化验收 | `FORGEPULSE_PG_URL=postgres://…/forgepulse_test` | 会清空该库的 public schema 表（仅限测试库） |

> 生产环境禁止把测试库地址用于 `verify:p005`（它会 `TRUNCATE`）。

---

## 2. 初始化（本机 Docker 示例）

```yaml
# docker-compose.yml（用户既有实例，端口 5433）
services:
  postgres:
    image: postgres:16-alpine
    container_name: postgres
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: <admin-password>
      POSTGRES_DB: mydb            # 既有库，ForgePulse 不使用
      TZ: Asia/Shanghai
    ports: ["5433:5432"]
    volumes: ["postgres_data:/var/lib/postgresql/data"]
volumes:
  postgres_data:
```

创建 ForgePulse 专用角色与数据库（最小权限，不触碰既有 `mydb`）：

```bash
# 1) 角色（密码自定，写入本地 .env.pg / 部署环境变量，不入库）
docker exec -i postgres psql -U postgres -d mydb <<'SQL'
CREATE ROLE forgepulse LOGIN PASSWORD '<strong-password>';
SQL

# 2) 开发库与测试库
docker exec postgres psql -U postgres -d mydb -c "CREATE DATABASE forgepulse_dev  OWNER forgepulse;"
docker exec postgres psql -U postgres -d mydb -c "CREATE DATABASE forgepulse_test OWNER forgepulse;"
docker exec postgres psql -U postgres -d forgepulse_dev  -c "GRANT ALL ON SCHEMA public TO forgepulse;"
docker exec postgres psql -U postgres -d forgepulse_test -c "GRANT ALL ON SCHEMA public TO forgepulse;"
```

> 只创建 ForgePulse 自己的库；**不要**执行 `docker compose down -v`、删除 named volume 或改动 `mydb`。

---

## 3. 本地凭证文件（不入库）

创建仓库根目录 `.env.pg`（已在 `.gitignore`）：

```bash
FORGEPULSE_PG_URL=postgres://forgepulse:<password>@localhost:5433/forgepulse_test
FORGEPULSE_PG_DEV_URL=postgres://forgepulse:<password>@localhost:5433/forgepulse_dev
```

`verify:p005` 会按 `FORGEPULSE_PG_URL` → `.env.pg` 的顺序读取；都没有则直接失败（不退回 SQLite）。

---

## 4. 建表与迁移（版本化）

建表由 `runMigrations()` 完成（P005.1 R05），会维护 `schema_migrations` 账本：

- 全新库：登记 `001_baseline` 并建 35 张业务表；
- 既有库（早期 P002–P005 建的库）：检测到业务表但无账本 → 登记为基线（`baseline=true`），**不重建、不删数据**；
- 并发启动：PG 用 `pg_advisory_xact_lock` 串行化，SQLite 进程内串行 + `busy_timeout`。

```bash
DATABASE_URL=postgres://forgepulse:<pw>@localhost:5433/forgepulse_dev npm run server
```

> 迁移**不会**删除或重建业务事实表；升级前仍建议备份。

```bash
DATABASE_URL=postgres://forgepulse:<pw>@localhost:5433/forgepulse_dev npm run server
```

SQLite → PostgreSQL 的历史数据导入（保留 eventId / dedupeKey / 时间戳 / origin / ruleVersion）：

```bash
# 计划提供 npm run migrate:pg（P006 交付）；当前验收使用 verify:p005 的对照用例
# 说明：P005 验证的是"同源事件集在两侧派生结果一致"，正式导入工具在 P006 随数据迁移一并交付
```

> 已有 SQLite 数据不要删除；P005 不破坏本地 SQLite 文件。

---

## 4.1 正式启动必须提供配置（R06）

- PostgreSQL：**必须**设置 `PLANT_CONFIG`，否则拒绝启动（退出码 1），避免把 POC 演示设备写进生产库；
- 该库上不再支持演示数据模式（`FORGEPULSE_DEMO` 已移除）：必须提供已生效配置版本或显式 `PLANT_CONFIG`，否则拒绝启动；
- SQLite（本地开发）无需配置。

## 5. 启动服务

```bash
# 开发库
DATABASE_URL=postgres://forgepulse:<pw>@localhost:5433/forgepulse_dev \
INGEST_TOKEN=<token> PORT=8090 npm run server

# 生产库（示例）
DATABASE_URL=$FORGEPULSE_DATABASE_URL PLANT_CONFIG=server/config/plant.multi.json \
INGEST_TOKEN=$INGEST_TOKEN npm run server
```

启动自检：连接失败、版本不符、迁移失败都会**退出进程**并打印原因（不会带缺陷运行）。

---

## 6. 备份与恢复

```bash
# 备份（逻辑备份，含 ForgePulse 专用库）
docker exec postgres pg_dump -U forgepulse -Fc forgepulse_dev > forgepulse_dev_$(date +%F).dump

# 恢复（先确认目标库；不要覆盖 mydb）
docker exec -i postgres pg_restore -U forgepulse -d forgepulse_dev --clean --if-exists < forgepulse_dev_YYYY-MM-DD.dump
```

建议：
- 备份前停止采集端（或接受短暂事件积压，队列会重投）；
- 恢复后跑 `npm run verify:p005`（指向测试库）与 `GET /api/v1/health` 核对表行数；
- 事实表只增不改，恢复后派生结果可重算（`IngestionService.recompute`）。

---

## 7. 故障排查

| 现象 | 排查 |
| --- | --- |
| 启动即退出，`password authentication failed` | 检查 `DATABASE_URL` 密码；确认角色 `forgepulse` 存在且能登录 |
| `ECONNREFUSED 5433` | 容器未启动或端口映射变化：`docker ps` / `nc -z localhost 5433` |
| `too many clients already` | 调小 `/api/v1/stream` 订阅数或提高 `PostgresOptions.max`（默认 10） |
| 写入 503 `storage_unavailable` | 数据库不可用或事务失败；采集端会保留队列并重试（幂等） |
| 周期/阶段缺失 | 检查 `rule_definition` 是否存在对应版本（配置切换后旧版本也会写入，见 P6） |
| `verify:p005` 提示未配置 URL | 设置 `FORGEPULSE_PG_URL` 或创建 `.env.pg` |
| `verify:p005` 退出码 2 | URL 未指向 `forgepulse_test`（保护机制，见 R01） |
| PG 启动即退出并提示 PLANT_CONFIG | 正式运行需要正式配置（R06） |

---

## 8. 与 P004 Schema 的关系

- 目标 Schema 为 `server/db/schema.postgres.sql`（35 张表，含 P004 领域模型）；
- SQLite 与 PG 的**表/列一致性**由 `verify:p004` 的 S1 用例断言（35 表 / 306 列）；
- 兼容期 `signal_point` 保留旧通道列（`active_level`/`address` 等），业务写入已改走 `acquisition_channel`；
  退役计划见 `docs/handoffs/P005.md` §遗留项。
