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

## 3. 测试资产盘点（以当前文件与 `package.json` 为准）

`package.json` 中 `verify*` 入口共 **59** 个。按"是否还有 SQLite **运行**依赖"分类
（仅注释/报告文本里出现 SQLite 不算）：

### 3.1 PG 有效（可在隔离 PostgreSQL 下执行，本轮或前几轮实跑通过）

| 入口 | 结果 | 业务不变量 |
| --- | --- | --- |
| `verify:p015.migrations` | 10/10 | 空库全链 / 重复迁移幂等 / 015 旧结构升级（删 fact 唯一、留候选身份唯一、重复候选被拒）/ 016 历史证据不伪造 / 验收库克隆 no-op |
| `verify:p012.pg` | 8/8 | 迁移到 head、结构/索引/约束、认证/会话/限流/撤销、bootstrap 并发、事务回滚、PG 语义 |
| `verify:p012.s24` | 全 PASS | 配置提交→审批→生效→回滚、灌入、影子候选、计数映射、Cookie 周期确认、OEE、Replay |
| `verify:p010.b2` | 18/18 | 事实提交/幂等/CAS/分叉/完整性回滚 |
| `verify:p010.b3` | 29/29 | 身份/授权/职责分离/`test:*` 双闸门/身份防伪（临时非 `_test` 库做反例） |
| `verify:p010.b4` | 25/25 | 审计（成功同事务/失败独立事务/补记核验/证据信任边界） |
| `verify:p010.b5` | 18/18 | 业务视图窗口读取与完整性 |
| `verify:p010.b6` | 29/29 | 产量确认、claim、映射、旧 014→015 升级后多候选 |
| `verify:p010.b7` | PASS | HTTP 闭环 + 审计故障回滚 |
| `verify:p010.c` | 17/17 | OEE 评价 + Replay 引用校验 + HTTP 只接受策略引用 |
| `verify:p010.c-replay` | 11/11 | ORIGINAL Replay 按记录版本恢复、不泄露历史 |
| `verify:p010.w6` / `w7` | 12/12 / 15/15 | Capability Gateway 只读四项 + 权限/审计/写能力拒绝 |
| `verify:chain` | 7/7 | 采集权威（API 为准）、通信中断判定、事件/周期增长 |
| `verify:startup` | 6/6 | 三条启动路径 + 无 `DATABASE_URL` 拒绝启动 |
| `verify:login.closure` | 6/6 | 登录/会话恢复/只读账号 403 语义 |
| `verify:copilot.chain` / `ui` / `contract` | 29/29 · 6/6 · 3/3 | Copilot 计划校验/拒绝审计/Gateway 复授权/会话隔离 |
| `verify:p013.dock` / `deviceCard` | 15/15 · 5/5+6/6 | 全局面板、会话 epoch 隔离、设备状态单一来源 |
| `verify:ui.write` / `ui.login` / `accept.mapping` | 6/6 · 12/12 · 3/3 | 写流程、登录 UI、映射幂等 |
| `verify:p010{,.run}`、`p003{.1}`、`p005.2`、`p007`、`p008`、`product.{compare,p012}`、`p012.pgcompare`、`p013.*` | 无 SQLite 依赖 | 纯 TS 契约/负例或静态检查 |

### 3.2 需要迁移（有独立业务断言，PG 侧尚无等价证据）

| 入口 | 缺口 |
| --- | --- |
| `verify:p010.db` | 整篇为"PG↔SQLite 结构/列/索引/约束 parity"；须改写为单 schema 断言（`verify:p015.migrations` 只覆盖表存在与 claim 约束，**不覆盖 21 列列序、8 个索引列序**） |
| `verify:p011.w0` | 采集链路 + 配置装载覆盖风险（部分由 `verify:chain` 覆盖，但"种子幂等 vs 启动 upsert 覆盖"断言独立） |
| `verify:p011.w2` / `w2r1` | 配置提交/审批/计划发布/过期/并发（`p012.s24` 只覆盖主链路，缺定时与 CAS 反例） |
| `verify:p011.w3` | ✅ **已迁移 9/9**（隔离 PG schema；`INSERT OR IGNORE` → `ON CONFLICT DO NOTHING`） |
| `verify:p011.w3r1` | ✅ **等价退役**：用例断言的是"Live 离线横幅 / 显式 Mock 模式演示控制 / Demo 入口"，而 Mock 与 Demo 运行模式已按 P012「单一运行路径」删除（`46933a2`：生产构建恒为 live，`VITE_DATA_SOURCE=mock` 被忽略）。离线与降级断言由 `verify:p011.w3` W3-4（正式后端不可用 → 离线横幅、模式 live、快照 0 设备、无 Mock 填充）与 `verify:login.closure`（后端不可达提示）同强度覆盖；Mock 模式为**已删除功能**，不再作为当前产品测试负担。 |
| `verify:p011.w4` | ✅ **已迁移 16/16**（两个独立 PG schema；API 子进程走 `DATABASE_URL` + `search_path`） |
| `verify:p012.w1` / `w2http` / `w2server` / `w2session` | W2 会话/HTTP 层用例（`p012.pg` 覆盖仓储层，HTTP 级部分仅 `s24`/`login.closure`） |
| `verify:p003`（harness）、`p004`、`p005`、`p005.1`、`p005.3`、`p009` | 采集去重、派生周期、缺口、确定性 Replay 的历史套件；`verify:chain` 与 `p010.c-replay` 覆盖运行时链路与 Replay，但早期"同源输入确定性/缺口推导"断言需逐条核对后再决定迁移或退役 |
| `verify:product.{w2biz,w2login,w2nav,w2oee,w3,ui}` | 旧 UI 套件；`ui.write`/`ui.login`/`p013.dock`/`capture-ui-review` 已覆盖主要页面与写流程，需逐项对照后退役或迁移 |
| `verify:p002`（`run.ts`） | 旧报告生成器，依赖 SQLite 结构比对 |

## 3.3 已知判定原则（写在这里避免重复争论）

- 只有"业务不变量被 PG 测试**同强度**覆盖"才允许退役；名称相似不作为依据。
- 不新增兼容层：需要迁移的套件改夹具，不改业务断言。
- `forgepulse_test` 是**测试主体闸门**的判定条件（严格库名）；`_test` 后缀是**隔离库安全规则**
  （`verifyDb.assertTestDatabase`）。两者不可合并，否则会扩大 `test:*` 授权面。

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
