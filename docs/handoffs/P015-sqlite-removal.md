# P015 Handoff — PostgreSQL 单数据库收敛（**未完成**，可恢复）

- 基线：`927ce33`（ADR + P015 已批准）→ 本轮：运行时、迁移层、文档已完成；**历史测试套件尚未完成迁移**。
- 权威决策：`docs/decisions/ADR-postgresql-only.md`

## 1. 用户启动问题（已修复并实测）

**根因**：项目根目录**没有** `.env.local`。`load_env()` 逻辑本身正确（`grep '^KEY=' | source`，
`set -a` 导出），但没有文件就没有 `DATABASE_URL`，于是 preflight 一律拒绝启动。
本机 PostgreSQL 16（容器 `postgres`，宿主端口 5433）里已有独立的 `forgepulse_dev`（66 张表、空数据），
因此不需要新建库，也**没有**触碰 `forgepulse_p012_chain_4`。

修复内容：
| 项 | 变更 |
| --- | --- |
| `.env.local`（gitignored） | 指向 `postgres://…@127.0.0.1:5433/forgepulse_dev` |
| `scripts/lib/db-probe.mjs` | 只读 5s 探针，输出 `OK <db> <user> <addr>:<port> <version>` / `ERR <sqlstate> <msg>`；取代此前因引号转义而**静默失败**的 `node -e` |
| `scripts/runtime-lib.sh` | `check_db()` 按 28P01 / 3D000 / ECONNREFUSED / NO_DSN 分类给出可执行诊断；`DATABASE_URL` 显式 `export`；探针失败不再被 `set -e` 吞掉 |
| `scripts/start.sh` | 探针失败 → **exit 4**，不再启动一个连不上库的 API |
| `deploy/scripts/seed-admin.ts` | `grantRole` 返回 `ok=false` 时**明确失败**（此前 `SEED_ROLES=admin` 会打印"已就绪 角色 admin"却零授权，登录后 `roles: []`） |

实测（用户原始命令）：`npm run start -- --with-sim` → exit 0；preflight
`forgepulse_dev postgres 172.18.0.2:5432 PostgreSQL 16.16`；api/ui/sim/collector 四个组件健康；
4 台设备 online；`signal_event 83 → 125`、`cycle_record 20 → 32`（20s）；collector `persisted/duplicate=4`；
`acct:admin` 登录 200 且返回 16 条授权（4 设备 × approver/confirmer/recorder/reader）。

诊断实测：错误口令 → `28P01` 提示；库不存在 → `3D000` + createdb 提示；端口关闭 → `ECONNREFUSED`；
无 `DATABASE_URL` → exit 3 + ADR 说明。

## 2. 迁移层（已完成，9/9 验证）

- `server/src/db/migrations/index.ts` 去方言：`schemaDdlFor()` 只读 `schema.postgres.sql`；
  `server/db/schema.sqlite.sql` **已删除**；删除 `sqlite_master` 探测、进程内 SQLite 串行队列、
  SQLite 表重建（015/016）、`PRAGMA table_info` 补列、`010` 的方言跳过。
- **015 的真问题**：旧实现按**约束名** `business_cycle_candidate_claim_fact` 删除；历史库若由旧 schema
  自动命名，约束会留下 → 多候选确认仍然写不进去。现改为读 `pg_constraint`，删除**所有**列集合恰为
  `(fact_id)` 的 UNIQUE 约束，再建 `idx_business_cycle_candidate_claim_fact`。
- 016 改为原地替换 CHECK（不重建表），历史行审批证据保持 `NULL`（不伪造批准）。
- 迁移全部在 `withMigrationLock`（会话级 advisory lock）内执行。

`npm run verify:p015.migrations` → **9/9 PASS**：M1 空库全链（19 版本、schema 表无缺失）、M2 重复迁移幂等、
M2b/M2c claim 约束与索引、M3 旧 014 结构（人为恢复 `UNIQUE(fact_id)`）升级后两候选共享同一 fact_id、
M3b 新库不被误判为基线、M4 016 历史行升级、M5 验收库克隆迁移 no-op 且业务指纹一致、C1 隔离库清理 + 源库指纹不变。

## 3. 测试覆盖：**未完成**（P015 剩余主体）

现状盘点（`rg -l "sqlite|P002_DB" server/src/verify` 共 37 个文件）。这些套件会在 `openDatabase()`
拒绝 SQLite 后**按设计失败**，本轮未逐个迁移：

| 套件 | SQLite 引用 | 处理建议 |
| --- | --- | --- |
| `support/verifyDb.ts` | 0 | ✅ **已改为 PostgreSQL-only**（显式配置、`_test` 断言、真实身份核对、清理失败显式报错、不读 `DATABASE_URL`） |
| `verify:p012.pg` | 0 | ✅ PG7 的"SQLite 对照"按 ADR 删除 → **8/8** |
| `p012/s24.ts` | 0 | ✅ 改为 PG 隔离 schema，S24–S28 全链路 PASS（配置草稿→审批→激活→回滚 / 灌入 / 影子候选 / 计数映射 / Cookie 周期确认 / OEE / Replay） |
| `p010/b2.ts`（事实账本） | 0 | ✅ 只保留 PG 变体 → **18/18**（提交/幂等/CAS/分叉/完整性/回滚） |
| `p010/c.ts`（OEE+Replay） | 0 | ✅ 只保留 PG 变体 → **17/17**（含 HTTP 只接受策略引用、审计只记权威输入） |
| `p003/harness`、`p004`、`p005`、`p005-1`、`p005-3`、`p009` | 1–11 | **待迁移**：采集/派生/Replay 早期套件，核心断言需在隔离 PG 重建 |
| `p010/b3` 身份/授权 | 0 | ✅ **29/29**（新增真实非测试 PG 库夹具：身份不可伪造、`test:*` 被拒、身份对象冻结） |
| `p010/b4` 审计 | 0 | ✅ **25/25** |
| `p010/b5` 业务视图 | 0 | ✅ **18/18** |
| `p010/b6` 产量确认 | 0 | ✅ **29/29**（含旧 014→015 升级后多候选确认） |
| `p010/b7` HTTP 闭环 | 0 | ✅ PASS |
| `p010/cReplay` | 0 | ✅ **11/11**（越权断言由 401 更正为 403：401 仅未认证/无效凭据） |
| `p010/w6`/`w7` Gateway | 0 | ✅ **12/12** / **15/15** |
| `p010/db.ts` | 6 | **待迁移**：整篇是"PG↔SQLite 结构/索引/列 parity"套件，需改写为单 schema 结构断言（不能只删分支） |
| 业务代码残留 | — | ✅ 已清：`business/identity.ts` 删掉 SQLite `PRAGMA` 分支与 `dialect:'sqlite'` 类型；`process/store.ts` 删无用 SQLite 发布锁；`api/server.ts` 删 `dialect:'sqlite'` 指标默认 |
| `p011/{w0,w2,w2r1,w3,w3r1,w4}` | 2–13 | 配置发布/集成；同样依赖双 schema 对照 |
| `product/{w2biz,w2login,w2nav,w2oee,w3,uiShots}` | 1–2 | **待迁移**：用本地 SQLite 栈起 API，需改为隔离 PG 栈 |
| `p012/{w1,w2http,w2server,w2session,pgCompare}` | 1–18 | **待迁移**：W2 会话/HTTP 与 PG 对照套件 |
| `run.ts`、`support/verifyDb.ts` | 4–6 | 公共入口：`verifyDb` 保留 PG 模式，SQLite 默认分支应删除 |

已有 PG 证据（累计实跑）：`verify:p015.migrations` 9/9、`verify:p012.pg` 8/8、
`verify:startup` 6/6、`verify:chain` 7/7、`verify:login.closure` 6/6、`verify:p013.dock` 15/15、
`verify:p013.deviceCard` 5/5；P010 组 b2 18/18、b3 29/29、b4 25/25、b5 18/18、b6 29/29、b7 PASS、
c 17/17、cReplay 11/11、w6 12/12、w7 15/15 —— 覆盖启动路径、采集链、Cookie/RBAC、事实/产量/审计/
OEE+Replay/Gateway、Copilot、OEE 面板只读调用。

**待迁移（17 个文件）**：`p010/db.ts`（结构 parity 套件，需改写）、`p011/{w0,w2,w2r1,w3,w3r1,w4}`、
`p012/{w1,w2http,w2server,w2session,pgCompare}`、`product/{w2biz,w2login,w2nav,w2oee,w3,uiShots}`、
`p003/harness`、`p004`、`p005`、`p005-1`、`p005-3`、`p009`、`verify:run`。

### 迁移层新增检查（10/10）

`verify:p015.migrations` 现有 10 项，其中本轮新增：
- **M3c**：升级后**重复 `(equipment_id, candidate_instance_id)` 必须被拒绝**，且候选身份唯一约束仍在。
  首次实现暴露了我自己的错误夹具（为了造旧结构把 identity 约束删了）——那不符合真实历史；
  已改为"保留 identity + 追加 `UNIQUE(fact_id)`"，现在迁移只删 fact_id 唯一、身份唯一保留，重复插入被库拒绝。
- 连接参数可配置：`FORGEPULSE_PG_CONTAINER` / `FORGEPULSE_PG_HOST` / `FORGEPULSE_PG_PORT` / `FORGEPULSE_PG_USER`（不再写死本机）。

## 4. 文档（本轮已改）

`README.md`、`docs/product/operations-manual.md`、`docs/deployment-postgres.md`、
`docs/deployment-single-node.md`：删除 SQLite 支持描述，补 `DATABASE_URL` 必填、探针诊断、开发库准备、
账号随库走；`.env.local.example` 增加 `DATABASE_URL` 占位示例（无真实凭据）。

## 5. 恢复执行建议

```bash
cat .env.local                     # 期望 DATABASE_URL=postgres://…/forgepulse_dev
npm run status                     # source 应显示 PostgreSQL …
npm run verify:p015.migrations     # 9/9
FORGEPULSE_VERIFY_PG=1 npm run verify:p012.pg   # 8/8
rg -l "sqlite|P002_DB" server/src/verify          # 剩余待迁移清单
```

顺序：① `support/verifyDb.ts` 去掉 SQLite 默认分支 → ② `p010/*`（事实/身份/审计）迁隔离 PG
→ ③ `p011/*`（配置发布/集成）→ ④ `product/*`（UI 栈）→ ⑤ 采集早期套件按等价覆盖评估（可退役但要写映射）。

## 6. 风险

- 历史套件仍在仓库中且现在**不能运行**：属于已知缺口，不是"已通过"。P015 不能据此关闭。
- `p010/db.ts`、`p011/w0.ts` 引用的 `schema.sqlite.sql` 已删除，若有人直接运行会报文件缺失（应为迁移而非修复引用）。
