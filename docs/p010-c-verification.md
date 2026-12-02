# P010 W5-C 验证记录（OEE 正式评价闭环）

- 执行时间：2026-12-02T08:09:49.734Z
- 命令：`npm run verify:p010.c`
- 结果：**17/17 通过，0 失败**
- 范围：`server/src/business/metricEvaluation.ts`（`MetricEvaluationService` + `buildEvaluatedFactSet()` + `buildEvaluationIdentity()`）、`server/src/business/evaluationInputs.ts`（**R01**：策略/班次/缺口的权威来源加载与核验）、`server/src/api/business.ts`（OEE 三项能力，仅接受引用）、`server/src/api/index.ts`（生产装配）
- 数据库：PG `forgepulse_test`（隔离 schema `c_iso_15ac0c`，结束销毁）+ 临时 SQLite；**未触碰生产库/共享 public**；**无新增迁移**（013 的 `metric_evaluation`/`metric_evaluation_evidence` 已满足冻结契约）
- 入口护栏：只读探测 current_database() → 严格 `forgepulse_test` → 才建 schema/迁移（探测 1、建 schema 1、迁移 2）

## W5-C-R01 输入可信性（权威来源）

| 输入 | 权威来源 | 核验 |
| --- | --- | --- |
| 冲突裁决策略 | `business_policy` | APPROVED + 批准人/时间 + 内容摘要重算 + 设备适用范围 |
| 标准节拍批准策略 | `business_approval_policy` | 同上 |
| 班次 | B2 事实账本 `shift.occurrence` | CONFIRMED 且未被取代、payload 绝对时间、确定性排序 |
| 采集缺口 | `data_gap` | 窗口裁剪 + reason 白名单 |
| 估算策略 | **无持久化来源** | fail-closed：请求估算 → `METRIC_INPUT_SOURCE_UNAVAILABLE`（正式 `ESTIMATED` 不可达） |

> HTTP 请求体只接受 `policyRefs.{state,downtime,context,cycle,approval}` = `{policyId, version}`；
> `policies`/`estimationPolicy`/`occurrences`/`gaps` 及策略内容字段一律 400。

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | C-1 | 完整输入 → A/P/Q/OEE 全 READY 并落库（1 评价 = 4 行 + 证据 + 审计） | PASS | 双方言：4 指标 READY 且数值非空；落库 4 行 + 证据 + 1 成功审计（含 identity/factSet/snapshot 摘要与 replay 输入） |
| A | C-2 | 输入不足 → INSUFFICIENT_DATA + 原因，且零落库零成功审计 | PASS | 双方言：缺产量/质量 → INSUFFICIENT_DATA + reasonCodes/reasons/missingInputs，value=null，零落库零成功审计，受检集合仍可解释 |
| A | C-3 | 冲突输入 → 保留冲突证据，不伪造数值 | PASS | 双方言：互斥上下文 → 非 READY + 冲突双方进入受检集合（conflict_evidence/excluded），零落库、无数值伪造 |
| A | C-4 | ESTIMATED 语义：正式路径无估算策略权威来源 → 请求估算被拒（不伪造 ESTIMATED） | PASS | 双方言：无状态且未请求估算 → INSUFFICIENT_DATA/INVALID；请求估算 → METRIC_INPUT_SOURCE_UNAVAILABLE（正式路径无估算策略来源），零落库 |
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
| G | C-15 | 伪造 APPROVED 策略：未批准/缺批准人/内容被改写/设备不适用一律拒绝 | PASS | 双方言：DRAFT/内容改写/设备不适用/不存在策略均 METRIC_POLICY_REJECTED；真实 data_gap 缺口不可被请求抹除；非法班次事实 METRIC_SHIFT_FACT_INVALID；全部零落库 |
| G | C-16 | HTTP 层拒绝客户端声明策略内容/估算/班次/缺口（只接受引用） | PASS | HTTP：policies/estimationPolicy/occurrences/gaps 及策略内容字段一律 400；requestEstimation → 503 METRIC_INPUT_SOURCE_UNAVAILABLE；仅引用可 201 |
| G | C-17 | 审计与持久化只记录权威解析后的输入（不含客户端声明） | PASS | 双方言：replay_input_json 只包含权威解析后的输入（批准策略含持久化批准人/状态/bindings；班次为事实投影；缺口来自 data_gap；估算策略为 null） |
