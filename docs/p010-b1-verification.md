# P010 W5-B1 验证记录（数据库迁移与结构验证）

- 执行时间：2026-12-08T05:49:36.357Z
- 命令：`npm run verify:p010.db`
- 结果：**29/29 通过，0 失败**
- 范围：迁移 `012_business_fact_ledger` / `013_business_identity_and_metric_evaluation`
- 数据库：PG `forgepulse_test`（共享 **只读断言 + 幂等重跑**）+ 本运行自建隔离 schema `b1_iso_up_8zz2d0` / `b1_fresh_8zz2d0` / `b1_rb_8zz2d0` / `b1_struct_8zz2d0`（结束销毁，异常亦清理）；**未触碰生产库**

## 测试隔离机制（复审 F01）

| 类别 | 位置 | 说明 |
| --- | --- | --- |
| 共享测试库 `forgepulse_test.public` | A 组 + B1-16 + B1-20 + E 组 | **只读断言**与**幂等重跑**；B1-24 在全程前后比对 public 的表清单/列定义/行数摘要，证明零破坏；**无任何 DROP/TRUNCATE/无条件 DELETE** |
| 隔离 PG schema | A 组结构核对（b1_struct_*）、B 组约束负例、C 组升级/并发/回滚、D 组全新库 | 运行期 `CREATE SCHEMA b1_*` + 连接串 `options=-c search_path=…`，结束 `DROP SCHEMA … CASCADE`（B1-25 断言无残留；异常退出由 exit 钩子兜底清理） |
| 入口安全护栏（F02） | 全脚本启动路径 | **顺序契约**：① 只读探测 `SELECT current_database()`（不建表/不建 schema/不迁移）→ ② 严格等于 `forgepulse_test` 才继续 → ③ 之后才 `CREATE SCHEMA` / `runMigrations()` / 测试写入 / 清理。所有 `openDatabase()` 显式 `migrate:false`，无隐式迁移；写入类动作经带计数器的受控辅助（B1-26 反例证明非测试库下 `createSchema=0`、`migration=0`） |
| 前向升级前置态 | B1-19 / B1-17 / B1-18 | 在**隔离对象内**降到"012 之前"（删 012/013 表与版本行、移除 scope 列）后写入真实历史行，再执行 012/013；**不使用"清空重建后的共享库"证明历史保全** |

### 修复前风险（原 B1-17）

原实现为验证并发迁移，直接对 `forgepulse_test` 执行
`DROP TABLE … CASCADE`（清空全部业务表）并清空迁移账本表。风险：

1. 破坏共享测试库中其他套件（P009/P005.x）依赖的既有数据与迁移账本；
2. 并发迁移结果无法区分"真并发"与"清空重建"，**不能**作为历史数据保全证据；
3. 清理范围不可控（CASCADE 会连带删除外键依赖对象）。

现改为：**共享库零破坏 + 隔离 schema 内的真实前置态**（表见上）。`preparePre012()` 仅在本次运行自建的隔离 schema 上执行。

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | B1-1 | 迁移 012/013 已应用，9 张 P010 表齐备（共享库只读核对） | PASS | 共享库版本 19 个；P010 表 9 张齐备（本项只读，无写操作） |
| A | B1-27 | 迁移 014：计数映射与候选 claim 表齐备（仅前向新增，历史表不受影响） | PASS | PostgreSQL：014 表齐备（business_count_mapping/business_cycle_candidate_claim），历史 P010 表不受影响，claim 唯一约束由数据库强制执行 |
| A | B1-2 | business_fact 列集合/类型族与冻结设计一致（共享库与隔离 schema 双查） | PASS | 21 列逐列同序同名（共享 public 与隔离 b1_struct_8zz2d0 均通过）；时间 BIGINT、payload JSONB |
| A | B1-3 | 唯一/普通索引齐备，且唯一性标志正确 | PASS | 8 个索引在共享库与隔离 schema 上名称/唯一性/列序均一致 |
| A | B1-4 | 9 张表全列PostgreSQL一致（含 JSON/REAL 语义族）+ schema 文件同源 | PASS | 9 张表：共享库/隔离 schema 列序一致，且与 schema.postgres.sql 列集合一致 |
| A | B1-4b | 反例：隔离 schema 与共享库结构不一致时，结构断言必须真的失败 | PASS | 差异检测有效：多列 → 列集合断言失败；缺列(evidence_refs) → 被检出（反例仅在 b1_probe_8zz2d0 内构造） |
| A | B1-5 | config_audit 前向补列 scope_equipment_id（既有库 + 新库） | PASS | PostgreSQL config_audit = 既有 10 列 + scope_equipment_id；既有审计行 0 条（只读） |
| A | B1-6 | D-09/D-11 与 F02/F03 的列落库到位 | PASS | identity_digest / fact_set_digest / replay_input_* / replayability / basis_mode / roles 齐备 |
| B | B1-7 | 主键 = expectedRevision CAS：同链同 revision 第二条被拒绝 | PASS | PostgreSQL PK(root_fact_id,revision) 拒绝并发二次写入（映射 FACT_REVISION_CONFLICT） |
| B | B1-8 | 唯一键：fact_id 复用 / idempotency_key 重复均被拒绝 | PASS | fact_id 与 idempotency_key 唯一键在PostgreSQL生效（映射 FACT_IDEMPOTENCY_CONFLICT / 身份冲突） |
| B | B1-9 | 可空唯一阻止分叉；多 NULL 链根可共存 | PASS | 分叉被可空唯一索引拒绝（FACT_FORK_REJECTED）；多 NULL 链根合法 |
| B | B1-10 | CHECK：修订/取代/区间一致性负例 | PASS | 5 类修订/取代/区间非法写入在PostgreSQL被 CHECK 拒绝 |
| B | B1-11 | CHECK：CONFIRMED 完整性；status/kind/source 枚举；DRAFT 允许 | PASS | 5 类确认/枚举负例被拒；DRAFT 合法 |
| B | B1-12 | 策略表：APPROVED 完整性 + policy@version 唯一 + DRAFT 允许 | PASS | PostgreSQL APPROVED 完整性/主键唯一/枚举生效；DRAFT 与新版本允许 |
| B | B1-13 | 评价表：枚举 + identity 唯一（D-09）；同 identity 幂等、新 identity 允许 | PASS | 4 类枚举负例被拒；同 identity 幂等拒绝、新 identity（新 revision）允许 |
| B | B1-14 | 凭据与角色：token_bits>=128、枚举、外键引用主体 | PASS | token_bits/角色/scope 枚举与外键在PostgreSQL生效 |
| B | B1-15 | JSON 行为：JSONB 强制合法 JSON（共享库与隔离 schema 同），写入入口仍需应用层校验 | PASS | PG JSONB 拒非法 JSON 且往返一致（共享库与隔离 schema 同）→ 写入入口仍需应用层严格校验 |
| C | B1-16 | 重复迁移幂等：共享库与隔离 schema 均 applied=0、版本数稳定 | PASS | 共享库与隔离 schema 重复迁移 applied=0，版本数稳定 19（对本库无破坏性操作） |
| C | B1-17 | PG 双连接并发迁移（隔离 schema，不删除共享库任何对象） | PASS | 隔离 schema 并发：合计应用 0+4=4 个版本（012/013/014/015），最终 19 个版本无重复（244ms，advisory lock 串行化） |
| C | B1-18 | 部分失败整事务回滚（隔离 schema：DDL+数据回滚、版本不推进） | PASS | 隔离 schema：DDL 与数据整体回滚、schema_migrations 未推进、无残留表 |
| C | B1-19 | 真实前向升级：预置 P004/P009/审计历史 → 执行 012/013 → 历史行不变 | PASS | 13 张历史表（P004/P009/审计）行摘要逐一不变；config_audit 仅 +scope 列（旧行 NULL）；P009 摘要保持 |
| C | B1-20 | 护栏：仅在 forgepulse_test 上执行；非测试库被拒 | PASS | 当前库 forgepulse_test；forgepulse_prod 会被护栏拒绝 |
| D | B1-21 | 全新库初始化：空 schema 从 001 跑到 013（不依赖任何既有表） | PASS | 空 schema 单次迁移应用 19 个版本（含 001 与 012/013），建表 64 张 |
| D | B1-22 | 第二次独立全新 schema 初始化可重复（证明空库建表幂等） | PASS | 第二个全新 schema 应用 19 个版本，建表 64 张（与首个隔离 schema 独立） |
| E | B1-23 | 静态审计：无针对固定共享对象的 DROP/TRUNCATE/无条件 DELETE | PASS | 0 处字面对象 DROP（全部为 ${变量} 隔离对象）；0 处 TRUNCATE；3 处 DELETE 中字面表均带 WHERE，模板表清空仅限隔离对象 |
| E | B1-24 | 共享库零破坏：public 表清单/列定义/行数前后完全一致 | PASS | public 64 张表、关键表列定义与行数摘要一致（b178cd1c1b38…） |
| E | B1-25 | 隔离对象清理：本运行自建 schema 全部销毁，公共 schema 未被写入 | PASS | 隔离 schema 已全部销毁；public 仍为 64 张表且快照与开始时一致（含 9 张 P010 表的行数） |
| F | B1-26 | 护栏先于写库：非测试库时 CREATE SCHEMA 与迁移调用次数均为 0 | PASS | 非测试库 → createSchema=0/migration=0；空库名 → 0/0；测试库 → 1/1；真实运行 probe=1、createSchema=6、migration=16（全部在护栏之后） |
| F | B1-27 | 静态审计：所有 openDatabase 均 migrate:false，且护栏调用先于首个写操作 | PASS | 11 处 openDatabase 全部 migrate:false；探测(8002) < 护栏(8048) < 建 schema(8231) < 迁移(9873) |
