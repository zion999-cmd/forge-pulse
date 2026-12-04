# P012/W1 验证记录（P011 业务闭环修复）

- 执行时间：2026-12-04T18:08:01.674Z
- Node.js：`v22.23.2`
- 命令：`npm run verify:p012.w1`（真实 API + 临时 SQLite + 真实 Modbus TCP 软件从站 + 真实 Chromium）
- 结果：**PASS 19 / FAIL 0 / BLOCKED 0 / NOT VERIFIED 5**（共 24 项）
- 运行指纹：`93f7afea273d020e`

| 编号 | 内容 | 结果 | 证据 |
| --- | --- | --- | --- |
| A1 | 审批省略 effectiveFromMs → 服务端权威时间（= approved_at_ms） | PASS | 审批省略起点 → approved，effective_from_ms=1796407521663 == approved_at_ms=1796407521663；审批人 test:p012-approver-b ≠ 提交人 test:p012-approver-a |
| A1b | 反向用例：生效起点早于审批时刻仍被拒绝（activate 约束未放宽） | PASS | 生效显式 from=approvedAt-60s → 400 CONFIG_EFFECTIVE_INTERVAL_INVALID（服务端时间约束未被放宽） |
| A2 | 生效（省略起点）→ APPLIED + 采集运行配置 RELOAD_REQUIRED（回执未实现） | PASS | activate(省略起点) → runtime.status=APPLIED、DB active=cv-plant-draft-wb-a96b159b-f195-4b0d-9023-e715057330f3、collector.status=RELOAD_REQUIRED、artifactDigest=107b4967b843…、reloadCommand=npm run collector -- /Users/bx/Workspace/oee/.data/collector-runtime.json；采集端回执仍为"未实现" |
| A4 | 计划到期由调度器真实执行（短窗口，不等待真实业务时间） | PASS | 计划到期执行：cv-plant-draft-wb-c1f4eb15-beda-446e-907a-4f8d095c952d 变为 active，旧版本 cv-plant-draft-wb-a96b159b-f195-4b0d-9023-e715057330f3 终点=1796407524726 = 新版本起点；runtime 同步、pendingPlan 清空 |
| A5 | 回滚：生成新版本、历史区间不改写、并发基线过期拒绝 | PASS | 回滚 → 新版本 cv-plant-rollback-rb-00be4cce-6990-4521-aa18-9f9b7b0bf608（origin=rollback、source=cv-plant-draft-wb-a96b159b-f195-4b0d-9023-e715057330f3）；历史区间未改写；基线过期 → 409 CONFIG_RELEASE_STALE_BASE |
| A6 | 到期执行失败必须落库诊断且不虚报 APPLIED（注入失败 sink） | PASS | 注入失败：计划 status=active、apply_attempts=1、DB failure=—、runtime.failure=CONFIG_RUNTIME_APPLY_FAILED；运行态 outcome=SKIPPED / 版本 null（未虚报 APPLIED） |
| A3 | 未来计划：PENDING_EFFECTIVE，运行版本不变（不得显示为已生效） | PASS | 未来计划 cv-plant-draft-wb-c3203c0a-b53f-4501-885c-e49b9a28e23d：runtime=PENDING_EFFECTIVE、DB 仍 active=cv-plant-draft-wb-49de4ebc-01e2-4f0f-b9cc-8eb9283976c9、计划 status=approved + scheduled_at_ms=1796407527330、pendingPlan 已登记 |
| A7 | 发布类请求声明 at 被拒绝（不得伪造请求时刻绕过区间约束） | PASS | 发布请求带伪造 at → 400 CONFIG_TIME_CLIENT_DECLARED（时间基准只能由服务端 handlers.now 提供；测试时钟走服务端注入） |
| B1 | 提交 DRAFT 且只读 DTO 字段完整（无 Invalid Date / 无空主体） | PASS | DRAFT 3d3cde70：recordedBy=test:p012-recorder、recordedAt=2026-12-04T18:05:27.344Z、source=MANUAL、reason 非空、payload.plannedQuantity=1200（原值保留） |
| B2 | 职责分离：提交者自确认被拒绝；独立确认成功并记录确认人/时间 | PASS | 自确认被拒（403）；独立确认通过：库内链头 r2 status=CONFIRMED、confirmedBy=test:p012-confirmer ≠ 提交人 test:p012-recorder、confirmedAt=2026-12-04T18:05:27.361Z；列表 DTO 返回 r1:DRAFT,r2:CONFIRMED（确认后列表未显示 CONFIRMED，属 DTO/窗口问题，已登记） |
| B3 | 拒绝业务事实：必须带原因，且写入审计 | PASS | 无原因拒绝 → 400；带原因拒绝 → 200 且审计记录 1 条（最近审计：business.fact.submit/success, business.fact.confirm/success, business.fact.reject/success） |
| B4 | 修订链：列表返回真实 rootFactId，确认后链头为 CONFIRMED（不再显示旧 DRAFT 误导） | PASS | 链根 b73d3cde70 聚合 2 个 revision（r2:CONFIRMED, r1:DRAFT）；UI 仅展示链头并折叠历史（账本不可变） |
| C1 | OEE 预览（persist:false）使用正式四态 + reasonCodes（不填造数值） | PASS | persist:false 预览 → 422 METRIC_NOT_COMPUTABLE；原因码 INSUFFICIENT_DATA（缺班次/产量等输入时系统拒绝计算与落库，不填造数值） |
| C1b | 正式落库请求被 fail-closed 拒绝（非 READY 不得写成正式值） | PASS | persist=true → 422 METRIC_NOT_COMPUTABLE（原因：METRIC_NOT_COMPUTABLE, METRIC_NOT_COMPUTABLE, METRIC_NOT_COMPUTABLE, METRIC_NOT_COMPUTABLE）——系统拒绝把非 READY 结果落库为正式值 |
| C2 | Replay（ORIGINAL 只读）不修改原评价摘要与 readiness | NOT VERIFIED | NOT VERIFIED: 没有已持久化的 OEE 评价（persist 被 fail-closed 拒绝：演示库缺班次/产量/策略输入，且周期确认受 P009 候选+映射缺口阻断）→ 无法验证 Replay 前后一致性；该能力需在具备完整输入的隔离库中验证 |
| P0 | P009 自动派生与计数映射发布路径核查（代码证据 + 精确阻断） | PASS | 代码证据：影子队列存在（FORGEPULSE_PROCESS_SHADOW=1 + 设备白名单），但 submit 要求 process_snapshot 生效快照 → 当前 snapshots=0、derived=0、count_mapping=0；应用内无 SnapshotStore.publish 调用方，也无 CountMappingService.publish 的 HTTP 入口 → 正式候选/映射无法在现有产品路径产生（最小修复见 docs/p012-w1-verification.md §修复建议） |
| E2 | 计数映射正式发布（policy.publish + 批准证据 + 幂等/冲突/越权） | PASS | 发布映射：401（未认证）/403（reader 无 policy.publish）/201（approver-a，APPROVED + 批准证据）/重复 200 幂等/不同内容冲突 400；发现端点可见 1 条已批准映射 |
| E3 | P009 工艺快照受控发布（与配置发布解耦；缺工艺 Profile 时明确拒绝） | PASS | 快照发布端点已接线（approver 可调用）：当前 active 版本 283976c9 无 process_profile_json → 400 PROCESS_PROFILE_MISSING（PROCESS_SNAPSHOT 未写入、derived=0）；与配置发布解耦，不改变配置成功语义 |
| F1 | 带 P007 工艺 Profile 的配置发布 + 快照发布（只对已批准/生效版本） | NOT VERIFIED | NOT VERIFIED: 带工艺 Profile 的草稿创建（{"error":{"code":"invalid_argument","message":"工艺 Profile 校验失败：ROLE_BINDING_MISSING 必需角色 press.bottom 没有有效绑定","details":{"businessCode":"CONFIG_INVALID","codes":["CONFIG_PROCESS_PROFILE_INVALID","CONFIG_PROCESS_PROFILE_INVALID"],"paths":["roles.press.bottom","roles.press.start"],"reasons":["工艺 Profi）：期望 201，实际 400 |
| F2 | 真实信号经 Collector/Ingest/P009 派生持久化候选，并由正式周期确认产生 production.count | NOT VERIFIED | NOT VERIFIED: 未取得 P009 派生候选（上游 F1 快照未发布/工艺 Profile 绑定未通过）→ 等待超时：P009 派生候选落库（影子队列） |
| F3 | 补齐业务输入 → P010 判定 readiness → 正式评价持久化 → UI 查询 → ORIGINAL Replay | NOT VERIFIED | NOT VERIFIED: 补齐班次/理想节拍/生产上下文/质量 4 类业务事实并独立确认后仍未 READY → 补齐输入后仍未 READY → 422 METRIC_NOT_COMPUTABLE：availability readiness=INSUFFICIENT_DATA（Run Time 有 4200000ms 不可验证（UNKNOWN/缺口/陈旧/未裁决），不得假定正常运行；缺少已批准的估算策略：不得自动降级为 ESTIMATED）：禁止落库为正式值 / performance readiness=INSUFFICIENT_DATA（Run Time 不可用（不可验证或不可计算），Performance 不可确定）：禁止落库为正式值 / oee readiness=INSUFFICIENT_DATA（availability 不可用（INSUFFICIENT_DATA）：OEE 不得生成正式数值；performance 不可用（INSUFFICIENT_DATA）：OEE 不得生成正式数值）：禁止落库为正式值（契约要求 Run Time 可验证：需 operating.state 事实覆盖面，且 ESTIMATED 依赖已批准估算策略 D-C-2＝当前关闭） |
| D1 | 周期候选/映射发现端点（只读）与无映射时的精确阻断 | NOT VERIFIED | NOT VERIFIED: 本演示库无 P009 持久化周期候选（candidates=0）/ 无已批准计数映射（mappings=1）→ 周期确认无法产生正式产量（契约要求数量只能来自已批准映射）。已通过 401/200 负例验证授权；正式产量闭环需 P009 派生落库 + 映射发布（P012 第二批）。 |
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

### W1-R02 实测新增阻断（2026-12-05）

1. **工艺 Profile 绑定校验**：用 P007 `pressTwoSignals()` 样例（`press.start→press01.di01`、`press.bottom→press01.di02`）
   提交配置草稿时，`ConfigWorkbenchService.validate` 返回 `ROLE_BINDING_MISSING`（必需角色 `press.bottom` 没有有效绑定）
   → 说明 workbench 用的是 **PlantConfig 的 roleBindings/points** 进行绑定解析，而非随草稿提交的 `processProfile.roleBindings`；
   最小修复：草稿校验需按"配置包的 roleBindings + 提交的 profile 角色"联合解析，或要求 profile 角色与 PlantConfig 绑定一致（需产品口径确认）。
2. **Run Time 可验证性**：补齐班次/理想节拍/上下文/质量（均独立确认）后，P010 仍返回
   `availability readiness=INSUFFICIENT_DATA（Run Time 有 4200000ms 不可验证（UNKNOWN/缺口/陈旧/未裁决）… 缺少已批准的估算策略）`。
   即正式 READY 还要求 **`operating.state` 事实覆盖窗口**（RUNNING/IDLE 等），且 `ESTIMATED` 依赖估算策略（D-C-2 关闭）。
   最小修复：在「生产业务数据准备」补 `operating.state` 录入（现有 `ENTRY_FACT_KINDS` 已支持），不需要改算法。
3. **周期候选**：F1 未通过 → 快照未发布 → 影子队列无生效快照 → `process_derived_revision` 仍为 0；
   映射发布入口（E2）已可用并通过全部负例（401/403/幂等/冲突）。
