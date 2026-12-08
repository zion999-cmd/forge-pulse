# P010 W5-B4 验证记录（业务审计服务 / 受控审计事务 / 对账）

- 执行时间：2026-12-08T07:22:41.706Z
- 命令：`npm run verify:p010.b4`
- 结果：**25/25 通过，0 失败**
- 范围：`server/src/business/audit.ts`（复用 config_audit；四类审计语义；脱敏；对账；补记）
- 数据库：PG `forgepulse_test`（隔离 schema `b4_iso_a94298`，结束销毁）+ 临时 SQLite；**未触碰生产库、未清空共享 public**
- 入口护栏：只读探测 current_database() → 严格 `forgepulse_test` → 才建 schema/迁移（探测 1、建 schema 1、迁移 2）

## 审计分类与事务拓扑

| 分类 | 语义 | 事务 | 失败语义 |
| --- | --- | --- | --- |
| `SUCCESS_WRITE` | 事实/策略/评价成功写入 | **与业务写入同事务**（`tx.db`） | 抛 `BUSINESS_AUDIT_FAILED` → 整体回滚（B4-2） |
| `FAILURE_REQUEST` | 认证失败/授权拒绝/校验失败/CAS 冲突/幂等冲突 | **独立受控写事务** | 不抛错，返回 `auditDegraded=true`，保留原错误码（B4-5） |
| `REPLAY_READONLY` | R-C1 原始重放 | 计算在只读事务；审计在**计算之后**的独立写事务 | `auditDegraded=true`，不改变计算结果（B4-8） |
| `RE_EVALUATE` | R-C2 当前重评 | 新 revision 与审计**同事务** | `BUSINESS_AUDIT_FAILED` → 两者同时回滚（B4-9） |

## B4-R01 整改（对账精确性 / 补记可信性 / 写入边界）

| 项 | 修正 |
| --- | --- |
| reconcile 精确对账 | 按 `targetKind+targetId+revision` 匹配（`r<revision>` ↔ `to_version`）；仅 `SUCCESS_WRITE`/`RE_EVALUATE` 且 `result=success` 计入；幂等重放/`REPLAY_READONLY`/失败审计**不计**；补记按真实版本计入；`VERSION_MISMATCH` 检出缺版本或不存在版本；孤儿仅对 `business_fact`/`metric_evaluation` 的成功写入检测；`complete`/`hasMore`/`scanned` 显式，截断即 `ok=false` |
| backfill 可信性 | 五重核验：目标存在、`expectedVersion` 等于真实版本、`operation` 契约匹配、`occurredAt` 有限整数且与业务时间偏差 ≤5min、调用方为目标设备 **approver**；历史主体只能由业务记录推导；`auditId` 确定性派生 → 重复 `ALREADY_BACKFILLED`；行恒带 `backfilled/evidenceRef/backfilledBy`；任一失败 `NEEDS_MANUAL` 零写入 |
| 写入边界 | 移除生产 `insertForTest`；测试写入改为 `FORGEPULSE_AUDIT_TEST_MODE=1` 门控能力（伪造拒绝）；`redactAuditText()` 统一脱敏 WARN 的 cause/operation/targetId |

### R01 反例证据

| 编号 | 反例 | 断言 |
| --- | --- | --- |
| B4-14 | v2 审计错写 `r1` + v2 仅有重放/失败审计 | v2 判 `MISSING_AUDIT(r2)`；错版本判 `VERSION_MISMATCH`；`ok=false` |
| B4-15 | 5 条事实仅 2 条有审计，`limit=2` / `limit=100` | 截断 → `complete=false`/`hasMore=true`/`ok=false`；完整 → 检出 3 条缺失；零写入 |
| B4-16 | 孤儿成功审计 + 同目标失败审计 | 仅成功写入计入孤儿（证据 auditIds 不含失败审计） |
| B4-17 | 缺环境闸门 / 伪造能力 / 生产模块引用 | 全部拒绝；生产 API 无 `insertForTest` |
| B4-18 | Token/连接串/摘要进入 cause、targetId | `redactAuditText` 脱敏；落库态无泄漏 |

## B4-R02 整改（证据真实性 / 唯一性 / 窗口 / 操作契约 / 时间策略）

| 项 | 修正 |
| --- | --- |
| 证据真实性 | `auditEvidence.ts` 受控登记 + 核验：结构化证据（目标/版本/操作/时间/来源/内容摘要）；登记固化摘要、核验重算比对（篡改即失败）；补记要求 verifier 存在、证据可解析、与目标/版本/操作逐项相等、`occurredAt` 取自证据 |
| 补记唯一性 | 唯一性 = 业务操作身份 `sha256(targetKind‖targetId‖r<rev>‖operation)`（不含 `sourceRef`）；同事务复核 + `ON CONFLICT DO NOTHING` 判变更行数 → 不同证据/并发重复只有 1 行 |
| 对账窗口 | 版本错配改用全局业务真值（`resolveGlobalRevision`）；窗口外但全局存在的目标只计 `coverage.outOfWindowTargets`；新增 `coverage` 与缺口 `provisional`（截断不得当结论） |
| 操作版本契约 | DB 真值推导允许集合：`submit` 仅 r1；`revise` 仅 r>1；`confirm`/`reject` 仅 r>1 且状态分别 CONFIRMED/REJECTED **且前驱 DRAFT** |
| 时间策略 | `resolveClockSkewPolicy`：有限整数、≥0、≤3_600_000ms（默认 300_000）；NaN/Infinity/负数/超大/非整数一律拒绝 |

### R02 反例证据

| 编号 | 反例 | 断言 |
| --- | --- | --- |
| B4-13 | 无 verifier / 未登记 / 篡改证据 / 目标·版本·操作错配 / 时间偏差 / 非法 skew / 越权 / 伪造 actor；不同 `sourceRef` 同一操作 | 全部 `NEEDS_MANUAL` 零写入；可核验 → `BACKFILLED`；不同证据 → `ALREADY_BACKFILLED` 同一 `auditId` |
| B4-19 | PG 双连接用不同证据并发补记同一操作 | 恰 1 行审计，另一个 `ALREADY_BACKFILLED` |
| B4-20 | 审计在窗口内、业务目标在窗口外 | `outOfWindowTargets=1`，零 `VERSION_MISMATCH` 缺口；`coverage` 可解释 |
| B4-21 | 4 条业务 `limit=2` / `limit=100` | 截断 → 缺口 `provisional=true`、`conclusive=false`；完整 → 3 条确定缺失 |
| B4-22 | `r2`+`submit` / `r2`(DRAFT)+`confirm` / `r2`+`revise` | 前两者拒绝（操作版本契约），第三者 `BACKFILLED` |

## B4-R03 整改（历史操作人 / 跨类去重 / 证据信任边界）

| 项 | 修正 |
| --- | --- |
| 历史操作人 | 按**实际补记的 operation** 选择：`submit`/`revise` → `recorded_by`；`confirm`/`reject` → `confirmed_by`，缺失即 `NEEDS_MANUAL`（**禁止**用 `recorded_by` 兜底） |
| 跨类去重 | 业务操作身份 = `targetKind+targetId+r<revision>+operation`；同事务内查该身份的**任意**成功审计（`aud-backfill-` 前缀区分补记/实时）：实时审计已存在 → `ALREADY_RECORDED`，补记已存在 → `ALREADY_BACKFILLED`，否则插入；PG 对目标行 `FOR UPDATE`（SQLite `BEGIN IMMEDIATE`）收窄竞态，`ON CONFLICT (audit_id) DO NOTHING` 兜底 |
| 证据信任边界 | `contentDigest`（SHA-256）只证明"与登记时一致"，**不**证明来源真实；来源真实性由受控组合根适配器负责（本阶段未接入外部备份系统）；`backfillAudit()` **不接受**请求传入 verifier；占位 `unavailableEvidenceVerifier` 永远 fail-closed；内存登记表移入 `auditEvidenceTestSupport.ts`（需 `FORGEPULSE_AUDIT_TEST_MODE=1`，非生产实现） |

### R03 反例证据

| 编号 | 反例 | 断言 |
| --- | --- | --- |
| B4-23 | 四条链（`recordedBy`≠`confirmedBy`）：submit/revise/confirm/reject；缺 `confirmed_by` 的 REJECTED 链 | 操作人归属正确（submit/revise→录入人，confirm/reject→确认人）；缺失确认人 → `NEEDS_MANUAL` 零写入 |
| B4-24 | 已有实时成功审计；PG 双连接并发补记；注入跨类重复成功审计 | `ALREADY_RECORDED` 零新增；并发恰 1 行（另一 `ALREADY_BACKFILLED`）；对账报 `DUPLICATE_AUDIT` |
| B4-25 | 无核验器 / 占位核验器 / 未登记证据 / 请求传 verifier | 全部 `NEEDS_MANUAL` 零写入；静态断言入参无 `evidenceVerifier`；测试登记表需环境闸门 |

### 残余风险（本阶段未解决，不宣称已解决）

1. **跨类唯一性无 DDL 约束**（`config_audit` 无 `(target_kind,target_id,to_version,operation)` 唯一索引且 012/013 冻结）：补记之间由确定性 `audit_id` 主键保证；实时写入与补记并发时理论可能出现两条等价成功审计 → 由对账 `DUPLICATE_AUDIT` 检出（B4-24 已注入验证）。
2. **外部证据源未接入**：仅提供核验契约与占位核验器，补记 fail-closed；**不宣称**任何外部证据已被真实性核验。
3. 实时成功审计必须携带 `to_version`，否则无法参与跨类去重（会被对账报 `VERSION_MISMATCH`）。

## 幂等与对账边界

| 项 | 约定 |
| --- | --- |
| 幂等重放 | 不新增业务事实；审计以 `operation=business.fact.submit.idempotent_replay` + `detail.replayOf` 标注，**不记成新增**（B4-6） |
| 对账 | 只读：按 `business_fact` / `metric_evaluation` 与 `config_audit`（success）比对，输出 `MISSING_AUDIT`/`ORPHAN_AUDIT`/`DUPLICATE_AUDIT` + 可复核证据（factId/revision/摘要前缀）；零写入（B4-12） |
| 补记 | 仅在证据齐备（`sourceRef` + 真实 `actorSubject` + `occurredAt`）时写入，标记 `backfilled=true`+`evidenceRef`；证据不足 → `NEEDS_MANUAL` 零写入；**不创建/修改业务数据**（B4-13） |

## 安全边界

| 项 | 结论 |
| --- | --- |
| actor 来源 | 只接受 B3 `authenticate()` 签发对象（brand + 快照校验）；伪造/篡改 actor → 拒绝（B4-3） |
| 事务约束 | 成功审计只接受受控事务句柄（`FactTransaction`）；事务外调用直接抛错（B4-3） |
| 脱敏 | Token/摘要/连接串/Authorization 在 detail 中替换为 `[redacted]`；库内实存再次断言（B4-10） |
| 只追加 | 服务源码无 `UPDATE/DELETE config_audit`；历史行内容不变（B4-11） |
| 指标/日志 | 审计失败递增 `forgepulse_business_audit_failed_total` + WARN 关联 traceId；日志不含密钥 |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | B4-1 | 成功事实写入与成功审计同事务提交（PG/SQLite） | PASS | PostgreSQL：事实 + 成功审计同一事务落库；actor/scope/operation/auditKind 正确 |
| A | B4-2 | 审计 INSERT 失败 → 事实、supersession、审计全部回滚（fail-closed） | PASS | PostgreSQL：审计 INSERT 失败 → BUSINESS_AUDIT_FAILED，事实/supersession/审计全回滚，原链可继续 |
| A | B4-3 | 审计 actor 必须来自 B3 认证（伪造 actor / 事务外调用均拒绝） | PASS | PostgreSQL：伪造/篡改 actor 与事务外调用均被拒绝，零审计行 |
| B | B4-4 | 失败请求独立审计成功，原业务错误保持不变 | PASS | PostgreSQL：失败审计独立落库（result=failure + 原错误码）；业务错误与事实状态不变 |
| B | B4-5 | 失败审计自身失败 → 保留原 401/403/409 语义 + auditDegraded=true（含指标） | PASS | PostgreSQL：审计失败 → auditDegraded=true、原错误码保留、零误写；指标递增 |
| C | B4-6 | 幂等重放：不重复产生业务事实，审计标注 replayOf 而非新增 | PASS | PostgreSQL：幂等重放零新增事实；审计以 replayOf + 独立 operation 标注语义 |
| C | B4-7 | CAS 冲突：不产生虚假成功审计（失败审计记录冲突） | PASS | PostgreSQL：CAS 冲突 → failure 审计 + 零虚假成功审计 + 零事实新增 |
| D | B4-8 | R-C1：只读事务内禁止审计写；计算后独立审计失败不改变结果 | PASS | PostgreSQL：只读事务内审计写被数据库拒绝；计算后独立审计失败不改变结果；正常路径可写入 |
| D | B4-9 | R-C2：新评价 revision 与成功审计同事务（失败则整体回滚） | PASS | PostgreSQL：R-C2 新 revision + 审计同事务；审计失败 → 两者同时回滚 |
| E | B4-10 | Token/摘要/连接串不进入审计 detail（脱敏 + 落库态验证） | PASS | 脱敏：Token/摘要/连接串/Authorization 全部替换；库内实存无泄漏；actor 保留主体标识 |
| E | B4-11 | 审计只追加：不提供 UPDATE/DELETE 接口（源码级）且历史行不被改写 | PASS | 审计服务源码无 UPDATE/DELETE；历史审计行内容在后续写入后保持不变 |
| F | B4-12 | 对账发现审计缺口（不补造业务数据），证据可复核 | PASS | PostgreSQL：检出 1 条缺失审计 + 可复核证据；对账零写入（不补造业务数据） |
| F | B4-13 | 审计补记：受控证据登记核验（伪造/篡改/错配/时间/授权）+ 业务操作唯一性 | PASS | PostgreSQL：无证据源/未登记/被篡改/目标·版本·操作错配/时间非法/越权/伪造 → NEEDS_MANUAL 零写入；可核验 → BACKFILLED；不同证据同一操作 → ALREADY_BACKFILLED |
| G | B4-14 | 对账按版本精确匹配：版本错配/幂等重放/失败记录均不计为成功 | PASS | PostgreSQL：按 targetKind+targetId+revision 精确匹配；版本错配 → VERSION_MISMATCH；重放/失败审计不计入成功 → v2 判缺失 |
| G | B4-15 | 对账分页截断：hasMore/complete 显式，禁止宣称完整 | PASS | PostgreSQL：limit 截断 → complete=false/hasMore=true/ok=false（不宣称完整）；完整扫描检出 3 条缺失；对账零写入 |
| G | B4-16 | 孤儿审计：只检出"应存在业务目标"类别的成功写入审计 | PASS | PostgreSQL：仅成功写入审计计入孤儿检测（失败/重放不计）；证据含 auditIds；零写入 |
| H | B4-17 | 测试写入能力隔离：无环境闸门/伪造能力/生产模块均不可绕过受控事务 | PASS | 缺闸门拒绝 / 伪造能力拒绝 / 生产模块与生产 API 零引用 / 合法能力可用 |
| H | B4-18 | 审计失败 WARN 字段脱敏：operation/targetId/cause 不含秘密 | PASS | redactAuditText 覆盖 Token/连接串/摘要；普通 operation 保留；落库态无泄漏 |
| I | B4-19 | R02-2 并发补记（PG 双连接）：同一业务操作只有一行成功审计 | PASS | PG 双连接并发补记：1 行审计，其余 ALREADY_BACKFILLED，auditId 由业务操作身份派生 |
| I | B4-20 | R02-3 窗口外真实目标 + 窗口内补记：不得误报 VERSION_MISMATCH | PASS | PostgreSQL：历史业务 + 补记在全局核对下不误报错配；coverage 可解释（window/scanned/conclusive）；对账只读 |
| I | B4-21 | R02-3 截断状态：缺口带 provisional，不得当作确定结论 | PASS | PostgreSQL：截断 → conclusive=false 且缺口 provisional=true；完整扫描 → provisional=false 的确定缺失 |
| I | B4-22 | R02-4 操作版本契约：submit 仅 r1、revise 仅 r>1、confirm 需前驱 DRAFT | PASS | PostgreSQL：r>1 用 submit / DRAFT 链尾用 confirm 均拒绝；r>1 + revise 允许（操作与版本由 DB 真值校验） |
| J | B4-23 | R03-1 历史操作人归属：submit/revise→录入人，confirm/reject→确认人（禁止兜底） | PASS | PostgreSQL：submit/revise→recorded_by、confirm/reject→confirmed_by；缺 confirmed_by 的 reject → NEEDS_MANUAL（禁止兜底） |
| J | B4-24 | R03-2 与实时成功审计去重：已存在正常审计 → ALREADY_RECORDED；并发补记不产生重复成功审计 | PASS | PostgreSQL：已有实时成功审计 → ALREADY_RECORDED 零写入；并发补记恰 1 行（另一 ALREADY_BACKFILLED） |
| J | B4-25 | R03-3 证据信任边界：无核验器/伪造核验器/未登记证据均不得成功补记 | PASS | 无核验器/占位核验器/未登记证据 → NEEDS_MANUAL；请求不可自带 verifier；测试登记表需环境闸门；零写入 |
