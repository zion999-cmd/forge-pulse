# P010 W5-B6 验证记录（周期候选确认 → 正式 production.count）

- 执行时间：2026-12-01T19:15:54.401Z
- 命令：`npm run verify:p010.b6`
- 结果：**16/16 通过，0 失败**
- 范围：`server/src/business/cycleConfirmation.ts`（`CycleConfirmationService` + `ProcessDerivedCycleCandidateSource` + `CountMappingSource` 契约）、`server/src/business/countMappingTestSupport.ts`（**测试专用**映射来源）
- 数据库：PG `forgepulse_test`（隔离 schema `b6_iso_fdd6da`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**
- 入口护栏：只读探测 current_database() → 严格 `forgepulse_test` → 才建 schema/迁移（探测 1、建 schema 1、迁移 2）

## B6-0 冻结契约兼容性核查矩阵

| # | 检查项 | 现状 | 结论 |
| --- | --- | --- | --- |
| 1 | W4 `confirmation.subject` 必须以 `test:` 开头 | `metrics.ts` 冻结校验：非 `test:` → `CONFIRMATION_INCOMPLETE` | **真实冻结契约冲突** → 生产 USER/SERVICE 主体无法闭合（B6-14 记录为 BLOCKED，未伪造 PASS） |
| 2 | W4 事实 `recordedBy='system'` + `source=RULE_DERIVED` | W1 `validateFactEnvelope`：仅 `RULE_DERIVED` 允许 `system` 录入 | **可直接组合**（无冲突） |
| 3 | B3 禁止生产使用 `test:*` | `authenticate()` 双闸门（`FORGEPULSE_ALLOW_TEST_SUBJECTS=1` + 真实库身份） | 与 #1 组合后生产路径受阻；测试路径合法（B6 验证全程走双闸门） |
| 4 | W4 产出 `status='CONFIRMED'`；B3 `fact.submit` 仅允许 `DRAFT` | `authorizeWrite()` 对 `fact.submit/fact.revise` 拒绝 CONFIRMED | **需要 B6 专用受控入口**：B3 已内置 `cycle.confirm` 动作（confirmer 角色 + 设备 scope），B6 走该路径（未放宽提交入口） |
| 5 | B2 事实写入 + B4 成功审计同事务 | `withFactTransaction()` + `recordSuccessWrite()`（非受控句柄直接抛错） | **可直接组合** |
| 6 | 计数映射的持久化来源 | 012/013 无映射表；W5-A Gap Map 未登记 | **缺口**：`CountMappingSource` 为注入契约，生产默认 `unavailableCountMappingSource` fail-closed；测试用内存来源显式门控 `FORGEPULSE_CYCLE_MAPPING_TEST_MODE=1` |
| 7 | 候选来源真实性 | P009 `process_derived_revision`（`kind='cycle'` + `count_candidate` + `content_digest`） | **可直接组合**：请求只带 `{derivedKey, revision}`，候选由服务端读取；DTO 无数量字段 |

> **结论（生产身份路径）**：`B6 PARTIALLY IMPLEMENTED / CONTRACT BLOCKED` —— 见 §B6-14 与 Handoff §2.13.0。
> 测试路径（`test:*` 双闸门 + 测试映射来源）完整闭环并全部验证通过，**不代表生产路径已闭合**。

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | B6-1 | 完整确认链路生成正式 production.count（单事务 + 成功审计） | PASS | 双方言：写入 1 条 production.count（RULE_DERIVED/system 录入/confirmer 确认）+ 同事务成功审计（含 candidateSetDigest/mappingDigest/windowDigest/quantity） |
| B | B6-2 | 未批准/非法映射拒绝，零正式产量 | PASS | 双方言：DRAFT/缺批准人/数量非法/内容篡改/设备不适用/未注入来源 六类映射问题全部拒绝且零正式产量 |
| C | B6-3 | 无权限、错误 scope、职责分离、冒称确认人一律拒绝 | PASS | 双方言：reader/错误 scope/无效凭据/确认人=批准人 全部拒绝且零正式产量（原始 AuthzIssue 保留、失败审计留痕） |
| D | B6-4 | 同键同内容重放：事实与确认身份幂等，不重复写入 | PASS | 双方言：同键同内容重放返回原 factId、事实/成功审计不重复、重放记账只记一次、身份摘要稳定 |
| D | B6-5 | 同键异内容冲突（幂等键被不同内容复用） | PASS | 双方言：映射内容变化改变身份摘要且在同候选上被 CYCLE_CANDIDATE_ALREADY_CONFIRMED 拦住（D-B6-1）；无重叠候选可写入新事实；同键异内容被 UNIQUE(idempotency_key) 拒绝为 FACT_IDEMPOTENCY_CONFLICT |
| D | B6-6 | 映射内容/身份变化 → 幂等身份摘要变化 | PASS | 双方言：映射版本/内容变化均改变 mappingDigest 与幂等键；同一物理周期换映射被 CYCLE_CANDIDATE_ALREADY_CONFIRMED 拒绝（D-B6-1），无重叠候选可正常换映射写入 |
| D | B6-7 | 确认窗口变化 → 幂等身份摘要变化 | PASS | 双方言：窗口变化改变 windowDigest 与幂等键；同候选换窗口被 CYCLE_CANDIDATE_ALREADY_CONFIRMED 拒绝（D-B6-1）；非法窗口直接拒绝 |
| E | B6-8 | 重复 instanceId 去重与内容冲突（W4 冻结语义） | PASS | 双方言：同 instanceId 同内容去重（3×2 而非 12）；同 instanceId 异内容显式 CANDIDATE_DUPLICATE_CONFLICT 且零产量 |
| E | B6-9 | 多设备混合候选拒绝 | PASS | 双方言：跨设备候选在候选读取阶段被拒（CYCLE_CANDIDATE_INVALID），且零正式产量 |
| E | B6-10 | 无计数候选与越界候选拒绝 | PASS | 双方言：null 计数/越界/伪造引用/非 cycle/未评估 五类候选问题全部拒绝且零正式产量 |
| E | B6-13 | 候选来源真实性 + 跨请求重复计数边界 | PASS | 双方言：换 revision/扩大集合的重复确认被 CYCLE_CANDIDATE_ALREADY_CONFIRMED 拒绝；无重叠集合允许；客户端伪造数量被完全忽略 |
| F | B6-11 | 审计失败导致事实整体回滚（不产生半提交） | PASS | 双方言：注入审计失败 → BUSINESS_AUDIT_FAILED、production.count 与成功审计均为 0（整体回滚），回滚后重试可成功 |
| F | B6-12 | 真实 PostgreSQL 双连接并发确认（数据库约束/串行化保障） | PASS | PG 双连接：同键并发收敛到同一 factId（1 事实/1 成功审计）；不同且重叠的候选集合并发至多一个成功，产量不重复 |
| F | B6-16 | 全链路无半提交、无虚假成功审计（失败请求只留失败审计） | PASS | 双方言：5 类失败请求全部零产量、零成功审计、失败审计逐条留痕，且无"成功审计但无事实"的孤儿记录 |
| G | B6-14 | W4 冻结契约与 B3 生产身份兼容性（BLOCKED 证据） | PASS | BLOCKED（生产身份路径）：W4 要求 confirmation.subject.startsWith("test:")：非 test: 主体 → CONFIRMATION_INCOMPLETE(confirmation.subject)；B3 `fact.submit` 仅允许 DRAFT：B6 使用独立 `cycle.confirm` 授权路径写入 CONFIRMED 派生事实（未放宽提交入口）；映射持久化来源：012/013 DDL 无映射表 → 生产默认 unavailableCountMappingSource(fail-closed) |
| H | B6-15 | P009 权威边界与 legacy 不受影响 | PASS | 源码零 P009 权威表引用；legacy count_record 不自动升级；正式产量只来自业务事实；process_authority/count_candidate 未被改写 |
