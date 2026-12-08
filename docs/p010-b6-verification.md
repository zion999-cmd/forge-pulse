# P010 W5-B6 验证记录（周期候选确认 → 正式 production.count · B6-R01 整改后）

- 执行时间：2026-12-08T05:31:34.812Z
- 命令：`npm run verify:p010.b6`
- 结果：**29/29 通过，0 失败**
- 范围：`server/src/business/cycleConfirmation.ts`（`CycleConfirmationService` + `ProcessDerivedCycleCandidateSource` + `CountMappingSource` 契约）、`server/src/process/derivedIntegrity.ts`（P009 派生完整性权威校验，被 `runner.ts` 复用）
- 数据库：PG `forgepulse_test`（隔离 schema `b6_iso_30530c`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**
- 入口护栏：只读探测 current_database() → 严格 `forgepulse_test` → 才建 schema/迁移（探测 1、建 schema 1、迁移 2）

## 多候选修复（迁移 015）交付要点

| 项 | 内容 | 验证 |
| --- | --- | --- |
| 约束修正 | `business_cycle_candidate_claim` 去掉 `UNIQUE(fact_id)`（多候选共享同一 `production.count.fact_id`），保留 `UNIQUE(equipment_id, candidate_instance_id)`，`fact_id` 改为普通索引 `idx_business_cycle_candidate_claim_fact` | B6-26（3 候选 → 1 事实/3 claim 共享 fact_id）、B1-27（PostgreSQL共享允许 + 候选唯一仍强制） |
| 前向迁移 015 | `015_business_candidate_claim_multi_candidate`：PG `DROP CONSTRAINT IF EXISTS` + 建索引；SQLite 检测旧约束后"建新表→复制数据→重命名"，幂等；不改写 014 迁移体 | B6-29（复现旧结构缺陷 → 015 修复且数据保留 → 多候选确认/重放正常） |
| 事务与防重不变 | 事实 + 全部 claim + 成功审计同一事务；任一 claim 失败全部回滚；重复确认仍 `CYCLE_CORRECTION_REQUIRED`；同键重放不重复生成事实/claim | B6-27（部分已确认整批拒绝、无部分成功）、B6-28（PG 双连接多候选并发 + 审计故障全量回滚） |

## 正式生产计数闭环（014 / V2 / claim）交付要点

| 项 | 内容 | 验证 |
| --- | --- | --- |
| 迁移 014（仅前向新增） | `business_count_mapping`（版本不可变 + 审批证据 CHECK + 数量>0）+ `business_cycle_candidate_claim`（候选身份唯一；`fact_id` 唯一约束已由 **015** 移除，见下节）；DDL 来自 schema 文件PostgreSQL同源，历史迁移 001–013 未改 | B6-25（版本行、表齐备、历史表保持、约束由 DB 强制执行）、B1-27 |
| 生产契约 V2 | `buildProductionCountConfirmationV2()`（`ConfirmationSubjectPolicy` 参数化）；与 V1 **同一实现**，仅主体策略不同；旧函数/旧常量/旧 Golden 不动 | p010 89/89 不变；B6-21（真实 USER） |
| 映射持久化适配 | `SqlCountMappingSource`（读表 + 摘要重算）+ `CountMappingPublisher`（B3 `policy.publish` + B4 `business.count_mapping.publish` 同事务 + 版本不可变） | B6-22（审批证据/发布审计/幂等/冲突/授权拒绝/DDL CHECK/适配器摘要拒绝） |
| 候选身份 claim | 确认事务内写 claim（与事实、审计同事务）；数据库 UNIQUE 兜底；冲突 → `CYCLE_CORRECTION_REQUIRED`（需正式更正流程） | B6-23（跨窗口/映射/槽位 + PG 双连接并发恰好一次）、B6-24（原子回滚）、B6-20（DB 约束探针） |

## B6-R01 整改要点

| 项 | 内容 | 验证 |
| --- | --- | --- |
| F01 候选摘要与来源完整性 | 复用 P009 权威算法 `derivedIntegrity.verifyProcessDerivedRevision()`：`sha256Hex(canonicalStringify(payload))` 与 `derived_key` 身份公式重新核验；列↔payload 一致；摘要缺失/畸形/不符/身份不符一律 fail-closed；`runner.ts` 改为复用同一 `derivedKeyOf()`（公式单一来源、行为不变） | B6-17（正向）、B6-18（10 类篡改/缺失/畸形）、B6-1（证据携带摘要） |
| F02 候选状态权威语义 | 删除宽松别名；只接受 P009 权威"可信证据"：`lifecycle=complete` **且** `evaluation=ok` **且** `gapIntersected=false`；`count_candidate` 必须正整数；引用必须是该 `derived_key` 的**最新 revision** | B6-19（9 类非法状态 + `STALE_REVISION` + 最新 revision 正例） |
| F03 防重身份边界 | `existingConfirmedCounts()` 改为**设备维度、不过滤窗口**；候选身份只来自事实 `evidenceRefs`（W4 冻结契约）；换槽位/换映射数量/扩大窗口均无法绕过；同幂等身份走重放；**残余风险**：无 DDL 候选身份唯一约束（D-B6-1，B6-20 探针实证） | B6-13、B6-20、B6-6/B6-7 |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | B6-1 | 完整确认链路生成正式 production.count（单事务 + 成功审计） | PASS | PostgreSQL：写入 1 条 production.count（RULE_DERIVED/system/confirmer）+ 同事务审计（4 关键字段）+ 候选证据携带 P009 摘要 |
| B | B6-2 | 未批准/非法映射拒绝，零正式产量 | PASS | PostgreSQL：DRAFT/缺批准人/数量非法/内容篡改/设备不适用/未注入来源 六类映射问题全部拒绝且零正式产量 |
| C | B6-3 | 无权限、错误 scope、职责分离、冒称确认人一律拒绝 | PASS | PostgreSQL：reader/错误 scope/无效凭据/确认人=批准人 全部拒绝且零正式产量（原始 AuthzIssue 保留、失败审计留痕） |
| D | B6-4 | 同键同内容重放：事实与确认身份幂等，不重复写入 | PASS | PostgreSQL：同键同内容重放返回原 factId、事实/成功审计不重复、重放记账只记一次、身份摘要稳定 |
| D | B6-5 | 同键异内容冲突（幂等键被不同内容复用） | PASS | PostgreSQL：映射内容变化改变身份摘要且在同候选上被 CYCLE_CANDIDATE_ALREADY_CONFIRMED 拦住；无重叠候选可写入新事实；同键异内容被 UNIQUE(idempotency_key) 拒绝 |
| D | B6-6 | 映射内容/身份变化 → 幂等身份摘要变化 | PASS | PostgreSQL：映射版本/内容变化改变 mappingDigest 与幂等键；同一物理周期换映射被拒（D-B6-1）；无重叠候选可正常换映射写入 |
| D | B6-7 | 确认窗口变化 → 幂等身份摘要变化 | PASS | PostgreSQL：窗口变化改变 windowDigest 与幂等键；同候选换窗口被拒（D-B6-1）；非法窗口直接拒绝 |
| E | B6-8 | 重复 instanceId 去重与内容冲突（W4 冻结语义） | PASS | PostgreSQL：同 instanceId 同内容去重（3×2 而非 12）；同 instanceId 异内容显式 CANDIDATE_DUPLICATE_CONFLICT 且零产量 |
| E | B6-9 | 多设备混合候选拒绝 | PASS | PostgreSQL：跨设备候选在候选读取阶段被拒（CYCLE_CANDIDATE_INVALID），且零正式产量 |
| E | B6-10 | 无计数候选与越界候选拒绝 | PASS | PostgreSQL：null 计数/越界/伪造引用/非 cycle 全部拒绝且零正式产量（候选来源权威校验优先） |
| E | B6-13 | 候选来源真实性 + 跨请求重复计数边界 | PASS | PostgreSQL：重新派生/扩大集合的重复确认被 CYCLE_CANDIDATE_ALREADY_CONFIRMED 拒绝；无重叠集合允许；客户端走私字段被忽略 |
| F | B6-11 | 审计失败导致事实整体回滚（不产生半提交） | PASS | PostgreSQL：注入审计失败 → BUSINESS_AUDIT_FAILED、production.count 与成功审计均为 0（整体回滚），重试可成功 |
| F | B6-12 | 真实 PostgreSQL 双连接并发确认（数据库约束/串行化保障） | PASS | PG 双连接：同键并发收敛到同一 factId（1 事实/1 成功审计）；不同且重叠的候选集合并发至多一个成功，产量不重复 |
| F | B6-16 | 全链路无半提交、无虚假成功审计（失败请求只留失败审计） | PASS | PostgreSQL：5 类失败请求全部零产量、零成功审计、失败审计逐条留痕，且无"成功审计但无事实"的孤儿记录 |
| G | B6-14 | W4 冻结契约与 B3 生产身份兼容性（BLOCKED 证据） | PASS | BLOCKED（生产身份路径）：W4 要求 confirmation.subject.startsWith("test:")：非 test: 主体 → CONFIRMATION_INCOMPLETE(confirmation.subject)；B3 `fact.submit` 仅允许 DRAFT：B6 使用独立 `cycle.confirm` 授权路径写入 CONFIRMED 派生事实（未放宽提交入口）；映射持久化来源：012/013 DDL 无映射表 → 生产默认 unavailableCountMappingSource(fail-closed) |
| H | B6-15 | P009 权威边界与 legacy 不受影响 | PASS | 源码零 P009 权威表引用；legacy count_record 不自动升级；正式产量只来自业务事实；候选行与摘要未被改写 |
| I | B6-17 | 候选内容与 P009 摘要真实一致（正向） | PASS | PostgreSQL：夹具摘要由 P009 权威公式生成并通过重算；一致时确认成功（1 产量 / 1 成功审计） |
| I | B6-18 | 候选内容篡改/摘要缺失/畸形一律拒绝（fail-closed） | PASS | PostgreSQL：列/payload(instanceId/count/设备/周期/时间)篡改、摘要缺失/畸形/错误、derived_key 身份不符 全部 fail-closed（零产量/零成功审计） |
| I | B6-19 | P009 状态与版本权威判定（正反例） | PASS | PostgreSQL：complete+ok 且最新 revision 可确认；active/incomplete/aborted/unknown/anomaly/undetermined/缺口/0/null 全部拒绝；历史 revision → CYCLE_CANDIDATE_STALE_REVISION |
| I | B6-20 | 跨请求候选身份与重复计数边界（映射/窗口/槽位） | PASS | PostgreSQL：换槽位/扩大窗口/改映射数量均无法绕过防重；无重叠允许；客户端声明身份无效；并确认"无 DDL 唯一约束"残余风险客观存在 |
| J | B6-21 | 真实 USER 主体确认成功（不依赖 test 开关） | PASS | PostgreSQL：真实 USER 主体在 test 开关关闭时可成功确认（confirmedBy=真实主体、recordedBy=system）；同环境下 test:* 被 B3 双闸门拒绝 |
| J | B6-22 | 持久化映射与审批证据：版本不可变 / 发布审计 / 幂等 / 篡改检测 | PASS | PostgreSQL：映射持久化（批准人/时间/审批证据/摘要可复算）+ 发布审计（actor/scope/版本）+ 幂等与版本不可变 + 授权拒绝 + DDL CHECK 兜底 |
| J | B6-23 | 候选身份数据库兜底：跨窗口/映射/槽位 + 并发只计一次 | PASS | PostgreSQL：跨窗口/跨映射/跨槽位均被 claim 唯一约束拦住（CYCLE_CORRECTION_REQUIRED）；真实 PG 双连接并发同一候选恰好一个成功，产量/claim 均为 1 |
| J | B6-24 | 事实 / claim / 审计原子提交（任一步失败全回滚） | PASS | PostgreSQL：审计失败与 claim 冲突均导致事实/claim/成功审计全回滚（失败只留失败审计，无孤儿成功审计） |
| J | B6-25 | 迁移 014：仅前向新增，PostgreSQL结构一致，历史迁移未被改写 | PASS | PostgreSQL：014 已应用且表齐备、历史迁移与历史表保持、claim 唯一约束由数据库强制执行（源码核对 012/013/014 独立存在） |
| K | B6-26 | 3 个周期一次确认：1 条产量事实 + 3 条 claim + 数量正确；重放不重复 | PASS | PostgreSQL：3 候选 → 1 事实 + 3 claim（共享同一 fact_id）+ 数量 12；同键重放仍为 1 事实/3 claim |
| K | B6-27 | 部分候选已被确认：整批拒绝，无部分成功 | PASS | PostgreSQL：含已确认候选的整批被整体拒绝（0 新增事实/claim/审计），未占用候选随后仍可确认 |
| K | B6-28 | 多候选并发与审计故障：DB 兜底 + 全量回滚 | PASS | PG 双连接：同键多候选并发收敛（1 事实/3 claim）；跨键同批候选全部被 claim 约束拒绝；审计故障时事实与 3 条 claim 全量回滚 |
| K | B6-29 | 从已应用 014 的旧库升级到 015 后多候选确认正常（PostgreSQL） | PASS | PostgreSQL：复现旧结构缺陷 → 015 修复（数据保留、多 claim 共享 fact_id、候选唯一性仍强制）→ 升级后多候选确认与重放均正常 |

## B6-0 冻结契约兼容性结论（不变）

| # | 项 | 结论 |
| --- | --- | --- |
| 1 | W4 `confirmation.subject` 必须 `test:*` | **冻结契约冲突** → 生产身份路径 BLOCKED（B6-14，决策 D-B6-3） |
| 2 | W4 `recordedBy='system'`+`RULE_DERIVED` | 与 W1 兼容（可直接组合） |
| 3 | B3 `fact.submit` 仅 DRAFT | B6 走 B3 内置 `cycle.confirm` 授权路径（未放宽提交入口） |
| 4 | 映射持久化来源 | 012/013 无映射表 → 生产默认 fail-closed（决策 D-B6-2） |
| 5 | 候选来源 | P009 `process_derived_revision` + 权威摘要/状态校验（R01-F01/F02 已收口） |

> 交付状态：**B6-R01 实施完成，生产契约待架构裁决**（`B6 PARTIALLY IMPLEMENTED / CONTRACT BLOCKED`）。
