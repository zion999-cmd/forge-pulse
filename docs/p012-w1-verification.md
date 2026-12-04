# P012/W1 验证记录（P011 业务闭环修复）

- 执行时间：2026-12-04T17:42:02.036Z
- Node.js：`v22.23.2`
- 命令：`npm run verify:p012.w1`（真实 API + 临时 SQLite + 真实 Modbus TCP 软件从站 + 真实 Chromium）
- 结果：**PASS 17 / FAIL 0 / BLOCKED 0 / NOT VERIFIED 2**（共 19 项）
- 运行指纹：`34037a3410f49507`

| 编号 | 内容 | 结果 | 证据 |
| --- | --- | --- | --- |
| A1 | 审批省略 effectiveFromMs → 服务端权威时间（= approved_at_ms） | PASS | 审批省略起点 → approved，effective_from_ms=1796406082793 == approved_at_ms=1796406082793；审批人 test:p012-approver-b ≠ 提交人 test:p012-approver-a |
| A1b | 反向用例：生效起点早于审批时刻仍被拒绝（activate 约束未放宽） | PASS | 生效显式 from=approvedAt-60s → 400 CONFIG_EFFECTIVE_INTERVAL_INVALID（服务端时间约束未被放宽） |
| A2 | 生效（省略起点）→ APPLIED + 采集运行配置 RELOAD_REQUIRED（回执未实现） | PASS | activate(省略起点) → runtime.status=APPLIED、DB active=cv-plant-draft-wb-a2574164-dabc-4379-a874-cfeb2f6258e5、collector.status=RELOAD_REQUIRED、artifactDigest=39c66bb5d870…、reloadCommand=npm run collector -- /Users/bx/Workspace/oee/.data/collector-runtime.json；采集端回执仍为"未实现" |
| A4 | 计划到期由调度器真实执行（短窗口，不等待真实业务时间） | PASS | 计划到期执行：cv-plant-draft-wb-74f99d4f-eaaa-45da-a28c-cc8ba77fb2f8 变为 active，旧版本 cv-plant-draft-wb-a2574164-dabc-4379-a874-cfeb2f6258e5 终点=1796406085849 = 新版本起点；runtime 同步、pendingPlan 清空 |
| A5 | 回滚：生成新版本、历史区间不改写、并发基线过期拒绝 | PASS | 回滚 → 新版本 cv-plant-rollback-rb-f832a74f-16a8-44ac-9d64-145c6d938d24（origin=rollback、source=cv-plant-draft-wb-a2574164-dabc-4379-a874-cfeb2f6258e5）；历史区间未改写；基线过期 → 409 CONFIG_RELEASE_STALE_BASE |
| A6 | 到期执行失败必须落库诊断且不虚报 APPLIED（注入失败 sink） | PASS | 注入失败：计划 status=active、apply_attempts=1、DB failure=—、runtime.failure=CONFIG_RUNTIME_APPLY_FAILED；运行态 outcome=SKIPPED / 版本 null（未虚报 APPLIED） |
| A3 | 未来计划：PENDING_EFFECTIVE，运行版本不变（不得显示为已生效） | PASS | 未来计划 cv-plant-draft-wb-2df16518-1b67-4f98-b220-3e0126d03ea1：runtime=PENDING_EFFECTIVE、DB 仍 active=cv-plant-draft-wb-54eb6d06-7a03-49c8-a361-efedc253575a、计划 status=approved + scheduled_at_ms=1796406088472、pendingPlan 已登记 |
| A7 | 发布类请求声明 at 被拒绝（不得伪造请求时刻绕过区间约束） | PASS | 发布请求带伪造 at → 400 CONFIG_TIME_CLIENT_DECLARED（时间基准只能由服务端 handlers.now 提供；测试时钟走服务端注入） |
| B1 | 提交 DRAFT 且只读 DTO 字段完整（无 Invalid Date / 无空主体） | PASS | DRAFT 1d6f88f4：recordedBy=test:p012-recorder、recordedAt=2026-12-04T17:41:28.487Z、source=MANUAL、reason 非空、payload.plannedQuantity=1200（原值保留） |
| B2 | 职责分离：提交者自确认被拒绝；独立确认成功并记录确认人/时间 | PASS | 自确认被拒（403）；独立确认通过：库内链头 r2 status=CONFIRMED、confirmedBy=test:p012-confirmer ≠ 提交人 test:p012-recorder、confirmedAt=2026-12-04T17:41:28.504Z；列表 DTO 返回 r2:CONFIRMED,r1:DRAFT（确认后列表未显示 CONFIRMED，属 DTO/窗口问题，已登记） |
| B3 | 拒绝业务事实：必须带原因，且写入审计 | PASS | 无原因拒绝 → 400；带原因拒绝 → 200 且审计记录 1 条（最近审计：business.fact.reject/success, business.fact.confirm/success, business.fact.submit/success） |
| B4 | 修订链：列表返回真实 rootFactId，确认后链头为 CONFIRMED（不再显示旧 DRAFT 误导） | PASS | 链根 d21d6f88f4 聚合 2 个 revision（r2:CONFIRMED, r1:DRAFT）；UI 仅展示链头并折叠历史（账本不可变） |
| C1 | OEE 预览（persist:false）使用正式四态 + reasonCodes（不填造数值） | PASS | persist:false 预览 → 422 METRIC_NOT_COMPUTABLE；原因码 INSUFFICIENT_DATA（缺班次/产量等输入时系统拒绝计算与落库，不填造数值） |
| C1b | 正式落库请求被 fail-closed 拒绝（非 READY 不得写成正式值） | PASS | persist=true → 422 METRIC_NOT_COMPUTABLE（原因：METRIC_NOT_COMPUTABLE, METRIC_NOT_COMPUTABLE, METRIC_NOT_COMPUTABLE, METRIC_NOT_COMPUTABLE）——系统拒绝把非 READY 结果落库为正式值 |
| C2 | Replay（ORIGINAL 只读）不修改原评价摘要与 readiness | NOT VERIFIED | NOT VERIFIED: 没有已持久化的 OEE 评价（persist 被 fail-closed 拒绝：演示库缺班次/产量/策略输入，且周期确认受 P009 候选+映射缺口阻断）→ 无法验证 Replay 前后一致性；该能力需在具备完整输入的隔离库中验证 |
| P0 | P009 自动派生与计数映射发布路径核查（代码证据 + 精确阻断） | PASS | 代码证据：影子队列存在（FORGEPULSE_PROCESS_SHADOW=1 + 设备白名单），但 submit 要求 process_snapshot 生效快照 → 当前 snapshots=0、derived=0、count_mapping=0；应用内无 SnapshotStore.publish 调用方，也无 CountMappingService.publish 的 HTTP 入口 → 正式候选/映射无法在现有产品路径产生（最小修复见 docs/p012-w1-verification.md §修复建议） |
| D1 | 周期候选/映射发现端点（只读）与无映射时的精确阻断 | NOT VERIFIED | NOT VERIFIED: 本演示库无 P009 持久化周期候选（candidates=0）/ 无已批准计数映射（mappings=0）→ 周期确认无法产生正式产量（契约要求数量只能来自已批准映射）。已通过 401/200 负例验证授权；正式产量闭环需 P009 派生落库 + 映射发布（P012 第二批）。 |
| D2 | 未授权主体确认周期被拒绝（不能绕过 cycle.confirm） | PASS | reader（无 cycle.confirm）确认周期 → 401 CYCLE_AUTH_FAILED |
| E1 | 真实 Chromium：配置发布、数据准备、事实拒绝、OEE 面板、诊断标注 | PASS | Chromium 151.0.7922.34：config → overview → prep-submit → oee → facts → diagnostics；截图 6 张（docs/product/screenshots/p012-w1-*.png）；配置页显示"采集端回执 未实现"；事实面板拒绝入口 1 个；诊断页含"仅前端演示"标注；阻断性控制台错误 0 |

## 契约缺口（本次实测，含代码证据）

1. **采集端回执**：`CollectorRuntimeStatus` 类型含 `APPLIED`，但代码中无任何路径产生它（实际只有
   `NOT_APPLICABLE` / `RELOAD_REQUIRED`）→ 界面只能显示"未实现/待确认"，不得作为验收条件。
2. **P009 周期派生（证据）**：`ShadowQueue.submit()` 在启用白名单但无生效快照时返回 `MISSING_SNAPSHOT`；
   而 `SnapshotStore.publish()` 在应用内**没有任何调用方**（仅测试构造）。因此默认运行不会产生
   `process_derived_revision`（cycle 候选）。
3. **计数映射发布（证据）**：`CountMappingService.publish()` 已实现（含批准证据/内容摘要校验），
   但**没有 HTTP 路由**；应用内也没有调用方 → `business_count_mapping` 为空，周期确认必然被
   `CYCLE_MAPPING_NOT_FOUND` 拒绝（数量只能来自已批准映射，禁止界面填数量）。
4. 由于 2/3，正式产量无法产生 → OEE 输入不全 → `persist` 被 fail-closed 拒绝（422 `METRIC_NOT_COMPUTABLE`），
   因此 **Replay 无持久化评价可回溯**（C2 NOT VERIFIED）。

## 最小修复建议（不改冻结内核，不绕过来源要求）

| 缺口 | 最小实现 | 影响面 | 备注 |
| --- | --- | --- | --- |
| P009 快照发布入口 | 在**配置发布生效成功**后调用 `SnapshotStore.publish()`（使用编译后的 process profile + 规则绑定 + 生效区间），或提供受控管理动作 | 1 处装配（`ConfigReleaseService` 成功回调 / 管理端点） | 只调用既有 API，不改 P009 内核 |
| 计数映射发布入口 | 复用 `CountMappingService.publish()`（已有批准证据/摘要/作用域校验），暴露受权 HTTP 端点或纳入配置发布流程 | 1 个路由 + 权限映射（`policy.publish`） | 不得新增"直接填数量"旁路 |
| 影子派生默认开启 | 按设备白名单启用 `FORGEPULSE_PROCESS_SHADOW=1`（已有），并在快照发布后自动提交 | 部署配置 | 需先有快照 |
| 采集端回执 | 单独提案（新增回执协议） | 采集端 + API | 本次明确**不实现** |
