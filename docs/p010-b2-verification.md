# P010 W5-B2 验证记录（BusinessFact Repository 与真实数据库修订链）

- 执行时间：2026-12-01T11:55:42.200Z
- 命令：`npm run verify:p010.b2`
- 结果：**13/13 通过，0 失败**
- 范围：`server/src/business/factRepository.ts`（提交/读取/修订链/幂等/CAS/分叉/完整性/事务边界）
- 数据库：PG `forgepulse_test`（隔离 schema `b2_iso_c3ffb3` / `b2_conc_c3ffb3`，结束销毁）+ 临时 SQLite；**未触碰生产库、未清空共享测试库**

## 入口护栏（沿用 B1-F02 契约）

```
① pgProbeDatabaseName()          只读 SELECT current_database()（不建表/不建 schema/不迁移）
② assertIsolatedTestDatabase()   严格 === 'forgepulse_test'，否则抛错（此前零写操作）
③ CREATE SCHEMA（隔离）/ openDatabase(migrate:false) / 显式 runMigrations
```

探测计数 1、建 schema 2、迁移 4（均在护栏之后）。

## 事务边界

| 项 | 结论 |
| --- | --- |
| Repository 是否内部 COMMIT | **否**：所有方法接受 `SqlDatabase`（可为事务执行器），由调用方 `withFactTransaction()` 控制提交/回滚（B2-9 注入失败证明事实与 supersession 同事务回滚） |
| 并发保护 | `PK(root_fact_id,revision)` / `UNIQUE(fact_id)` / `UNIQUE(idempotency_key)` / 可空 `UNIQUE(replaces_fact_id)`；读只用于精确错误码（B2-7/B2-8 双连接真实并发） |
| 历史不可变 | 仅 INSERT + 独立 `business_fact_supersession`（B2-4/B2-13） |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | B2-1 | 正常提交与读取：按 ID / 当前版本 / 完整历史 / 条件查询 | PASS | PG/SQLite 均可提交并按 ID/当前/历史/条件读取（历史 1 条，窗口外 0 条） |
| B | B2-2 | 同幂等键同内容重投：返回既有事实且不新增行 | PASS | 双方言：同键同内容 → idempotentReplay=true，行数不变，返回原事实 |
| B | B2-3 | 同幂等键异内容：FACT_IDEMPOTENCY_CONFLICT（不新增行、不覆盖） | PASS | 双方言：同键异内容 → FACT_IDEMPOTENCY_CONFLICT，行数不变 |
| C | B2-4 | v1→v2→v3 链：历史保留、supersession 独立、旧行内容不变 | PASS | 双方言：3 条 revision、v1 内容不变（10 件）、supersession 2 条且不改写历史行 |
| C | B2-5 | expectedRevision 错误 / revision 跳号 / 前驱不是链尾 → FACT_REVISION_CONFLICT | PASS | 双方言：expectedRevision 不符、跳号、陈旧前驱均被拒绝（REVISION_CONFLICT/FORK_REJECTED） |
| C | B2-6 | 跨 root 伪造前驱 FACT_PREVIOUS_NOT_FOUND / 不存在的链 | PASS | 双方言：不存在前驱 → FACT_PREVIOUS_NOT_FOUND；跨链前驱正确归链；非链尾前驱被拒 |
| D | B2-7 | 双连接真实并发 CAS：同链同 revision 只能成功一个 | PASS | 双连接并发：成功 1/2，失败方 FACT_FORK_REJECTED；链尾唯一 v2，supersession=1 |
| D | B2-8 | 同前驱并发分叉：只能成功一个（可空 UNIQUE 约束兜底） | PASS | 并发分叉：成功 1/2（FACT_FORK_REJECTED），前驱后继唯一 |
| E | B2-9 | 事务注入失败：事实与 supersession 均回滚（Repository 不内部 COMMIT） | PASS | 双方言：注入失败后事实+supersession 全部回滚，回滚后链仍可正常推进 |
| F | B2-10 | 非法 Envelope / 不可序列化 payload 被业务层拒绝（不经数据库） | PASS | 双方言：缺字段/非法 kind/BigInt/负产量/NaN/数组内 undefined 均被业务层拒绝（canonical 校验先于数据库），库内 0 行 |
| G | B2-11 | 历史摘要篡改：读回不静默返回可信事实（FACT_CONTENT_TAMPERED） | PASS | 双方言：篡改 payload 后 findByFactId/history/query 全部返回 FACT_CONTENT_TAMPERED 且不返回事实 |
| H | B2-12 | 同一领域行为在 PG/SQLite 一致（错误码序列与最终状态可比对） | PASS | 错误码序列一致（FACT_IDEMPOTENCY_CONFLICT,FACT_REVISION_CONFLICT）；历史 1,2；supersession 2,null；当前 h-2 |
| I | B2-13 | 事实行不可变：Repository 无 UPDATE/DELETE；修订不改写历史内容 | PASS | Repository 源码无改删语句；双方言追加 v2 后 v1 内容与摘要均不变 |
