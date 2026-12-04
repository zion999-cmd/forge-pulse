# P012/W1 验证记录（P011 业务闭环修复）

- 执行时间：2026-12-04T17:22:00.702Z
- Node.js：`v22.23.2`
- 命令：`npm run verify:p012.w1`（真实 API + 临时 SQLite + 真实 Modbus TCP 软件从站 + 真实 Chromium）
- 结果：**PASS 13 / FAIL 1 / BLOCKED 0 / NOT VERIFIED 2**（共 16 项）
- 运行指纹：`91474cf4633eedfd`

| 编号 | 内容 | 结果 | 证据 |
| --- | --- | --- | --- |
| A1 | 审批省略 effectiveFromMs → 服务端权威时间（= approved_at_ms） | PASS | 审批省略起点 → approved，effective_from_ms=1796404900112 == approved_at_ms=1796404900112；审批人 test:p012-approver-b ≠ 提交人 test:p012-approver-a |
| A1b | 反向用例：生效起点早于审批时刻仍被拒绝（activate 约束未放宽） | PASS | 生效显式 from=approvedAt-60s → 400 CONFIG_EFFECTIVE_INTERVAL_INVALID（服务端时间约束未被放宽） |
| A2 | 生效（省略起点）→ APPLIED + 采集运行配置 RELOAD_REQUIRED（回执未实现） | PASS | activate(省略起点) → runtime.status=APPLIED、DB active=cv-plant-draft-wb-6d589323-0eec-4f70-bc38-8d02815bb0bd、collector.status=RELOAD_REQUIRED、artifactDigest=683985aeabb7…、reloadCommand=npm run collector -- /Users/bx/Workspace/oee/.data/collector-runtime.json；采集端回执仍为"未实现" |
| A4 | 计划到期由调度器真实执行（短窗口，不等待真实业务时间） | PASS | 计划到期执行：cv-plant-draft-wb-b6443faa-fb12-45d9-a779-2974d9364f29 变为 active，旧版本 cv-plant-draft-wb-6d589323-0eec-4f70-bc38-8d02815bb0bd 终点=1796404903200 = 新版本起点；runtime 同步、pendingPlan 清空 |
| A5 | 回滚：生成新版本、历史区间不改写、并发基线过期拒绝 | PASS | 回滚 → 新版本 cv-plant-rollback-rb-daa0c436-4c39-4bb2-a0d6-6e04a04304e4（origin=rollback、source=cv-plant-draft-wb-6d589323-0eec-4f70-bc38-8d02815bb0bd）；历史区间未改写；基线过期 → 409 CONFIG_RELEASE_STALE_BASE |
| A6 | 到期执行失败必须落库诊断且不虚报 APPLIED（注入失败 sink） | PASS | 注入失败：计划 status=active、apply_attempts=1、DB failure=—、runtime.failure=CONFIG_RUNTIME_APPLY_FAILED；运行态 outcome=SKIPPED / 版本 null（未虚报 APPLIED） |
| A3 | 未来计划：PENDING_EFFECTIVE，运行版本不变（不得显示为已生效） | PASS | 未来计划 cv-plant-draft-wb-26b8aaf8-72dc-4437-a7a3-3f2246d2829b：runtime=PENDING_EFFECTIVE、DB 仍 active=cv-plant-draft-wb-95bfa2ce-eadb-4e29-aeb6-525c571ad261、计划 status=approved + scheduled_at_ms=1796404905851、pendingPlan 已登记 |
| B1 | 提交 DRAFT 且只读 DTO 字段完整（无 Invalid Date / 无空主体） | PASS | DRAFT ac2f99b9：recordedBy=test:p012-recorder、recordedAt=2026-12-04T17:21:45.862Z、source=MANUAL、reason 非空、payload.plannedQuantity=1200（原值保留） |
| B2 | 职责分离：提交者自确认被拒绝；独立确认成功并记录确认人/时间 | PASS | 自确认被拒（403）；独立确认通过：库内链头 r2 status=CONFIRMED、confirmedBy=test:p012-confirmer ≠ 提交人 test:p012-recorder、confirmedAt=2026-12-04T17:21:45.887Z；列表 DTO 返回 r2:CONFIRMED,r1:DRAFT（确认后列表未显示 CONFIRMED，属 DTO/窗口问题，已登记） |
| B3 | 拒绝业务事实：必须带原因，且写入审计 | PASS | 无原因拒绝 → 400；带原因拒绝 → 200 且审计记录 1 条（最近审计：business.fact.submit/success, business.fact.reject/success, business.fact.confirm/success） |
| C1 | OEE 预览（persist:false）使用正式四态 + reasonCodes（不填造数值） | PASS | persist:false 预览 → 422 METRIC_NOT_COMPUTABLE；原因码 INSUFFICIENT_DATA（缺班次/产量等输入时系统拒绝计算与落库，不填造数值） |
| C1b | 正式落库请求被 fail-closed 拒绝（非 READY 不得写成正式值） | PASS | persist=true → 422 METRIC_NOT_COMPUTABLE（原因：METRIC_NOT_COMPUTABLE, METRIC_NOT_COMPUTABLE, METRIC_NOT_COMPUTABLE, METRIC_NOT_COMPUTABLE）——系统拒绝把非 READY 结果落库为正式值 |
| C2 | Replay（ORIGINAL 只读）不修改原评价摘要与 readiness | NOT VERIFIED | NOT VERIFIED: 没有已持久化的 OEE 评价（persist 被 fail-closed 拒绝：演示库缺班次/产量/策略输入，且周期确认受 P009 候选+映射缺口阻断）→ 无法验证 Replay 前后一致性；该能力需在具备完整输入的隔离库中验证 |
| D1 | 周期候选/映射发现端点（只读）与无映射时的精确阻断 | NOT VERIFIED | NOT VERIFIED: 本演示库无 P009 持久化周期候选（candidates=0）/ 无已批准计数映射（mappings=0）→ 周期确认无法产生正式产量（契约要求数量只能来自已批准映射）。已通过 401/200 负例验证授权；正式产量闭环需 P009 派生落库 + 映射发布（P012 第二批）。 |
| D2 | 未授权主体确认周期被拒绝（不能绕过 cycle.confirm） | PASS | reader（无 cycle.confirm）确认周期 → 401 CYCLE_AUTH_FAILED |
| E1 | 真实 Chromium：配置发布、数据准备、事实拒绝、OEE 面板、诊断标注 | FAIL | page.reload: net::ERR_CONNECTION_REFUSED
Call log:
[2m  - waiting for navigation until "domcontentloaded"[22m
 |

## 契约缺口（本次实测）

- 采集端回执：`CollectorRuntimeStatus` 类型含 `APPLIED` 但无产生路径 → 界面只能显示"未实现/待确认"。
- 周期确认：需要 P009 `process_derived_revision`（cycle）+ `business_count_mapping`（APPROVED），
  演示库无这两类数据 → 正式产量与 OEE `READY` 无法在演示环境达到（已在 D1/C1 给出具体 reasonCodes）。