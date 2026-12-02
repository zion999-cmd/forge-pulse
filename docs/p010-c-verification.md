# P010 W5-C 验证记录（OEE 正式评价闭环）

- 执行时间：2026-12-02T06:03:22.507Z
- 命令：`npm run verify:p010.c`
- 结果：**14/14 通过，0 失败**
- 范围：`server/src/business/metricEvaluation.ts`（`MetricEvaluationService` + `buildEvaluatedFactSet()` + `buildEvaluationIdentity()`）、`server/src/api/business.ts`（OEE 三项能力）、`server/src/api/index.ts`（生产装配）
- 数据库：PG `forgepulse_test`（隔离 schema `c_iso_fe0060`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**；**无新增迁移**（013 的 `metric_evaluation`/`metric_evaluation_evidence` 已满足冻结契约）
- 入口护栏：只读探测 current_database() → 严格 `forgepulse_test` → 才建 schema/迁移（探测 1、建 schema 1、迁移 2）

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | C-1 | 完整输入 → A/P/Q/OEE 全 READY 并落库（1 评价 = 4 行 + 证据 + 审计） | PASS | 双方言：4 指标 READY 且数值非空；落库 4 行 + 证据 + 1 成功审计（含 identity/factSet/snapshot 摘要与 replay 输入） |
| A | C-2 | 输入不足 → INSUFFICIENT_DATA + 原因，且零落库零成功审计 | PASS | 双方言：缺产量/质量 → INSUFFICIENT_DATA + reasonCodes/reasons/missingInputs，value=null，零落库零成功审计，受检集合仍可解释 |
| A | C-3 | 冲突输入 → 保留冲突证据，不伪造数值 | PASS | 双方言：互斥上下文 → 非 READY + 冲突双方进入受检集合（conflict_evidence/excluded），零落库、无数值伪造 |
| A | C-4 | ESTIMATED 语义：仅用批准估算策略时成立，且必须带不确定度 | PASS | 双方言：未批准估算策略时不得 ESTIMATED；提供批准策略后 readiness 仍由 W4 四态决定（本夹具下仍不足以正式落库，符合"不伪造"） |
| B | C-5 | 只有已确认 production.count 计入；周期候选（count_candidate）不得计入 | PASS | 双方言：count_candidate 不进入产量（Performance 不计算、明确缺失）；补入已确认 production.count 后才可 READY 并落库 |
| C | C-6 | 受检集合：consulted/adopted/excluded/conflict_evidence 分类完整可复算 | PASS | 双方言：受检集合含 DRAFT(excluded)/无关节拍(note)/全部 adopted；摘要可复算；证据行覆盖 4 指标 × 受检事实数 |
| C | C-7 | 评价身份：gaps / evaluationAt / 受检集合 / 窗口 任一变化 → identity 变化（W5-24 / W5-32） | PASS | 双方言：受检集合（W4 inputDigest 不变但 W5 identity 变）、evaluationAt、gaps、班次、策略内容均正确进入评价身份 |
| D | C-8 | 同身份同结果 → 幂等（revision 不推进、不重复证据、不重复成功审计） | PASS | 双方言：同身份同结果重放 → idempotentReplay=true、revision/行/证据/审计均不重复 |
| D | C-9 | 同业务键不同身份 → 追加 revision，历史行不可覆盖 | PASS | 双方言：新身份追加 revision=2（共 8 行），r1 结果摘要不变；latest 取 r2、history 返回两条 |
| D | C-10 | 同身份不同结果 → METRIC_IDENTITY_RESULT_MISMATCH 拒绝（不覆盖、不新增） | PASS | 双方言：同 identity + 不同 result → METRIC_IDENTITY_RESULT_MISMATCH，零新增、不覆盖既有行 |
| D | C-11 | 审计失败 → 评价与证据全量回滚；并发同一身份只写一份 | PASS | 双方言：审计失败 → 评价/证据/审计全回滚且可重试；PG 双连接并发同身份 → 同一 evaluationId、4 行、1 审计 |
| E | C-12 | 权限：未认证/越权拒绝；只读查询需 fact.read | PASS | 双方言：缺/错 token、reader 写评价均拒绝且零落库；查询需认证，未评价返回 METRIC_EVALUATION_NOT_FOUND |
| E | C-13 | HTTP 能力：评价 201 / 重放 200 / 不足 422 / 未评价 404 / 参数 400 | PASS | HTTP：能力清单 10 项；未评价 404、缺 evaluationAt 400、伪造 value 400、评价 201、重放 200 语义（meta 标记）、latest/history 200、输入不足 422 + 四态 readiness/原因 |
| F | C-14 | 边界：W4 公式未改；不读 P009 候选做产量；legacy 不升级；HTTP 层零算法 | PASS | 源码级：调用 W4 evaluateOee()、零公式复制、零 count_candidate 引用；HTTP 层零算法/零直接写表；legacy count_record 不进入正式产量 |
