# P010 W5-B4 验证记录（业务审计服务 / 受控审计事务 / 对账）

- 执行时间：2026-12-01T16:29:21.437Z
- 命令：`npm run verify:p010.b4`
- 结果：**18/18 通过，0 失败**
- 范围：`server/src/business/audit.ts`（复用 config_audit；四类审计语义；脱敏；对账；补记）
- 数据库：PG `forgepulse_test`（隔离 schema `b4_iso_4e15c2`，结束销毁）+ 临时 SQLite；**未触碰生产库、未清空共享 public**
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
| A | B4-1 | 成功事实写入与成功审计同事务提交（PG/SQLite） | PASS | 双方言：事实 + 成功审计同一事务落库；actor/scope/operation/auditKind 正确 |
| A | B4-2 | 审计 INSERT 失败 → 事实、supersession、审计全部回滚（fail-closed） | PASS | 双方言：审计 INSERT 失败 → BUSINESS_AUDIT_FAILED，事实/supersession/审计全回滚，原链可继续 |
| A | B4-3 | 审计 actor 必须来自 B3 认证（伪造 actor / 事务外调用均拒绝） | PASS | 双方言：伪造/篡改 actor 与事务外调用均被拒绝，零审计行 |
| B | B4-4 | 失败请求独立审计成功，原业务错误保持不变 | PASS | 双方言：失败审计独立落库（result=failure + 原错误码）；业务错误与事实状态不变 |
| B | B4-5 | 失败审计自身失败 → 保留原 401/403/409 语义 + auditDegraded=true（含指标） | PASS | 双方言：审计失败 → auditDegraded=true、原错误码保留、零误写；指标递增 |
| C | B4-6 | 幂等重放：不重复产生业务事实，审计标注 replayOf 而非新增 | PASS | 双方言：幂等重放零新增事实；审计以 replayOf + 独立 operation 标注语义 |
| C | B4-7 | CAS 冲突：不产生虚假成功审计（失败审计记录冲突） | PASS | 双方言：CAS 冲突 → failure 审计 + 零虚假成功审计 + 零事实新增 |
| D | B4-8 | R-C1：只读事务内禁止审计写；计算后独立审计失败不改变结果 | PASS | 双方言：只读事务内审计写被数据库拒绝；计算后独立审计失败不改变结果；正常路径可写入 |
| D | B4-9 | R-C2：新评价 revision 与成功审计同事务（失败则整体回滚） | PASS | 双方言：R-C2 新 revision + 审计同事务；审计失败 → 两者同时回滚 |
| E | B4-10 | Token/摘要/连接串不进入审计 detail（脱敏 + 落库态验证） | PASS | 脱敏：Token/摘要/连接串/Authorization 全部替换；库内实存无泄漏；actor 保留主体标识 |
| E | B4-11 | 审计只追加：不提供 UPDATE/DELETE 接口（源码级）且历史行不被改写 | PASS | 审计服务源码无 UPDATE/DELETE；历史审计行内容在后续写入后保持不变 |
| F | B4-12 | 对账发现审计缺口（不补造业务数据），证据可复核 | PASS | 双方言：检出 1 条缺失审计 + 可复核证据；对账零写入（不补造业务数据） |
| F | B4-13 | 审计补记：证据/目标/版本/时间/授权核验（形式齐备 ≠ 已验证） | PASS | 双方言：缺引用/目标不存在/版本错配/操作不符/时间非法/越权/伪造 actor → NEEDS_MANUAL 零写入；可核验证据 → BACKFILLED（backfilled+evidenceRef+backfilledBy，历史主体来自库）且重复调用幂等 |
| G | B4-14 | 对账按版本精确匹配：版本错配/幂等重放/失败记录均不计为成功 | PASS | 双方言：按 targetKind+targetId+revision 精确匹配；版本错配 → VERSION_MISMATCH；重放/失败审计不计入成功 → v2 判缺失 |
| G | B4-15 | 对账分页截断：hasMore/complete 显式，禁止宣称完整 | PASS | 双方言：limit 截断 → complete=false/hasMore=true/ok=false（不宣称完整）；完整扫描检出 3 条缺失；对账零写入 |
| G | B4-16 | 孤儿审计：只检出"应存在业务目标"类别的成功写入审计 | PASS | 双方言：仅成功写入审计计入孤儿检测（失败/重放不计）；证据含 auditIds；零写入 |
| H | B4-17 | 测试写入能力隔离：无环境闸门/伪造能力/生产模块均不可绕过受控事务 | PASS | 缺闸门拒绝 / 伪造能力拒绝 / 生产模块与生产 API 零引用 / 合法能力可用 |
| H | B4-18 | 审计失败 WARN 字段脱敏：operation/targetId/cause 不含秘密 | PASS | redactAuditText 覆盖 Token/连接串/摘要；普通 operation 保留；落库态无泄漏 |
