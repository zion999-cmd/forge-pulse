# P010 W5-B4 验证记录（业务审计服务 / 受控审计事务 / 对账）

- 执行时间：2026-12-01T15:57:50.342Z
- 命令：`npm run verify:p010.b4`
- 结果：**13/13 通过，0 失败**
- 范围：`server/src/business/audit.ts`（复用 config_audit；四类审计语义；脱敏；对账；补记）
- 数据库：PG `forgepulse_test`（隔离 schema `b4_iso_7745fa`，结束销毁）+ 临时 SQLite；**未触碰生产库、未清空共享 public**
- 入口护栏：只读探测 current_database() → 严格 `forgepulse_test` → 才建 schema/迁移（探测 1、建 schema 1、迁移 2）

## 审计分类与事务拓扑

| 分类 | 语义 | 事务 | 失败语义 |
| --- | --- | --- | --- |
| `SUCCESS_WRITE` | 事实/策略/评价成功写入 | **与业务写入同事务**（`tx.db`） | 抛 `BUSINESS_AUDIT_FAILED` → 整体回滚（B4-2） |
| `FAILURE_REQUEST` | 认证失败/授权拒绝/校验失败/CAS 冲突/幂等冲突 | **独立受控写事务** | 不抛错，返回 `auditDegraded=true`，保留原错误码（B4-5） |
| `REPLAY_READONLY` | R-C1 原始重放 | 计算在只读事务；审计在**计算之后**的独立写事务 | `auditDegraded=true`，不改变计算结果（B4-8） |
| `RE_EVALUATE` | R-C2 当前重评 | 新 revision 与审计**同事务** | `BUSINESS_AUDIT_FAILED` → 两者同时回滚（B4-9） |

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
| F | B4-13 | 审计补记：证据不足 → NEEDS_MANUAL 且零写入；证据充分才补记 | PASS | 双方言：证据不足/主体不存在 → NEEDS_MANUAL 零写入；证据充分 → BACKFILLED（标记 backfilled + evidenceRef） |
