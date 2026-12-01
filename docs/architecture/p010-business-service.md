# P010 W5-A · 标准业务服务、事实持久化、授权与审计（设计冻结）

**阶段：** P010 W5-A（现状核查 + 持久化设计 + 服务契约冻结）
**前置冻结基线：** W4 PASS `12643e3`（W3 `bf6e40f`）
**性质：** **纯设计交付**。本文件不含服务实现、不含迁移代码、不含 API 实现。
**批准链：** 项目负责人批准业务口径与权限政策；架构侧复核后放行 W5-B。

> 本文件回答 Proposal §9（API/权限/审计边界）、§10 W5、§12 迁移纪律；
> **不改变** `derive.ts`、旧 Replay 语义、Golden expected、`process_authority` 现状、现场未决事实 F-01…F-22。

---

## 0. 结论摘要

| 项 | 结论 |
| --- | --- |
| 事实存储 | **单一追加式账本 `business_fact`**（W1 Envelope 一表承载 10 类 kind），**不**为 counts/shift/downtime 各建重复模型 |
| 既有表 | P004 的 `shift_*` / `production_context` / `count_record` / `equipment_operating_state` / `downtime_*` / `metric_*` **保留原状**，仅作为 legacy 读源与**受控投影源**；不新建平行业务模型、不改其写入路径 |
| 修订链 | `business_fact` 行**永不 UPDATE**；被取代关系写独立表 `business_fact_supersession`（元数据，对应 W3 `supersededByRevision`） |
| 幂等/CAS | `UNIQUE(idempotency_key)` 幂等；`UNIQUE(root_fact_id, revision)` 实现 `expectedRevision` CAS（**不靠应用层判断**） |
| 审计 | **复用 `config_audit`**（其列已通用），仅补 1 个可选列 `scope_equipment_id`；不建第二套审计表 |
| 认证 | 新增 `business_principal` / `business_credential` / `business_role_grant`；角色 `recorder` / `confirmer` / `approver` / `reader`；`test:*` 仅开发期且受环境闸门约束 |
| OEE | 服务层**直接调用** W4 `evaluateOee()`；API/SQL/前端**无公式**；评价必须落快照与摘要 |
| 权威边界 | OEE 的产量输入只能来自**已确认 `production.count` 事实**；`process_derived` 的 `count_candidate` 永不直接计入（须经 W4 确认契约） |
| 迁移 | 迁移 `012_business_fact_ledger` + `013_business_identity_and_metric_evaluation`（PG/SQLite 同源、幂等、前向、不删审计） |
| 交付顺序 | W5-B（事实/授权/审计 + 最小查询）→ W5-C（OEE 评价/证据/重算/Replay 对比）；验收矩阵见 §7 |

**决策点 8 项**见 §8，其中 D-03（审计复用 vs 新表）、D-05（历史评价不可变 vs 可覆盖）、D-07（legacy 投影方向）需架构侧确认。

---

## 1. As-Is 核查（实测，非推测）

### 1.1 表（PG 与 SQLite **同源 46 张**，`server/db/schema.{postgres,sqlite}.sql`）

`grep -c "^CREATE TABLE"` → PG 46 / SQLite 46；迁移由 `schemaDdlFor(dialect, …)` 从同一 schema 文件提取，防止手写漂移。

| 分组 | 表 | 与 W5 关系 |
| --- | --- | --- |
| 采集事实 | `signal_event` `system_event` `data_gap` `ingest_batch` `acquisition_*` `signal_binding` | 保留；P010 **不写入**（P010 事实是业务事实，不是信号） |
| 派生/周期 | `cycle_record` `process_phase` `equipment_state` | 保留；LEGACY 读源 |
| P004 业务模型 | `shift_definition` `shift_instance` `production_context` `equipment_operating_state` `downtime_reason_definition` `downtime_record` `count_record` `metric_definition` `metric_rule_version` | **EXTEND/SPLIT 见 §2**；不重复建模 |
| 配置/审计 | `config_version` `config_audit` `replay_manifest` | 审计复用；Replay 沿用 |
| P009 工艺 | `process_snapshot` `process_run` `process_checkpoint` `process_derived` `process_derived_revision` `process_authority` `process_replay_manifest_v2` `process_comparison` `process_shadow_job` | 保留；`process_authority` **不改语义** |

### 1.2 迁移现状

`server/src/db/migrations/index.ts`：`001_baseline`、`003_replay_audit` … `011_process_shadow_event_ids`（**共 10 个版本**；编号无 `002`）。机制要点（已实测）：

- 每个迁移**一个事务**（`exec.transaction`）；失败记 `DB_MIGRATION_FAILED` 并回滚；
- 迁移内全部 `IF NOT EXISTS` / `addColumnIfMissing`，**可重复执行**（`verify:p009` F-2 已验证幂等）；
- PG 迁移用**会话级** `pg_advisory_lock`（`withMigrationLock`，单专用连接），解锁失败销毁连接；
- SQLite 用进程内串行 + `busy_timeout`；
- 已建表但无迁移记录的库识别为 `001_baseline`（**不删数据**）。

### 1.3 API 现状（`server/src/api/server.ts`，单文件路由）

| 端点 | 现状 |
| --- | --- |
| `POST /api/v1/ingest` | Bearer Token（`INGEST_TOKEN`；未配置 → 503；错误 → 401） | 
| `GET /api/v1/{health,equipment,equipment/:id/…,events,cycles,phases,stream,metrics,metrics/runtime,replays,config/audit,diagnostics/delivery,diagnostics/time,process/business-cycles}` | 只读，**无鉴权**（服务仅监听本机/内网） |
| `POST /api/v1/replays` | 只读 Replay 执行 |

错误码：`src/models/contract.ts` `ApiErrorCode` 仅 5 个（`invalid_argument`/`not_found`/`range_too_large`/`unsupported_query`/`internal`）；可观测层另有 `ERROR_CATALOG`（`server/src/observability/errors.ts`）。

### 1.4 身份与权限现状

**无认证体系**。仅有：`INGEST_TOKEN` 单一共享密钥（采集写入）；`config_audit.actor` 为字符串（人工填）；W3 `FactLedger` 用 `test:` 前缀做开发期保护。→ **W5 必须新建主体/凭据/角色模型**（§5）。

### 1.5 审计现状

`config_audit(audit_id PK, at_ms, operation, target_kind, target_id, from_version, to_version, actor, result CHECK(success|failure), error_code, detail JSONB, request_id, trace_id)`：**列已通用**，且 P005.3 已确立"审计失败即阻止操作"（`CONFIG_AUDIT_FAILED`）。无 `scope_equipment_id` 列（按设备过滤审计需补）。

### 1.6 与 W1–W4 的代码事实

| 能力 | 位置 | W5 用法 |
| --- | --- | --- |
| 事实契约/校验/摘要/冲突 | `src/models/operations/facts.ts` | 写前 `validateFactEnvelope()`、`factContentDigest()`、`classifyOverlaps()`、`validateConflictPolicy()` |
| 修订链并发/幂等/职责分离 | `operations/revision.ts`（内存 `FactLedger`） | 语义对齐；**W5 用数据库约束实现**（不搬内存实现） |
| 上下文/节拍/计数 | `operations/{context,counts}.ts` | 查询与校验复用 |
| 状态/停机/班次 | `operations/{operatingState,downtime,schedule}.ts` | 只读派生（不落库） |
| OEE | `operations/metrics.ts` `evaluateOee()` | **唯一计算入口** |

---

## 2. 领域对象 → 数据库映射（To-Be）

### 2.1 Gap Map（表级）

| P010 对象（§4） | 现有承载 | 关系 | W5 决定 |
| --- | --- | --- | --- |
| `BusinessFactEnvelope` / 修订链 / 幂等键 | **MISSING** | **NEW** | `business_fact`（追加式，PK `(root_fact_id, revision)`，`UNIQUE(fact_id)`、`UNIQUE(idempotency_key)`） |
| 被取代关系（W3 `supersededByRevision`） | **MISSING** | **NEW** | `business_fact_supersession`（`fact_id` PK → `superseded_by_revision`/`fact_id`/`at_ms`），**不改写事实行** |
| `ConflictPolicy`（W1 R01） | **MISSING** | **NEW** | `business_policy`（`UNIQUE(policy_id, version)`；`status`/批准人/scope/precedence JSON + `content_digest`） |
| `IdealCycleApprovalPolicy`（决策 2） | **MISSING** | **NEW** | `business_approval_policy`（`UNIQUE(policy_id, version)`；`bindings` JSON + `content_digest`） |
| `ShiftTemplate/Occurrence` | `shift_definition` / `shift_instance` | **EXTEND（投影）** | 保留表；`shift.*` 事实入库 `business_fact`；legacy 行可投影为 `shift.template/occurrence` 事实（§3.4） |
| `PlannedStop` | **MISSING** | **NEW（走账本）** | `kind='planned.stop'` 事实；**不建 `planned_stop` 表**（避免与账本重复） |
| `ProductionContext` | `production_context` | **EXTEND（投影）** | `kind='production.context'` 事实；表保留供 LEGACY 读 |
| `IdealCycleStandard` | `production_context.planned_cycle_ms` 内嵌 | **SPLIT** | `kind='ideal.cycle'` 事实（独立于上下文，W3 已实现语义） |
| `ProductionCountFact` / `QualityCountFact` | `count_record`（kind=production/good/scrap/rework） | **SPLIT（投影）** | `kind='production.count'` / `'quality.count'` 事实；`count_record` 不新增列、不改写入 |
| `OperatingStateDefinition/Interval` | `equipment_operating_state` | **EXTEND（投影）** | `kind='operating.state'` 事实；派生区间**不落库**（可重算） |
| `DowntimeEvent` / `ReasonVersion` | `downtime_record` / `downtime_reason_definition` | **EXTEND（投影）** | `kind='downtime.event'` / `'downtime.reason'` 事实 |
| `MetricDefinitionVersion` | `metric_definition` / `metric_rule_version` | **EXTEND** | 公式版本仍以 W4 `OEE_FORMULA.definitionVersion` 为准；`metric_rule_version` 保留给旧指标，**不重复登记 OEE 公式** |
| `MetricInputSnapshot` / `MetricEvaluation` | **MISSING** | **NEW** | `metric_evaluation`（追加式 revision）+ `metric_evaluation_evidence` |
| `BusinessAudit` | `config_audit` | **复用 + 1 列** | 复用 `config_audit`，补 `scope_equipment_id`；`target_kind` 扩展枚举 |
| 主体/角色/凭据 | **MISSING** | **NEW** | `business_principal` / `business_credential` / `business_role_grant` |
| `EvidenceRef` | 内联 `evidence`/`evidenceRefs` JSON | **COMPAT_ONLY** | 沿用 JSON 字符串数组；不建独立证据表（P009 已用同样做法） |

### 2.2 `business_fact`（核心账本 DDL 草案，双方言同源）

```sql
CREATE TABLE IF NOT EXISTS business_fact (
  root_fact_id      TEXT    NOT NULL,
  revision          INTEGER NOT NULL,
  fact_id           TEXT    NOT NULL,
  kind              TEXT    NOT NULL,
  equipment_id      TEXT    NOT NULL,
  effective_from_ms BIGINT  NOT NULL,
  effective_to_ms   BIGINT,
  payload_json      <JSON>  NOT NULL,
  source            TEXT    NOT NULL,
  source_ref        TEXT    NOT NULL,
  recorded_at_ms    BIGINT  NOT NULL,
  recorded_by       TEXT    NOT NULL,
  confirmed_at_ms   BIGINT,
  confirmed_by      TEXT,
  status            TEXT    NOT NULL,
  replaces_fact_id  TEXT,
  reason            TEXT    NOT NULL DEFAULT '',
  evidence_refs     TEXT    NOT NULL DEFAULT '[]',
  idempotency_key   TEXT    NOT NULL,
  content_digest    TEXT    NOT NULL,
  applied_at_ms     BIGINT  NOT NULL,
  PRIMARY KEY (root_fact_id, revision)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_business_fact_id       ON business_fact (fact_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_business_fact_idem     ON business_fact (idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS ux_business_fact_replace  ON business_fact (replaces_fact_id); -- 见下
CREATE INDEX IF NOT EXISTS idx_business_fact_scope_time ON business_fact (equipment_id, kind, effective_from_ms, effective_to_ms);
CREATE INDEX IF NOT EXISTS idx_business_fact_status     ON business_fact (equipment_id, status, effective_from_ms);
```

约束与理由：

| 约束 | 目的 | 反例（W5-B 必须验证） |
| --- | --- | --- |
| `PK(root_fact_id, revision)` | 修订链只允许每个 revision 一行；**CAS 由数据库保证** | 两条 `revision=2` 同时插入 → 第二条唯一冲突 → `FACT_REVISION_CONFLICT`（不是"后写覆盖"） |
| `UNIQUE(fact_id)` | 事实身份唯一（W3 修订链要求新 factId + `replacesFactId`） | 同 factId 换内容 → 唯一冲突 |
| `UNIQUE(idempotency_key)` | 同键同内容幂等 / 异内容冲突 | 同键异内容 → `FACT_IDEMPOTENCY_CONFLICT` |
| `UNIQUE(replaces_fact_id)`（**可空唯一**） | 一条事实最多被一个后继取代 → 天然阻止**并发分叉**（W3/F04 语义） | 两个 v2 分叉取代 v1 → 第二条拒绝 → `FACT_FORK_REJECTED` |
| `CHECK`（应用层 + 迁移期 DDL 允许时） | `revision>=1`；`effective_to > effective_from`；`revision>1 → replaces_fact_id NOT NULL`；`revision=1 → replaces_fact_id IS NULL`；`status='CONFIRMED' → confirmed_by/at NOT NULL` | 逐条反例见 §7 V-W5-B |

> **空值唯一性**：SQLite 与 PG 对多 NULL 的唯一索引语义一致（多个 NULL 互不冲突），因此 `UNIQUE(replaces_fact_id)` 可安全用于"每条链根只有唯一后继"。

### 2.3 `business_fact_supersession`（元数据，不改写历史）

```sql
CREATE TABLE IF NOT EXISTS business_fact_supersession (
  fact_id                TEXT    PRIMARY KEY,
  superseded_by_revision INTEGER NOT NULL,
  superseded_by_fact_id  TEXT    NOT NULL,
  superseded_at_ms       BIGINT  NOT NULL
);
```

对应 W3 决策 3：旧行 `status` / `payload` / `content_digest` **永不变化**，被取代关系单独记录；读历史时 `LEFT JOIN` 得到 `supersededByRevision`，与 `FactLedger.history()` 形状一致（W5-B 用同一断言形状验证）。

### 2.4 策略表

```sql
CREATE TABLE IF NOT EXISTS business_policy (
  policy_id      TEXT NOT NULL,
  version        TEXT NOT NULL,
  kind           TEXT NOT NULL,              -- 归属的事实类型（裁决范围）
  status         TEXT NOT NULL,              -- APPROVED / DRAFT
  approved_by    TEXT,
  approved_at_ms BIGINT,
  scope_kinds    TEXT NOT NULL DEFAULT '[]',
  scope_equipment_ids TEXT NOT NULL DEFAULT '[]',
  precedence_json TEXT NOT NULL DEFAULT '[]',
  content_digest TEXT NOT NULL,
  created_at_ms  BIGINT NOT NULL,
  PRIMARY KEY (policy_id, version)
);

CREATE TABLE IF NOT EXISTS business_approval_policy (
  policy_id      TEXT NOT NULL,
  version        TEXT NOT NULL,
  status         TEXT NOT NULL,
  approved_by    TEXT,
  approved_at_ms BIGINT,
  bindings_json  TEXT NOT NULL DEFAULT '[]',   -- [{source, sourceRef, approvalRef}]
  content_digest TEXT NOT NULL,
  created_at_ms  BIGINT NOT NULL,
  PRIMARY KEY (policy_id, version)
);
```

**关键约束**：`status='APPROVED'` 时 `approved_by` / `approved_at_ms` 必填（与 `validateConflictPolicy()` 一致）；`content_digest` 覆盖**全部裁决相关字段**，因此"同 policyId@version 换内容"会被检测为篡改（写入时比对已存在行的 `content_digest`，不一致 → `POLICY_CONTENT_MISMATCH`）。

### 2.5 `metric_evaluation` + 证据表

```sql
CREATE TABLE IF NOT EXISTS metric_evaluation (
  evaluation_key      TEXT    NOT NULL,     -- equipment|metricKey|windowFrom|windowTo|definitionVersion|contextRef
  revision            INTEGER NOT NULL,
  evaluation_id       TEXT    NOT NULL,
  metric_key          TEXT    NOT NULL,
  equipment_id        TEXT    NOT NULL,
  window_from_ms      BIGINT  NOT NULL,
  window_to_ms        BIGINT  NOT NULL,
  context_ref         TEXT,
  definition_version  TEXT    NOT NULL,
  statistical_basis   TEXT    NOT NULL,
  value               DOUBLE PRECISION,     -- SQLite: REAL
  readiness           TEXT    NOT NULL,
  reason_codes        TEXT    NOT NULL DEFAULT '[]',
  missing_inputs      TEXT    NOT NULL DEFAULT '[]',
  input_facts_digest  TEXT    NOT NULL,
  input_digest        TEXT    NOT NULL,
  result_digest       TEXT    NOT NULL,
  snapshot_json       <JSON>  NOT NULL,
  snapshot_digest     TEXT    NOT NULL,
  evaluation_at_ms    BIGINT  NOT NULL,
  created_at_ms       BIGINT  NOT NULL,
  recorded_by         TEXT    NOT NULL,
  PRIMARY KEY (evaluation_key, revision)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_metric_evaluation_id ON metric_evaluation (evaluation_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_metric_evaluation_identity ON metric_evaluation (evaluation_key, input_digest);

CREATE TABLE IF NOT EXISTS metric_evaluation_evidence (
  evaluation_key TEXT    NOT NULL,
  revision       INTEGER NOT NULL,
  fact_id        TEXT    NOT NULL,
  fact_revision  INTEGER NOT NULL,
  content_digest TEXT    NOT NULL,
  used_by        TEXT    NOT NULL DEFAULT '[]',
  PRIMARY KEY (evaluation_key, revision, fact_id, fact_revision)
);
```

语义：

- `evaluation_key` = 业务身份（设备/指标/窗口/口径/上下文），`revision` 追加式；`ux_metric_evaluation_identity` 保证**同身份同输入不变**时不会重复落两份相同结果（幂等）。
- `ux_metric_evaluation_id` 保证 `evaluation_id` 全局唯一（对外引用）。
- 证据表归一化，支持"按 factId 反查受影响评价"（审计/V11 追溯必需），避免只靠 `snapshot_json` 扫描。
- **历史评价不可变**：重算 = 新 `revision`；旧行保留（对应 V11「历史修订不污染已发布旧结果」）。

### 2.6 身份与授权

```sql
CREATE TABLE IF NOT EXISTS business_principal (
  subject      TEXT PRIMARY KEY,             -- 生产主体=账号ID；开发期 test:*
  display_name TEXT NOT NULL DEFAULT '',
  kind         TEXT NOT NULL,                -- USER / SERVICE
  status       TEXT NOT NULL,                -- ACTIVE / DISABLED
  created_at_ms BIGINT NOT NULL,
  disabled_at_ms BIGINT
);

CREATE TABLE IF NOT EXISTS business_credential (
  credential_id TEXT PRIMARY KEY,
  subject       TEXT NOT NULL REFERENCES business_principal (subject),
  token_digest  TEXT NOT NULL,               -- SHA-256(token)，明文不落库
  created_at_ms BIGINT NOT NULL,
  revoked_at_ms BIGINT,
  expires_at_ms BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_business_credential_digest ON business_credential (token_digest);

CREATE TABLE IF NOT EXISTS business_role_grant (
  grant_id     TEXT PRIMARY KEY,
  subject      TEXT NOT NULL REFERENCES business_principal (subject),
  role         TEXT NOT NULL,                -- recorder/confirmer/approver/reader
  scope_kind   TEXT NOT NULL,                -- EQUIPMENT / LINE / PLANT
  scope_id     TEXT NOT NULL,
  granted_by   TEXT NOT NULL,
  granted_at_ms BIGINT NOT NULL,
  revoked_at_ms BIGINT
);
CREATE INDEX IF NOT EXISTS idx_business_role_grant_subject ON business_role_grant (subject, role, scope_id);
```

> `scope_kind=LINE/PLANT` 用于后续多设备聚合；W5-B 只实现 `EQUIPMENT` 与 `LINE` 的展开，`PLANT` 留扩展位但**默认拒绝**（避免"看起来有权限"）。

---

## 3. 迁移方案（`012` / `013`）

### 3.1 版本与内容

| 版本 | 名称 | 内容 | 方言 |
| --- | --- | --- | --- |
| `012_business_fact_ledger` | 业务事实账本 | `business_fact`、`business_fact_supersession`、`business_policy`、`business_approval_policy` | PG `JSONB`+`BIGINT` / SQLite `TEXT`+`INTEGER`（由 schema 文件同源提取） |
| `013_business_identity_and_metric_evaluation` | 授权与指标评价 | `business_principal`、`business_credential`、`business_role_grant`、`metric_evaluation`、`metric_evaluation_evidence`；`config_audit` 补列 `scope_equipment_id` | 同上 |

**实现约定（沿用 P009 已验证机制）**：

1. 表 DDL 写进 `server/db/schema.postgres.sql` 与 `schema.sqlite.sql`（同一顺序、同一列语义），迁移体只调用 `schemaDdlFor(dialect, [...])` —— 与 P009 W1 同样"避免手写漂移"，并可直接复用 `verify:p009` F-1 的列数一致性断言扩展为全表。
2. 迁移体全部幂等（`IF NOT EXISTS` / `addColumnIfMissing`），可重复执行。
3. `012`、`013` 均为**只增不改**：不改 `count_record` / `shift_*` / `production_context` / `equipment_operating_state` / `downtime_*` 的列与约束；不改 `process_*`。
4. 每个迁移一个事务；若失败（例如约束名冲突）→ 整体回滚，`schema_migrations` 不推进，服务启动拒绝 ready（`LIFE_DEPENDENCY_UNHEALTHY`）。

### 3.2 唯一性与并发

| 语义 | 实现 | 说明 |
| --- | --- | --- |
| 幂等键唯一 | `ux_business_fact_idem` | 应用层 `INSERT … ON CONFLICT DO NOTHING` 后回查；**比对 `content_digest`** 决定"幂等复用"或"冲突" |
| 修订 CAS（`expectedRevision`） | `PK(root_fact_id, revision)` + 事务内 `SELECT max(revision)` | 并发两个 v2 → 一个成功、另一个唯一冲突 → `FACT_REVISION_CONFLICT`；**不依赖先读后写** |
| 分叉禁止 | `ux_business_fact_replace` | 同上 |
| 策略内容不可篡改 | `business_policy.content_digest` + 写前比对 | `POLICY_CONTENT_MISMATCH` |
| 评价幂等 | `ux_metric_evaluation_identity (evaluation_key, input_digest)` | 同输入重算不产生重复行（`revision` 不推进） |

### 3.3 事务边界

| 操作 | 边界 | 失败后果 | 恢复方式 |
| --- | --- | --- | --- |
| 提交事实（DRAFT/CONFIRMED） | 1 事务：`business_fact` INSERT + `config_audit` INSERT | 全回滚，无半写 | 客户端按 `idempotencyKey` 重投（安全） |
| 修订（含 confirm/reject 的追加式状态变更） | 1 事务：读当前 revision → INSERT 新 revision + `supersession` 行 + 审计 | 全回滚 | 重投；CAS 冲突返 `FACT_REVISION_CONFLICT` |
| 周期候选确认 → `production.count` | **1 事务**：身份校验 → `buildProductionCountConfirmation()` → `business_fact` INSERT（`UNIQUE(idempotency_key)`）→ 审计 | 全回滚（**事实、幂等、审计不可拆**） | 同键重放幂等；异内容 `FACT_IDEMPOTENCY_CONFLICT` |
| 策略/批准策略发布 | 1 事务：内容摘要校验 + INSERT + 审计 | 全回滚 | 冲突返 `POLICY_CONTENT_MISMATCH` |
| OEE 评价（计算 + 落库） | **2 段**：①只读事务 `readOnly()` 内 `evaluateOee()`；②写入事务 INSERT `metric_evaluation` + evidence + 审计 | ①失败 → 不落库；②失败 → 无评价行，可重算 | 重算（幂等由 `ux_metric_evaluation_identity` 保证） |
| 查询（事实/历史/状态/班次/评价） | 只读事务（PG `BEGIN READ ONLY`） | 无写入风险 | — |

**刻意设计（沿用 `docs/architecture/storage-model.md` §4 结论）**：**事实与派生不同事务**。OEE 派生可重算，事实是源头；绑定同事务会放大锁竞争并让"评价失败"阻断事实写入。

### 3.4 legacy 投影方向（决策点 D-07）

**只允许 legacy → 账本**（`count_record`/`shift_*`/`production_context`/`equipment_operating_state`/`downtime_record` → `business_fact`），作为受控 backfill（人工触发、按设备与窗口、幂等、留审计）。
**禁止账本 → legacy 回写**：P010 事实不得修改 P004 表（避免双写与口径分叉）。

### 3.5 回滚 / 恢复策略

| 场景 | 策略 |
| --- | --- |
| 迁移中途失败 | 事务回滚；`schema_migrations` 未推进；**不提供 down migration**（P010 §12：不得提供删审计的 down） |
| 迁移后需回退版本 | 仅能回退**服务读路径**（feature flag `FORGEPULSE_BUSINESS_API=off`），表保留；旧端点不受影响 |
| 事实误写 | 追加 revision 取代（`replaces_fact_id`），**不 DELETE**；审计留痕 |
| 评价误算 | 追加新 `metric_evaluation.revision`；旧行保留可对比 |
| 凭据泄露 | `revoked_at_ms` 置位（保留行，不删审计链） |
| DB 不可用 | `DB_UNAVAILABLE`（retryable）；写请求整体失败，无部分写入 |

---

## 4. 业务服务契约

### 4.1 分层（单一实现，不重复计算）

```
HTTP (server/src/api/business/*)      ← 鉴权、参数校验、DTO、错误码映射
  ↓
BusinessService (server/src/business/service.ts)   ← 事务边界、审计、幂等/CAS 编排
  ↓ (纯函数，已有实现)
src/models/operations/{facts,revision,context,counts,operatingState,downtime,schedule,metrics}
  ↓
Repository (server/src/business/repository.ts)      ← 只有 SQL
```

**硬约束**：

- OEE 只能在 `operations/metrics.ts:evaluateOee()` 计算（W4 冻结）；`BusinessService` **不得**对 A/P/Q/OEE 做任何算术；
- 状态/停机/班次/节拍解析复用 W2/W3 纯函数，**不落库**（可重算）；
- `derive.ts`、`src/models/rules.ts` 不参与 P010 业务计算（`verify:p010` W2-2 已做源码级断言）。

### 4.2 服务接口（TypeScript 契约草案）

```ts
interface BusinessService {
  // 事实写入
  submitFact(input: SubmitFactInput): Promise<FactWriteResult>        // DRAFT/CONFIRMED，幂等
  confirmFact(input: RevisionActionInput): Promise<FactWriteResult>   // 职责分离
  rejectFact(input: RevisionActionInput): Promise<FactWriteResult>
  reviseFact(input: ReviseFactInput): Promise<FactWriteResult>        // expectedRevision CAS

  // 事实查询
  getFact(factId: string): Promise<FactView>                          // current + chain 摘要
  getFactHistory(factId: string): Promise<FactHistoryEntry[]>         // 含 supersededByRevision
  queryFacts(filter: FactFilter): Promise<FactView[]>                 // kind/equipment/window/status

  // 策略
  publishPolicy(policy: ConflictPolicy, actor: Actor): Promise<PolicyView>
  publishApprovalPolicy(policy: IdealCycleApprovalPolicy, actor: Actor): Promise<PolicyView>
  getPolicy(policyId: string, version: string): Promise<PolicyView>
  resolvePolicies(input: PolicyLookupInput): Promise<PolicySet>        // 按 kind+equipment 给出唯一 APPROVED 版本

  // 运营视图（只读派生）
  getOperatingState(q: StateQuery): Promise<OperatingStateDerivation>
  getDowntime(q: DowntimeQuery): Promise<DowntimeResolution>
  getShifts(q: ShiftQuery): Promise<{ occurrences: ShiftOccurrence[]; plannedProduction: PlannedProductionResult }>
  getProductionContext(q: ContextQuery): Promise<ContextResolution>
  getIdealCycle(q: IdealCycleQuery): Promise<IdealCycleResolution>

  // 周期候选确认（W4 契约落库）
  confirmCycleCandidates(input: CycleConfirmationInput): Promise<FactWriteResult>

  // 指标
  evaluateMetrics(q: MetricQuery): Promise<OeeEvaluation>              // 只算不落
  persistEvaluation(q: MetricQuery, actor: Actor): Promise<MetricEvaluationView>
  getEvaluation(evaluationId: string): Promise<MetricEvaluationView>
  listEvaluationHistory(key: EvaluationKeyInput): Promise<MetricEvaluationView[]>
  getEvaluationEvidence(evaluationId: string): Promise<EvaluationEvidence>
  compareEvaluation(evaluationId: string, at: number): Promise<EvaluationComparison>
}
```

### 4.3 API 契约（`/api/v1/business/*`，与既有路由不冲突）

| 方法 | 路径 | 角色 | 说明 |
| --- | --- | --- | --- |
| `POST` | `/business/facts` | recorder | 提交事实（`status` DRAFT/CONFIRMED；`idempotencyKey` 必填） |
| `POST` | `/business/facts/:factId/confirm` | confirmer | 追加确认 revision（录入人≠确认人） |
| `POST` | `/business/facts/:factId/reject` | confirmer | 追加拒绝 revision（`reason` 必填） |
| `POST` | `/business/facts/:factId/revise` | recorder | `expectedRevision` 必填；异内容必须新 `factId` |
| `GET` | `/business/facts/:factId` | reader | current + 链摘要 |
| `GET` | `/business/facts/:factId/history` | reader | 全 revision + `supersededByRevision` |
| `GET` | `/business/facts` | reader | `equipmentId`+`kind`+`from`/`to`+`status`（强制时间区间，≤ 7 天） |
| `POST` | `/business/policies` | approver | 发布冲突策略（`status=APPROVED` 需批准人/时间） |
| `POST` | `/business/approval-policies` | approver | 发布节拍批准策略（来源绑定） |
| `GET` | `/business/policies/:policyId` | reader | `?version=`（缺省最新 APPROVED） |
| `GET` | `/business/operating-state` | reader | `equipmentId`+`from`/`to`+`at` |
| `GET` | `/business/downtime` | reader | 候选 + 已确认 + 冲突/未裁决 |
| `GET` | `/business/shifts` | reader | occurrence + `plannedProduction()`（含 `computable`） |
| `GET` | `/business/production-context` | reader | 上下文解析结果（互斥即 `null`+证据） |
| `GET` | `/business/ideal-cycle` | reader | 节拍解析结果（含批准证据） |
| `POST` | `/business/cycle-confirmations` | confirmer | 周期候选 → `production.count`（**单事务**，需已批准映射） |
| `POST` | `/business/metrics/evaluate` | reader | **只算不落**，返回 A/P/Q/OEE + 快照摘要 |
| `POST` | `/business/metrics/evaluations` | confirmer/approver | 服务端重算后落库（**拒绝客户端提供的数值**） |
| `GET` | `/business/metrics/evaluations/:id` | reader | 评价 + 快照（按权限过滤证据） |
| `GET` | `/business/metrics/evaluations/:id/evidence` | reader | 采纳/排除事实 + 摘要链 |
| `GET` | `/business/metrics/evaluations/history` | reader | `evaluationKey` → 全 revision |
| `POST` | `/business/metrics/evaluations/:id/compare` | approver | 用同一事实集合+当前口径重算并对比（`Replay` 语义：只读、不覆盖） |
| `GET` | `/business/authority/:equipmentId` | reader | **代理** P009 `authorityView()`，只读、不可写 |

响应统一沿用 `src/models/contract.ts` 信封（`data` + `meta{contractVersion,traceId,requestId}`）；错误统一 `{code,message,details,retryable}`。

### 4.4 权限矩阵

| 角色 | 事实提交 | 确认/拒绝 | 修订 | 策略发布 | 评价落库 | 只读查询 | 周期确认 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `reader` | ✗ | ✗ | ✗ | ✗ | ✗ | ✓（限 scope） | ✗ |
| `recorder` | ✓ | ✗ | ✓（仅自己录入的链） | ✗ | ✗ | ✓ | ✗ |
| `confirmer` | ✗ | ✓（不得确认自己录入的） | ✗ | ✗ | ✓ | ✓ | ✓ |
| `approver` | ✗ | ✓ | ✗ | ✓ | ✓ | ✓ | ✗ |

**职责分离（强制）**：`recordedBy ≠ confirmedBy`（W1/W3 已实现）；`mapping.approvedBy ≠ confirmation.confirmedBy`（W4 已实现）。W5 在**服务层与数据库审计**双重校验。

**开发期例外**：`test:*` 主体**仅当** `FORGEPULSE_ALLOW_TEST_SUBJECTS=1` **且** 数据库名为 `forgepulse_test` 时可用（双重闸门，沿用 P005.1 测试库护栏思路）；生产环境设置即启动失败（`LIFE_DEPENDENCY_UNHEALTHY`）。

### 4.5 错误码（新增 `ERROR_CATALOG` 条目，W5-B 登记）

| code | retryable | affectsData | needsHuman | 说明 |
| --- | --- | --- | --- | --- |
| `FACT_INVALID` | ✗ | ✗ | ✗ | Envelope/载荷校验失败（复用 W1 错误码明细） |
| `FACT_NOT_FOUND` | ✗ | ✗ | ✗ | 事实或链不存在 |
| `FACT_IDEMPOTENCY_CONFLICT` | ✗ | ✗ | ✓ | 同幂等键异内容 |
| `FACT_REVISION_CONFLICT` | ✗ | ✗ | ✓ | `expectedRevision` 不符 / CAS 失败 |
| `FACT_FORK_REJECTED` | ✗ | ✗ | ✓ | 同一事实并发分叉取代 |
| `FACT_DUTY_SEPARATION` | ✗ | ✗ | ✗ | 录入人=确认人 / 批准人=确认人 |
| `FACT_SCOPE_FORBIDDEN` | ✗ | ✗ | ✗ | 越权设备/事实类型 |
| `FACT_WRITE_DISABLED` | ✗ | ✗ | ✓ | 生产写接口未开放（未配置主体体系） |
| `POLICY_NOT_APPROVED` | ✗ | ✗ | ✓ | 策略缺批准人/时间或 DRAFT |
| `POLICY_CONTENT_MISMATCH` | ✗ | ✗ | ✓ | 同 `policyId@version` 内容被篡改 |
| `AUTH_UNAUTHENTICATED` | ✗ | ✗ | ✗ | 缺/错/过期凭据 |
| `AUTH_FORBIDDEN` | ✗ | ✗ | ✗ | 角色或 scope 不足 |
| `BUSINESS_AUDIT_FAILED` | ✓ | ✗ | ✓ | 审计写入失败（**阻止业务写入**） |
| `METRIC_EVALUATION_NOT_FOUND` | ✗ | ✗ | ✗ | 评价不存在 |
| `METRIC_NOT_COMPUTABLE` | ✗ | ✗ | ✗ | 评价未 READY/ESTIMATED，禁止落库为正式值 |
| `METRIC_COMPARE_MISMATCH` | ✗ | ✗ | ✓ | 重算输入/口径与快照不一致（保留原行） |

> 与 `verify:p010` 的 W1 `FactIssueCode`、`LedgerIssueCode`、W4 `OEE_REASON`、`ConfirmationIssueCode` 一一映射为 DTO `details.codes`，避免两套 vocabulary。

### 4.6 审计契约

复用 `config_audit`，`target_kind` 扩展枚举 + 新增 `scope_equipment_id`：

| operation | target_kind | from_version → to_version | detail 关键字段 |
| --- | --- | --- | --- |
| `business.fact.submit` | `business_fact` | `null` → `r1` | `kind`,`source`,`status`,`idempotencyKey`,`contentDigest` |
| `business.fact.confirm` | `business_fact` | `r1` → `r2` | `confirmedBy`,`reason` |
| `business.fact.reject` | `business_fact` | `rN` → `rN+1` | `reason` |
| `business.fact.revise` | `business_fact` | `rN` → `rN+1` | `expectedRevision`,`reason`,`payloadDiffKeys` |
| `business.fact.idempotent_replay` | `business_fact` | `rN` → `rN` | `sameDigest=true`（**成功但记账**，便于诊断重复投递） |
| `business.cycle.confirm` | `business_fact` | `null` → `r1` | `candidateSetDigest`,`mappingDigest`,`windowDigest`,`quantity` |
| `business.policy.publish` | `business_policy` | `—` → `version` | `contentDigest`,`status`,`approvedBy` |
| `business.approval.publish` | `business_approval_policy` | `—` → `version` | `contentDigest`,`bindings` |
| `business.metric.persist` | `metric_evaluation` | `null` → `rN` | `metricKey`,`readiness`,`resultDigest`,`inputDigest` |
| `business.metric.compare` | `metric_evaluation` | `rN` → `rN` | `match`,`expectedResultDigest`,`actualResultDigest` |
| `auth.credential.create/revoke` | `business_credential` | | `subject`（**不含 token**） |
| `auth.grant.add/revoke` | `business_role_grant` | | `role`,`scopeKind`,`scopeId` |
| `business.fact.rejected_request` | `business_fact` | — | `code`,`path`（拒绝留痕，`result=failure`） |

**审计与写入同事务**；审计失败 → 事务回滚 + `BUSINESS_AUDIT_FAILED`（沿用 `CONFIG_AUDIT_FAILED` 的先例）。日志禁止输出 token/凭据/完整连接串。

---

## 5. 事务 / 幂等 / 并发 / 故障恢复矩阵

### 5.1 矩阵

| # | 场景 | 保证 | 机制 | 失败表现 | 恢复 |
| --- | --- | --- | --- | --- | --- |
| T-01 | 重复提交同键同内容 | 幂等 | `ux_business_fact_idem` + `content_digest` 比对 | 200 + `idempotentReplay=true`，不新增行 | 自动 |
| T-02 | 同键异内容 | 拒绝 | 同上比对失败 | 409 `FACT_IDEMPOTENCY_CONFLICT` | 人工换键/纠正 |
| T-03 | 并发修订（两客户端 `expectedRevision=1`） | 单赢 | `PK(root_fact_id,revision)` | 第二个 409 `FACT_REVISION_CONFLICT` | 重读后重试 |
| T-04 | 并发分叉（两个 v2 取代 v1） | 单赢 | `ux_business_fact_replace` | 409 `FACT_FORK_REJECTED` | 人工裁决 |
| T-05 | 周期确认重放（同候选/映射/窗口） | 幂等 | W4 `idempotencyKey` + `ux_business_fact_idem` | 200 + 同 `factId` | 自动 |
| T-06 | 周期确认映射内容变化 | 换键 | W4 `identity.digest` 含 `mappingDigest` | 200 + 新 `factId` | 自动 |
| T-07 | 确认人=录入人 | 拒绝 | 服务层 + 审计 | 403 `FACT_DUTY_SEPARATION` | 人工换人 |
| T-08 | 未授权设备 | 拒绝 | `business_role_grant` scope 展开 | 403 `FACT_SCOPE_FORBIDDEN` | 授权 |
| T-09 | 审计写失败 | 整体回滚 | 同事务 | 503 `BUSINESS_AUDIT_FAILED` | 重试 |
| T-10 | OEE 计算阶段 DB 只读异常 | 不落库 | `readOnly()` | 503 `DB_UNAVAILABLE` | 重试 |
| T-11 | OEE 落库失败 | 无评价行 | 写入事务 | 500 `DB_TX_FAILED` | 重算（幂等） |
| T-12 | 同输入重算评价 | 幂等 | `ux_metric_evaluation_identity` | 200 + 既有 `evaluationId` | 自动 |
| T-13 | 历史修订后重算 | 新 revision | 追加 `revision` | 新旧两行可对比 | 自动 |
| T-14 | 策略同版本换内容 | 拒绝 | `content_digest` 比对 | 409 `POLICY_CONTENT_MISMATCH` | 人工发新版本 |
| T-15 | 迁移失败 | 全回滚 | 迁移事务 | 启动 `LIFE_DEPENDENCY_UNHEALTHY` | 修复后重跑 |
| T-16 | DB 不可用 | 无部分写 | 事务 | `DB_UNAVAILABLE`（retryable） | 重试 |
| T-17 | 凭据过期/吊销 | 拒绝 | `expires_at_ms`/`revoked_at_ms` | 401 `AUTH_UNAUTHENTICATED` | 重新签发 |

### 5.2 锁策略

| 粒度 | 方式 | 用途 |
| --- | --- | --- |
| 迁移 | PG 会话级 `pg_advisory_lock`（既有） | 跨进程串行，**唯一使用全局锁的场景** |
| 事实链 | 唯一约束（无行锁） | 无需 `SELECT FOR UPDATE`，避免长事务 |
| 策略发布 | 事务内 `INSERT` + 摘要比对 | 冲突即失败，不覆盖 |
| 只读查询 | `readOnly()` | 真实只读边界（PG `READ ONLY` / SQLite `query_only`） |

**不引入**跨设备全局写锁；不引入分布式锁（单体服务 + DB 约束已足够，符合 §4「不自建框架」）。

---

## 6. OEE 服务与历史评价（对齐 W4 冻结）

### 6.1 计算路径（唯一）

```
POST /business/metrics/evaluate
  → BusinessService.evaluateMetrics()（readOnly 事务）
      → 读取 facts（按 equipment+window，全部 status）
      → resolvePolicies(equipment)（APPROVED 版本，按 kind）
      → evaluateOee({ equipmentId, window, evaluationAt, facts, occurrences, gaps,
                      policies, estimationPolicy, digest, formula })
  → 返回 OeeEvaluation（含 metrics[4] + snapshot + snapshotDigest）
```

**禁止**：API 层重算 A/P/Q/OEE；SQL 里写公式；前端计算；用 `cycle_record` 或 `process_derived.count_candidate` 补产量。

### 6.2 历史评价的四要素（V11）

| 要素 | 存储 | 查询路径 |
| --- | --- | --- |
| 输入快照 | `metric_evaluation.snapshot_json` + `snapshot_digest` | `GET /evaluations/:id` |
| 策略版本 | `snapshot_json.policyRefs` / `approvalPolicyRef` / `estimationPolicyRef`（W4 已冻结） | 同上 |
| 结果摘要 | `result_digest`（含 `input_digest`） | `GET /evaluations/:id` + 列表按摘要比对 |
| 证据查询 | `metric_evaluation_evidence`（factId+revision+contentDigest+usedBy） | `GET /evaluations/:id/evidence`；反查 `WHERE fact_id=?` |
| Replay 对比 | `POST /evaluations/:id/compare`：用**快照中记录的事实集合**重算（不读"当前最新"），比对 `result_digest` | `METRIC_COMPARE_MISMATCH` 时保留原行并记审计 |

**Compare 语义（关键）**：

- 必须用 `snapshot.adoptedFacts`（factId+revision）**按 revision 取历史行**，而不是"当前 current"——否则修订会污染对比；
- `definitionVersion` / 策略版本 / 审批策略版本必须来自快照；若策略行已被删除（禁止），则 `METRIC_COMPARE_MISMATCH`；
- 只读事务；**不覆盖**原评价行；差异仅记录审计与返回体。

### 6.3 权威边界（P009 `AuthorityService`）

| 项 | 规则 |
| --- | --- |
| 读源解析 | `GET /business/authority/:equipmentId` 代理 `authorityView()`，**只读**；业务服务**不得**自行判断权威 |
| 工艺候选计数 | `process_derived_revision.count_candidate` **永不**直接计入 `production.count`；必须经 W4 `buildProductionCountConfirmation()`（已批准映射 + 确认） |
| 交叉校验 | 若某设备 `authority=PROCESS_PRIMARY`，OEE 响应 `meta.authority` 仍如实暴露；**产量仍以业务事实为准**（Proposal §4 B05-04：周期候选不是产量） |
| 切换 | W5 **不做**权威切换；`AuthorityService.switch()` 仅保留既有能力 |

---

## 7. W5-B / W5-C 实施顺序与验收矩阵

### 7.1 顺序（依赖驱动，不可跳跃）

| 步 | W5-B 内容 | 前置 | 交付 |
| --- | --- | --- | --- |
| B1 | 迁移 `012` + `013`（PG/SQLite 同源） | W5-A 复核通过 | 迁移可重复执行；全表列数一致性断言扩展 |
| B2 | `business/repository.ts`（仅 SQL）+ 事实读写 | B1 | 提交/修订/历史/CAS/幂等/分叉 |
| B3 | 身份与授权（`principal`/`credential`/`grant` + 服务层 guard） | B1 | 401/403/职责分离/测试主体双闸门 |
| B4 | 审计接入 `config_audit`（含 fail-closed） | B2 | 每写操作一条审计；审计失败回滚 |
| B5 | 只读运营视图（状态/停机/班次/上下文/节拍） | B2 | 复用 W2/W3 纯函数，无落库 |
| B6 | 周期候选确认 → `production.count`（单事务） | B2/B3/B4 + W4 契约 | 幂等/映射内容/窗口/重复 instanceId |
| B7 | 最小查询 API + DTO + 错误码登记 | B2–B6 | `verify:p010` W5-B 组全绿 |

| 步 | W5-C 内容 | 前置 |
| --- | --- | --- |
| C1 | `POST /metrics/evaluate`（只算不落） | B5 |
| C2 | 评价落库 + 证据表 + 审计 | B1/B4/C1 |
| C3 | 历史/证据/反查查询 | C2 |
| C4 | Replay 对比（按快照 revision 重算） | C2 |
| C5 | 权限过滤（证据按 scope 裁剪） | B3/C3 |

### 7.2 验收矩阵（W5-B/C 必须新增，保留 W1–W4 共 89 项）

| ID | 必须证明 | 反例（必须能失败） |
| --- | --- | --- |
| W5-1 | 迁移幂等 + 前向 + 方言同源 | 重复 `migrate()` → 无变更；PG/SQLite 列数/类型一致 |
| W5-2 | 幂等提交（同键同内容） | 同键异内容 → `FACT_IDEMPOTENCY_CONFLICT`；同内容 → 不新增行 |
| W5-3 | `expectedRevision` CAS | 两个并发 v2（真实双连接）→ 一个成功一个 `FACT_REVISION_CONFLICT` |
| W5-4 | 分叉禁止 | 两个 v2 各取代 v1 → 第二个 `FACT_FORK_REJECTED` |
| W5-5 | 历史不可变 | 追加 v2 后 v1 的 `payload`/`status`/`content_digest` 不变；`supersession` 单独可查 |
| W5-6 | 职责分离 + 角色 | 录入人确认自己 → 403；`reader` 写 → 403 |
| W5-7 | 设备 scope 隔离 | A 设备 recorder 操作 B → 403（V09） |
| W5-8 | `test:*` 双闸门 | 生产库 + `test:` 主体 → 拒绝/启动失败 |
| W5-9 | 审计同事务 fail-closed | 审计写入失败 → 事实不落库 |
| W5-10 | 周期确认单事务幂等 | 重放同键 → 同 `factId`；映射内容/窗口变化 → 新键；重复 instanceId → 不重复累计 |
| W5-11 | 周期候选不得绕过确认 | 无已批准映射 → 拒绝，不产生 `production.count`（V03） |
| W5-12 | OEE 服务复用 W4 | API 层无公式（源码级断言：`api/` 与 `business/` 不含算术公式）；`evaluateOee()` 唯一入口 |
| W5-13 | 评价落库含四要素 | 快照/策略版本/`input_digest`/`result_digest` 齐备；缺一 → 拒绝落库 |
| W5-14 | 评价幂等 | 同身份同输入重算 → 复用既有 `evaluationId`，`revision` 不推进 |
| W5-15 | 历史修订后重算 | v2 后重算 → 新 revision；旧行 `result_digest` 不变（V11） |
| W5-16 | Compare 用历史 revision | 修订后 compare 仍按快照 revision → 一致；用"当前"则不一致并报 `METRIC_COMPARE_MISMATCH` |
| W5-17 | 证据反查 | 按 `factId` 能查到受影响评价（`metric_evaluation_evidence`） |
| W5-18 | 无 MES 闭环（真实 PG） | 人工录入班次/产品/节拍/产量/质量 → OEE `READY`，证据完整（V04） |
| W5-19 | 缺输入 → null（真实 PG） | 缺节拍/产量/质量 → 对应因子 `INSUFFICIENT_DATA`，OEE `value=null`（V05） |
| W5-20 | 权威边界 | `authority=PROCESS_PRIMARY` 时 OEE 产量仍来自业务事实；`count_candidate` 不入产（V03/§6.3） |
| W5-21 | 旧功能安全 | P009 110/110、P008 106、P007 60、P005.3 26、P005.1 13 保持（V14） |
| W5-22 | 只读边界 | `readOnly()` 内任何写 → 数据库拒绝（沿用 P005.3 手法） |

> 首版 PR 至少实现 W5-B 的 W5-1…W5-11、W5-21；W5-C 的 W5-12…W5-20、W5-22 在 C 阶段完成。真实 PG 样例（V04/V05）用 `forgepulse_test`，串行闸门沿用 P005.3.1。

---

## 8. 决策点（需架构侧确认）

| ID | 决策 | 备选 | 建议 | 影响 |
| --- | --- | --- | --- | --- |
| **D-01** | 事实账本形态：单表 `business_fact`（JSON payload） | 每 kind 一表 | **单表** | 10 类事实共享修订/幂等/审计语义；避免 10 套约束漂移；查询按 `equipment+kind+窗口` 索引 |
| **D-02** | 被取代关系存独立表而非行内列 | 复用 process_derived_revision 风格（行内 `superseded_by` 列，但会 UPDATE 旧行） | **独立表** | 满足"历史内容不可变"（决策 3）；W3 `supersededByRevision` 语义等价 |
| **D-03** | 审计复用 `config_audit` + 1 列 | 新建 `business_audit` | **复用** | 符合"优先扩展已有能力"；单一审计账本便于 Replay/取证；代价是 `target_kind` 语义扩展需文档化 |
| **D-04** | legacy 投影方向 | 双向同步 | **单向 legacy→账本** | 避免双写与口径分叉；P004 表保持原状 |
| **D-05** | 评价历史：追加 revision（不可变） | 覆盖更新 | **追加** | V11 要求旧结果可查；Replay 对账需要稳定旧行 |
| **D-06** | 认证形式：Bearer + SHA-256 token 摘要 | OIDC/JWT | **Bearer + 摘要**（W5） | 无 IdP 依赖、可离线；JWT/OIDC 留 W6+ 适配位 |
| **D-07** | `PLANT` scope | 立即实现 | **默认拒绝** | 跨设备聚合口径未定，避免"看起来有权限" |
| **D-08** | 评价落库入口 | 客户端 POST 数值 / 服务端重算 | **服务端重算后落库** | 防止伪造指标；值与快照一致可验证 |

---

## 9. 不做的事（本轮与 W5 边界）

- 不写 W5 服务代码、不写迁移代码、不执行迁移；
- 不启动 W6（Capability/Copilot）、不做 Dashboard/Agent Runtime；
- 不改 `derive.ts`、旧 `Replay` 语义、Golden expected、`process_authority` 现状；
- 不切换生产权威、不启用生产写接口（`FACT_WRITE_DISABLED` 保持默认）；
- 不建与 P004 重复的业务模型（尤其不再建 counts/shift/downtime 的平行表）；
- 不引入 ORM/迁移框架/消息队列（AGENTS.md §4）。

---

## 10. 参考

- `docs/proposals/P010.md` §9/§10/§11/§12
- `docs/handoffs/P010.md` §2.5（W3 修订链）、§2.6（W4 口径与摘要职责）
- `docs/architecture/storage-model.md`（事实不可变、幂等键、事务边界）
- `docs/architecture/api-contract.md` §6（认证演进）
- `docs/architecture/observability.md`（审计/错误分类/指标登记）
- `docs/architecture/pg-async-boundary.md`（单实现双方言、`readOnly` 边界）
