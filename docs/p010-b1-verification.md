# P010 W5-B1 验证记录（数据库迁移与结构验证）

- 执行时间：2026-12-01T10:43:21.732Z
- 命令：`npm run verify:p010.db`
- 结果：**20/20 通过，0 失败**
- 范围：迁移 `012_business_fact_ledger` / `013_business_identity_and_metric_evaluation` 的结构与约束
  （PG `forgepulse_test` + SQLite 临时库）；**不含 B2–B7 业务服务**
- 数据库：PG `forgepulse_test`（隔离测试库）+ 临时 SQLite；**未触碰生产库**

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | B1-1 | 迁移 012/013 已应用，9 张 P010 表齐备（PG + SQLite） | PASS | PG 版本 12 个；P010 表 9 张双方言齐备 |
| A | B1-2 | business_fact 列集合/类型族与冻结设计一致，PG 与 SQLite 语义一致 | PASS | 21 列逐列同序同名；时间 BIGINT/INTEGER、payload JSONB/TEXT 差异已登记 |
| A | B1-3 | 唯一/普通索引齐备，且唯一性标志正确 | PASS | 9 个索引在双方言上名称/唯一性/列序均一致 |
| A | B1-4 | 9 张表全列双方言一致（含 JSON/REAL 语义族） | PASS | 9 张表列名/列序/类型族一致（JSON↔TEXT 已登记） |
| A | B1-5 | config_audit 前向补列 scope_equipment_id（既有库 + 新库） | PASS | 双方言 config_audit 同时具备既有 10 列 + scope_equipment_id |
| A | B1-6 | D-09/D-11 与 F02/F03 的列落库到位 | PASS | identity_digest / fact_set_digest / replay_input_json+digest / replayability / basis_mode / roles 齐备 |
| B | B1-7 | 主键 = expectedRevision CAS：同链同 revision 第二条被拒绝 | PASS | 双方言 PK(root_fact_id,revision) 拒绝并发二次写入（后续映射 FACT_REVISION_CONFLICT） |
| B | B1-8 | 唯一键：fact_id 重複 / idempotency_key 重複均被拒绝 | PASS | fact_id 与 idempotency_key 唯一键在双方言生效（映射 FACT_IDEMPOTENCY_CONFLICT / 身份冲突） |
| B | B1-9 | 可空唯一阻止分叉：两值 v2 各取代同一 v1，第二条被拒绝；多 NULL 可共存 | PASS | 分叉被可空唯一索引拒绝（FACT_FORK_REJECTED）；多 NULL 链根合法 |
| B | B1-10 | CHECK：修订/取代/区间一致性负例 | PASS | 5 类修订/取代/区间非法写入在双方言被 CHECK 拒绝 |
| B | B1-11 | CHECK：CONFIRMED 必须带确认人与时间；status/kind/source 枚举受限 | PASS | 5 类确认/枚举负例被拒；DRAFT 合法 |
| B | B1-12 | 策略表：APPROVED 必须带批准人与时间；DRAFT 允许；同 policy@version 主键唯一 | PASS | 双方言 APPROVED 完整性/主键唯一/枚举均生效，DRAFT 允许 |
| B | B1-13 | 评价表：readiness/replayability/basis_mode 枚举 + identity 唯一（D-09/F03） | PASS | 5 类枚举/区间负例被拒；同 identity 幂等拒绝、新 identity（新 revision）允许 |
| B | B1-14 | 凭据与角色：token_bits>=128、角色/scope 枚举、外键引用主体 | PASS | token_bits/角色/scope 枚举与外键在双方言生效 |
| B | B1-15 | JSON 类型行为差异已登记：PG 强制合法 JSON，SQLite 不强制 | PASS | PG JSONB 拒绝非法 JSON 且往返一致；SQLite TEXT 原样存取 → W5-B 必须在应用层校验 JSON |
| C | B1-16 | 重复迁移幂等：第二次 migrate 无新版本、无结构变化 | PASS | PG/SQLite 重复迁移 applied=0，版本数稳定 12 |
| C | B1-17 | PG 双连接并发迁移：advisory lock 串行化，无重复/无死锁 | PASS | 两连接并发：共应用 12 个版本，最终 12 个版本且无重复（锁串行化） |
| C | B1-18 | 部分失败整事务回滚：失败迁移的 DDL 不落库、版本不推进、既有对象完好 | PASS | DDL 与数据整体回滚、schema_migrations 未推进、既有 P010 表完好 |
| C | B1-19 | 既有 P009/P004 表结构与历史数据在迁移后不变 | PASS | P009 表列不变、config_audit 仅 +scope 列、既有审计行保留；process_* 共 11 张 |
| C | B1-20 | 未授权库拒绝执行（P005.1 护栏） | PASS | 当前库 forgepulse_test；非测试库（如 forgepulse_prod）会被拒绝 |
