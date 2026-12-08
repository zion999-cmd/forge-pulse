# P010 W5-B2 验证记录（BusinessFact Repository 与真实数据库修订链）

- 执行时间：2026-12-08T07:22:37.135Z
- 命令：`npm run verify:p010.b2`
- 结果：**18/18 通过，0 失败**
- 范围：`server/src/business/factRepository.ts`（提交/读取/修订链/幂等/CAS/分叉/完整性/事务边界）
- 数据库：PG `forgepulse_test`（隔离 schema `b2_iso_87dc61` / `b2_conc_87dc61`，结束销毁）+ 临时 SQLite；**未触碰生产库、未清空共享测试库**

## 入口护栏（沿用 B1-F02 契约）

```
① pgProbeDatabaseName()          只读 SELECT current_database()（不建表/不建 schema/不迁移）
② assertIsolatedTestDatabase()   严格 === 'forgepulse_test'，否则抛错（此前零写操作）
③ CREATE SCHEMA（隔离）/ openDatabase(migrate:false) / 显式 runMigrations
```

探测计数 1、建 schema 2、迁移 3（均在护栏之后）。

## 复审整改（F01–F03）

| 项 | 整改 |
| --- | --- |
| **F01 当前版本下推查询** | `query()` 的 `currentOnly` 用 `NOT EXISTS (SELECT 1 FROM business_fact_supersession s WHERE s.fact_id = f.fact_id)` **下推到 SQL**，`LIMIT` 作用于最终结果集；`history()` 与 `query()` 的 supersession 查询均**带范围谓词**（链内 / 本次返回的 factId 集合），不再全表扫描。B2-14 用 211 个 revision 证明 current-only 仍命中唯一 v211 |
| **F02 修订链身份** | 修订时必须与前驱同 `equipmentId` 且同 `kind`，否则 `FACT_CHAIN_IDENTITY_MISMATCH`（`path=equipmentId`/`kind`），**不产生新 revision 或 supersession**；他设备的**独立新事实**（`revision=1`）仍可提交。B2-6 已由"跨设备正例"改为拒绝反例 |
| **F03 事务原子性** | 写入仅接受 `withFactTransaction()` 创建的**受控句柄**（模块私有 brand + 结算状态）：类型层禁止直接传 `SqlDatabase`，运行层直接抛 `FACT_WRITE_REQUIRES_TRANSACTION`；B4 审计可与事实/supersession 同事务加入。B2-15 验证非受控与已结算句柄被拒；B2-16 用执行器包装在**事实已插入后**令 supersession 写入失败 → 异常上抛、两表全回滚、原链仍可继续修订（不吞异常、不返回 ok=false） |

## 复审整改（F04）

| 项 | 问题 | 修正 |
| --- | --- | --- |
| **F04 写后校验失败导致半提交** | `submit()` 在 `business_fact`/`business_fact_supersession` 已插入后，若写后回读缺失、Envelope 校验失败或 `contentDigest` 不一致，会走 `return { ok: false }` 正常结束 → `withFactTransaction()` 正常 **COMMIT**，形成"事实已落库但调用方被告知失败"的半提交 | 划清边界：**写入前**（`inserted === false` 及之前）的业务拒绝仍返回 `ok:false`（未产生任何写入）；**写入后**一律 `throw new FactIntegrityError(...)`（`code=FACT_WRITE_INTEGRITY_FAILED`，携带 `FACT_CONTENT_TAMPERED` 明细），由 `withFactTransaction()` 整体回滚。异常**不吞、不改写** |

| 组 | 编号 | 内容 | 结果 |
| --- | --- | --- | --- |
| L | **B2-17** | **F04** 受控注入：INSERT 全部成功、写后对该新事实的回读内容被替换为不一致值 → 抛 `FactIntegrityError(FACT_WRITE_INTEGRITY_FAILED)`，事实与 supersession 全回滚，链仍 1 条且可继续修订（PG/SQLite 各一遍） | PASS |
| L | **B2-18** | **F04** 静态边界：写入发生后的代码段不得出现 `return ok:false`，且必须有 `throw new FactIntegrityError`；写入前拒绝仍返回业务错误 | PASS |

## 事务边界

| 项 | 结论 |
| --- | --- |
| Repository 是否内部 COMMIT | **否**：所有方法接受 `SqlDatabase`（可为事务执行器），由调用方 `withFactTransaction()` 控制提交/回滚（B2-9 注入失败证明事实与 supersession 同事务回滚） |
| 并发保护 | `PK(root_fact_id,revision)` / `UNIQUE(fact_id)` / `UNIQUE(idempotency_key)` / 可空 `UNIQUE(replaces_fact_id)`；读只用于精确错误码（B2-7/B2-8 双连接真实并发） |
| 历史不可变 | 仅 INSERT + 独立 `business_fact_supersession`（B2-4/B2-13） |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | B2-1 | 正常提交与读取：按 ID / 当前版本 / 完整历史 / 条件查询 | PASS | PG/SQLite 均可提交并按 ID/当前/历史/条件读取（历史 1 条，窗口外 0 条） |
| B | B2-2 | 同幂等键同内容重投：返回既有事实且不新增行 | PASS | PostgreSQL：同键同内容 → idempotentReplay=true，行数不变，返回原事实 |
| B | B2-3 | 同幂等键异内容：FACT_IDEMPOTENCY_CONFLICT（不新增行、不覆盖） | PASS | PostgreSQL：同键异内容 → FACT_IDEMPOTENCY_CONFLICT，行数不变 |
| C | B2-4 | v1→v2→v3 链：历史保留、supersession 独立、旧行内容不变 | PASS | PostgreSQL：3 条 revision、v1 内容不变（10 件）、supersession 2 条且不改写历史行 |
| C | B2-5 | expectedRevision 错误 / revision 跳号 / 前驱不是链尾 → FACT_REVISION_CONFLICT | PASS | PostgreSQL：expectedRevision 不符、跳号、陈旧前驱均被拒绝（REVISION_CONFLICT/FORK_REJECTED） |
| C | B2-6 | F02 链身份：不存在前驱拒绝；借 replacesFactId 占有他设备/异类型链被拒绝 | PASS | PostgreSQL：不存在前驱 → PREVIOUS_NOT_FOUND；跨设备/跨类型 → CHAIN_IDENTITY_MISMATCH 且零新行；他设备独立新事实与同链修订仍可用 |
| D | B2-7 | 双连接真实并发 CAS：同链同 revision 只能成功一个 | PASS | 双连接并发：成功 1/2，失败方 FACT_FORK_REJECTED；链尾唯一 v2，supersession=1 |
| D | B2-8 | 同前驱并发分叉：只能成功一个（可空 UNIQUE 约束兜底） | PASS | 并发分叉：成功 1/2（FACT_FORK_REJECTED），前驱后继唯一 |
| E | B2-9 | 事务注入失败：事实与 supersession 均回滚（Repository 不内部 COMMIT） | PASS | PostgreSQL：注入失败后事实+supersession 全部回滚，回滚后链仍可正常推进 |
| F | B2-10 | 非法 Envelope / 不可序列化 payload 被业务层拒绝（不经数据库） | PASS | PostgreSQL：缺字段/非法 kind/BigInt/负产量/NaN/数组内 undefined 均被业务层拒绝（canonical 校验先于数据库），库内 0 行 |
| G | B2-11 | 历史摘要篡改：读回不静默返回可信事实（FACT_CONTENT_TAMPERED） | PASS | PostgreSQL：篡改 payload 后 findByFactId/history/query 全部返回 FACT_CONTENT_TAMPERED 且不返回事实 |
| H | B2-12 | 同一领域行为在 PG/SQLite 一致（错误码序列与最终状态可比对） | PASS | 错误码序列一致（FACT_IDEMPOTENCY_CONFLICT,FACT_REVISION_CONFLICT）；历史 1,2；supersession 2,null；当前 h-2 |
| I | B2-13 | 事实行不可变：Repository 无 UPDATE/DELETE；修订不改写历史内容 | PASS | Repository 源码无改删语句；PostgreSQL追加 v2 后 v1 内容与摘要均不变 |
| J | B2-14 | F01 超过 LIMIT 的历史版本不得挤掉当前有效事实（currentOnly 下推 SQL） | PASS | PostgreSQL：211 个 revision 下 current-only 查询仍命中唯一 v211（limit 200/1 均如此）；历史可取回 211 条；supersession 查询均带范围谓词 |
| K | B2-15 | F03 非受控写入入口被拒绝（不能绕过 withFactTransaction） | PASS | PostgreSQL：直接传 SqlDatabase → 抛 FACT_WRITE_REQUIRES_TRANSACTION 且零写入；结算后句柄不可复用 |
| K | B2-16 | F03 事实写入成功后 supersession 写入失败 → 事实与 supersession 全回滚、原链可继续修订 | PASS | PostgreSQL：事实已插但 supersession 失败 → 异常上抛、事实+supersession 全回滚、链完好且可继续修订 |
| L | B2-17 | F04 写后回读内容不一致 → 抛 FACT_WRITE_INTEGRITY_FAILED、事实与 supersession 全回滚 | PASS | PostgreSQL：写后回读不一致 → FactIntegrityError(FACT_WRITE_INTEGRITY_FAILED)，事实+supersession 全回滚，链可继续修订 |
| L | B2-18 | F04 静态边界：submit() 写入发生后的路径不得 return ok:false | PASS | submit() 写入后 0 处 return ok:false（完整性故障一律抛 FactIntegrityError）；写入前拒绝仍返回业务错误 |
