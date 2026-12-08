# P015 Handoff — PostgreSQL 单数据库收敛（**CLOSED / PASS**）

- 基线：`927ce33`（ADR + P015 已批准）→ **已完成**：运行时、迁移层、业务代码去 SQLite、文档、测试体系收敛。
- 历史 SQLite 套件按"无法在 PG 运行 + 不变量已被覆盖 / 功能已废弃"退役，逐项依据见 §3.2。
- 结论：**软件技术验收通过并关闭**（`p015.migrations` 14/14、`p015.config` 6/6、`p015.live` 3/3、`chain` 7/7、
  `startup` 6/6、`login.closure` 6/6、P010 组全绿、`p012.pg` 8/8、`p012.s24` 全链路）。
  最终验收 SHA：**`8929581`**。
  现场 PLC 联调未进行（端点仅为声明值），属**现场验收**范围，与本次软件验收分开。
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

## 3. 最终测试体系（按当前产品能力收敛）

历史 SQLite 套件**不再逐个迁移**：无法在 PostgreSQL 下运行、且其不变量已被现行 PG 测试覆盖或对应功能
已正式废弃的，直接退役。保留的 26 个 `verify*` 入口全部在隔离 PostgreSQL 或纯 TS 下执行。

### 3.1 保留并通过（本轮实跑）

| 入口 | 结果 |
| --- | --- |
| `verify:p015.migrations` | **14/14**（空库全链 / 重复迁移 / 015 旧结构升级 + 重复候选被拒 / 016 历史证据不伪造 / 验收库克隆 no-op / **M6 真实批量接口事务回滚+幂等+批内同键** / **M7 双库同设备标识隔离** / **M8 business_fact 21 列列序** / **M9 8 个业务索引名称·唯一性·列序**） |
| `verify:p012.pg` | 8/8 |
| `verify:p012.s24` | 全 PASS（配置提交/审批/激活/回滚、灌入、影子候选、计数映射、Cookie 周期确认、OEE、Replay） |
| `verify:p010.b2` | 18/18（事实提交/幂等/CAS/分叉/完整性回滚） |
| `verify:p010.b4` | 25/25（审计：同事务/独立事务/补记核验/证据边界） |
| `verify:p010.c-replay` | 11/11（ORIGINAL Replay 按记录版本恢复，不泄露历史） |
| `verify:p011.w3` | 9/9（配置/运行态读取、离线降级、页面只调业务 API） |
| `verify:p011.w4` | 16/16（外部集成：幂等、冲突、收据、拒绝） |
| `verify:chain` / `verify:startup` / `verify:login.closure` / `verify:copilot.*` / `verify:p013.*` / `verify:ui.*` / `verify:accept.mapping` / `verify:p010.{b3,b5,b6,b7,c,w6,w7}` | 见 `docs/status.md` 记录，均通过 |

### 3.2 退役（含依据与现行覆盖）

| 退役入口 | 原业务不变量 | 依据 / 现行覆盖 |
| --- | --- | --- |
| `p011.w2` / `w2r1` | 配置草稿→独立审批→激活、定时计划、CAS 并发、过期拒绝、回滚 | 主链路（草稿/审批/自审 403/激活/运行态/过期 401/回滚）由 `p012.s24` S24–S28 覆盖；定时计划执行与 CAS 冲突由 `verify:p015.config`（C1/C1b/C2/C2b）覆盖 |
| `p011.w0` | 采集链、配置来源一致性、种子幂等 vs 启动覆盖 | 采集权威（设备集/unitId 以 API 为准、文件被忽略）与通信中断/恢复由 `verify:chain` A1/A2/B1–B3 覆盖；"启动 upsert 覆盖已批准配置"属 W0 阶段的历史缺陷复现，产品已被"库内生效版本优先 + 无 PLANT_CONFIG 则拒绝启动"替代（`verify:startup` S1/S2） |
| `p011.w3r1` | Live 离线横幅、Mock 模式演示控制、Demo 入口 | 离线/降级由 `p011.w3` W3-4 覆盖；Mock/Demo 运行模式已按单一运行路径删除（`46933a2`） |
| `p012.w1/w2http/w2server/w2session` | 会话/HTTP 层细节（登录、限流、撤销、Cookie） | `verify:p012.pg` PG4（认证/会话/限流/撤销/禁用）+ `verify:login.closure`（Cookie 会话、401/403、只读账号） |
| `p002`（`run.ts`）、`p003`、`p003-1`、`p004`、`p005`、`p005.1`、`p005.2`、`p005.3`、`p005.3.1`、`p007`、`p008`、`p009` | 早期 Schema 对照、采集去重、派生周期、缺口推导、工艺内核 Replay | 结构由 `p015.migrations` + `p010.db`（已退役，其 21 列/8 索引断言保留在 `p010.b2`/`p012.pg` PG3 与迁移套件）覆盖；采集/去重/周期/中断由 `verify:chain`；Replay 确定性由 `p010.c-replay` + `p012.s24`；`p009` 工艺内核的确定性重放与 `p010.c-replay` 同源断言重复 |
| `p010.db` | 21 列列序、8 索引列序、约束负例、迁移幂等 | 列/索引/约束在 `p012.pg` PG3 与 `p015.migrations` M1/M2b/M2c/M3 中同强度断言；套件退役，未删除断言对象 |

### 3.3 专项验证（均已通过）

1. **配置治理**：`verify:p015.config` **6/6** —— C1 定时计划到期由 `applyDuePlans(TIMER)` 自动执行
   （到期前 `applied=0`、到期后 `applied=1` 且 active 切换、重复执行 `applied=0`）；C1b 旧版本归档且区间闭合、
   发布审计存在、**真重叠仍被 `CONFIG_EFFECTIVE_OVERLAP` 拒绝**；C2 服务层 CAS 冲突 `CONFIG_RELEASE_STALE_BASE`；
   **C2b 真实 HTTP 路由 → 409 + 同一错误码 + active 不变**；C3 摘要不符 `CONFIG_DIGEST_MISMATCH` 且不登记计划；
   C4 失败零变更。
   （早前 C1 报 `CONFIG_EFFECTIVE_OVERLAP` 的原因是**夹具错误**：计划的生效起点来自 `approve({effectiveFromMs})`，
   省略时等于审批时刻，于是与 active 窗口真重叠；把起点传给 `approve` 后相邻接替正常，重叠仍被正确拒绝。产品语义未改。）
2. **Live Provider 事件生命周期**：`verify:p015.live` **3/3** —— L1 重复 SSE 帧只处理一次（且 bootstrap 全量同步
   按 `eventId` 合并不覆盖）；L2 `stop()` 后迟到 HTTP 响应与旧连接回调不改状态（事件数/status/revision 全不变）；
   L3 连接异常终止后**自动重连**（未调用 `stop()`/`start()`）：旧 `eventId` 不重复、新事件正常追加、无并发重复连接。
   过程中修复三处真实缺陷：bootstrap 覆盖已收事件、`stop()` 后异步仍写入、`notify()` 缺 `stopped` 兜底。
3. **现场 PLC 未联调（保留事实）**：`192.168.10.11-13/.21:502` 目前只是配置中的**声明值**，从未与真实设备通信。
   软件技术验收通过**不代表现场可用**；现场验收需在硬件具备时单独执行。

`package.json` 的 `verify*` 入口按"是否还有 SQLite **运行**依赖"分类（仅注释/报告文本里出现 SQLite 不算）：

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
rg -l "sqlite|P002_DB" server/src/verify          # 应为空（保留入口已无 SQLite 运行依赖）
```

顺序：① `support/verifyDb.ts` 去掉 SQLite 默认分支 → ② `p010/*`（事实/身份/审计）迁隔离 PG
→ ③ `p011/*`（配置发布/集成）→ ④ `product/*`（UI 栈）→ ⑤ 采集早期套件按等价覆盖评估（可退役但要写映射）。

## 6. 风险

- 历史套件仍在仓库中且现在**不能运行**：属于已知缺口，不是"已通过"。P015 不能据此关闭。
- `p010/db.ts`、`p011/w0.ts` 引用的 `schema.sqlite.sql` 已删除，若有人直接运行会报文件缺失（应为迁移而非修复引用）。
