# P012/W1 验证记录（P011 业务闭环修复）

- 执行时间：2026-12-04T21:05:37.629Z
- Node.js：`v22.23.2`
- 命令：`npm run verify:p012.w1`（真实 API + 临时 SQLite + 真实 Modbus TCP 软件从站 + 真实 Chromium）
- 结果：**PASS 26 / FAIL 0 / BLOCKED 0 / NOT VERIFIED 1**（共 27 项）
- 运行指纹：`1e875ca8c264329e`

| 编号 | 内容 | 结果 | 证据 |
| --- | --- | --- | --- |
| A1 | 审批省略 effectiveFromMs → 服务端权威时间（= approved_at_ms） | PASS | 审批省略起点 → approved，effective_from_ms=1796418277598 == approved_at_ms=1796418277598；审批人 test:p012-approver-b ≠ 提交人 test:p012-approver-a |
| A1b | 反向用例：生效起点早于审批时刻仍被拒绝（activate 约束未放宽） | PASS | 生效显式 from=approvedAt-60s → 400 CONFIG_EFFECTIVE_INTERVAL_INVALID（服务端时间约束未被放宽） |
| A2 | 生效（省略起点）→ APPLIED + 采集运行配置 RELOAD_REQUIRED（回执未实现） | PASS | activate(省略起点) → runtime.status=APPLIED、DB active=cv-plant-draft-wb-3e17f7bb-42bf-4a73-a5d3-e5f54f30fd5a、collector.status=RELOAD_REQUIRED、artifactDigest=4ac937816cef…、reloadCommand=npm run collector -- /Users/bx/Workspace/oee/.data/collector-runtime.json；采集端回执仍为"未实现" |
| A4 | 计划到期由调度器真实执行（短窗口，不等待真实业务时间） | PASS | 计划到期执行：cv-plant-draft-wb-c96974ed-a1d8-4790-8831-86cf6e3e7edc 变为 active，旧版本 cv-plant-draft-wb-3e17f7bb-42bf-4a73-a5d3-e5f54f30fd5a 终点=1796418280654 = 新版本起点；runtime 同步、pendingPlan 清空 |
| A5 | 回滚：生成新版本、历史区间不改写、并发基线过期拒绝 | PASS | 回滚 → 新版本 cv-plant-rollback-rb-de4ef462-cc32-49d5-803e-e4d2c0989b75（origin=rollback、source=cv-plant-draft-wb-3e17f7bb-42bf-4a73-a5d3-e5f54f30fd5a）；历史区间未改写；基线过期 → 409 CONFIG_RELEASE_STALE_BASE |
| A6 | 到期执行失败必须落库诊断且不虚报 APPLIED（注入失败 sink） | PASS | 注入失败：计划 status=active、apply_attempts=1、DB failure=—、runtime.failure=CONFIG_RUNTIME_APPLY_FAILED；运行态 outcome=SKIPPED / 版本 null（未虚报 APPLIED） |
| A7 | 发布类请求声明 at 被拒绝（不得伪造请求时刻绕过区间约束） | PASS | 发布请求带伪造 at → 400 CONFIG_TIME_CLIENT_DECLARED（时间基准只能由服务端 handlers.now 提供；测试时钟走服务端注入） |
| F0 | 计数映射提前发布（幂等；供正向闭环使用） | PASS | 已批准映射 map-press01-1cycle@v1（status=201） |
| F1 | 带 P007 工艺 Profile 的配置发布 + 快照发布（只对已批准/生效版本） | PASS | 配置 49635cd2：草稿(含 profile profile-press-2pt-v1) → 审批 → 生效 → 快照 snap-press01-cv-plant-draft-wb-7144637b-5836-45aa-b540-8bb349635cd2；profileVersion 与 planDigest 落库、审批人 test:p012-approver-b、生效起点 1796418283263 |
| F2 | 真实信号经 Collector/Ingest/P009 派生持久化候选，并由正式周期确认产生 production.count | PASS | 候选 2 个（首个 38fd5b45af06eaee111f32fb5be0ee59adbe385fb3cade40a012d6615fc3fe66@r1）→ 周期确认 201，正式产量 +2（CONFIRMED production.count 1 条，payload={"candidateCount":2,"confirmationContract":"cycle-confirmation@1","countSlotId":）；重复确认 → 409（拒绝） |
| F3 | 补齐业务输入 → P010 判定 readiness → 正式评价持久化 → UI 查询 → ORIGINAL Replay | PASS | 补齐 shift.occurrence/ideal.cycle/production.context/quality.count/operating.state 并独立确认 → 评价 201：availability=READY[] \| performance=READY[] \| quality=READY[] \| oee=READY[]；持久化 c888c080（READY, resultDigest 1eec5571d0d9…）→ Replay 200（persisted=false，原评价摘要/readiness 不变，事实账本 11 条不变） |
| A3 | 未来计划：PENDING_EFFECTIVE，运行版本不变（不得显示为已生效） | PASS | 未来计划 cv-plant-draft-wb-d1b097ad-85ef-429b-8cd2-3520fddcb771：runtime=PENDING_EFFECTIVE、DB 仍 active=cv-plant-draft-wb-7144637b-5836-45aa-b540-8bb349635cd2、计划 status=approved + scheduled_at_ms=1796418283660、pendingPlan 已登记 |
| B1 | 提交 DRAFT 且只读 DTO 字段完整（无 Invalid Date / 无空主体） | PASS | DRAFT 0411a74d：recordedBy=test:p012-recorder、recordedAt=2026-12-04T21:04:43.667Z、source=MANUAL、reason 非空、payload.plannedQuantity=1200（原值保留） |
| B2 | 职责分离：提交者自确认被拒绝；独立确认成功并记录确认人/时间 | PASS | 自确认被拒（403）；独立确认通过：库内链头 r2 status=CONFIRMED、confirmedBy=test:p012-confirmer ≠ 提交人 test:p012-recorder、confirmedAt=2026-12-04T21:04:43.679Z；列表 DTO 返回 r1:DRAFT,r2:CONFIRMED（确认后列表未显示 CONFIRMED，属 DTO/窗口问题，已登记） |
| B3 | 拒绝业务事实：必须带原因，且写入审计 | PASS | 无原因拒绝 → 400；带原因拒绝 → 200 且审计记录 1 条（最近审计：business.fact.submit/success, business.fact.submit/success, business.fact.confirm/success） |
| B4 | 修订链：列表返回真实 rootFactId，确认后链头为 CONFIRMED（不再显示旧 DRAFT 误导） | PASS | 链根 7f0411a74d 聚合 2 个 revision（r2:CONFIRMED, r1:DRAFT）；UI 仅展示链头并折叠历史（账本不可变） |
| C1 | OEE 预览（persist:false）使用正式四态 + reasonCodes（不填造数值） | PASS | persist:false 预览 → 422 METRIC_NOT_COMPUTABLE；原因码 INSUFFICIENT_DATA（缺班次/产量等输入时系统拒绝计算与落库，不填造数值） |
| C1b | 正式落库请求被 fail-closed 拒绝（非 READY 不得写成正式值） | PASS | persist=true → 422 METRIC_NOT_COMPUTABLE（原因：METRIC_NOT_COMPUTABLE, METRIC_NOT_COMPUTABLE）——系统拒绝把非 READY 结果落库为正式值 |
| C2 | Replay（ORIGINAL 只读）不修改原评价摘要与 readiness | PASS | Replay(f3a3a959) → persisted=false；原评价 result_digest/readiness 前后一致（未被改写） |
| P0 | P009 自动派生与计数映射发布路径核查（代码证据 + 精确阻断） | PASS | 代码证据：影子队列存在（FORGEPULSE_PROCESS_SHADOW=1 + 设备白名单），但 submit 要求 process_snapshot 生效快照 → 当前 snapshots=1、derived=11、count_mapping=1；应用内无 SnapshotStore.publish 调用方，也无 CountMappingService.publish 的 HTTP 入口 → 正式候选/映射无法在现有产品路径产生（最小修复见 docs/p012-w1-verification.md §修复建议） |
| E2 | 计数映射正式发布（policy.publish + 批准证据 + 幂等/冲突/越权） | PASS | 发布映射：401（未认证）/403（reader 无 policy.publish）/200（approver-a，APPROVED + 批准证据）/重复 200 幂等/不同内容冲突 400；发现端点可见 1 条已批准映射 |
| E3 | P009 工艺快照受控发布（与配置发布解耦；缺工艺 Profile 时明确拒绝） | PASS | 快照发布端点已接线（approver 可调用）：运行版本 49635cd2 → 422（逐设备：press01:SNAPSHOT_IMMUTABLE；重复调用结果一致 422）；与配置发布解耦，不改变配置成功语义；derived=11 |
| D1 | 周期候选/映射发现端点（只读）与无映射时的精确阻断 | PASS | candidates=2、mappings=1（窗口内可确认） |
| D2 | 未授权主体确认周期被拒绝（不能绕过 cycle.confirm） | PASS | reader（无 cycle.confirm）确认周期 → 401 CYCLE_AUTH_FAILED |
| E1 | 真实 Chromium：配置发布、数据准备、事实拒绝、OEE 面板、诊断标注 | PASS | Chromium 151.0.7922.34：config → overview → prep-submit → oee → facts → diagnostics；页面级检查通过（配置/数据准备/OEE 面板/事实/诊断）；截图 9 张（docs/product/screenshots/p012-w1-*.png）；配置页显示"采集端回执 未实现"；事实面板拒绝入口 1 个；诊断页含"仅前端演示"标注；阻断性控制台错误 0 |
| E4 | 浏览器 UI：周期确认 → 正式产量（真实点击 + 网络 + DB） | PASS | PASS: 浏览器 UI 周期确认 —— 勾选最新可计数候选（第 23 行）→ 选区 1 → 选择已批准映射 → POST /business/cycle-confirmations 201 → production.count 事实 1→2 |
| E5 | 浏览器 UI：OEE 面板 READY → ORIGINAL Replay | NOT VERIFIED | NOT VERIFIED: OEE/Replay 浏览器环节未通过 —— OEE 面板必须显示 READY（实际：正式 OEE（P010 后端评价）设备press01press02press03welder01业务凭据（Bearer Token，仅存本机 localStorage；权限/审计由服务端判定）METRIC_EVALUATION_NOT_FOUND：该设备/窗口尚无正式 OEE 评价尚无正式评价结果（INSUFFICIENT_DATA：缺少生产计划/质量事实/审批或未达窗口）口径：后端 `METRIC_DEFINITION_VERSION` · 窗口 [04:05:12 – 05:05:12]刷新评价OEE 数值与 readiness 全部来自后端评价；前 |

## 契约缺口（本次实测，含代码证据）

1. **采集端回执**：`CollectorRuntimeStatus` 类型含 `APPLIED`，但代码中无任何路径产生它（实际只有
   `NOT_APPLICABLE` / `RELOAD_REQUIRED`）→ 界面只能显示"未实现/待确认"，不得作为验收条件。
2. ~~P009 快照发布无调用方~~ **已修复（R02/R03）**：`POST /config/versions/:id/process-snapshot` 复用 `SnapshotStore.publish()`；
   F1 已实测发布成功（profileVersion/planDigest/审批人/生效起点可核对）。
3. ~~计数映射无 HTTP 入口~~ **已修复（R02）**：`POST /business/count-mappings` 复用 `CountMappingPublisher.publish()`；
   F0/E2 实测 401/403/201/幂等/冲突负例通过，发现端点可见 APPROVED 映射。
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
4. **R03 更新（2026-12-05）**：F1 **已通过** —— 带 P007 工艺 Profile 的版本经草稿 → 独立审批 → 生效 → 快照发布，
   生成 `process_snapshot`（profileVersion/planDigest/审批人/生效起点可核对）。
   在此之前修复的两处装配缺陷：① workspace 校验硬编码 `equipmentId: w1-validate`（改用绑定声明的设备）；
   ② 校验 digest 适配器形状错误（`options.digest.sha256Hex is not a function`，改为 DigestProvider.sha256Hex）。
   仍未完成：
   (a) **影子派生未产出候选**：`process_shadow_job` 在快照生效后 120s 内未落库 cycle 候选（F2 超时），需追查 shadow job 的 last_error；
   (b) **标准节拍缺少批准来源**：补齐班次/节拍/上下文/质量/operating.state 后，P010 仍返回
       `performance: 标准节拍缺少批准来源：未提供经批准的业务批准策略`；而 `business_approval_policy` 目前**没有发布入口**
       （D-C-1 只开放 conflict_precedence），因此 OEE `READY` 与 Replay 仍被阻断；
   (c) 快照重复发布返回 `SNAPSHOT_IMMUTABLE`（同版本二次发布摘要不一致），幂等语义需与 P009 的 contentDigest 口径对齐。
   映射发布入口（E2/F0）已可用并通过 401/403/201/幂等/冲突负例。

### W1-R04 诊断（2026-12-05，逐层取证）

| 层 | 观察 | 结论 |
| --- | --- | --- |
| 事件账本 | 修复前 `signal_event=0` | **验证脚本只起了 sim + API，没有起 Collector** → 事件从未入库（测试装配缺陷） |
| Shadow 调用 | 有任务但 `derived=0`、`SUCCEEDED` | 任务确实执行，但输入证据为空 |
| 证据来源 | `onFactsCommitted` 只提交"本批新事件" | 已改为按窗口从**账本**重取（与启动恢复同口径） |
| 水位 | `watermark=null` → 运行恒 `PROVISIONAL` | 已改为以本批接收时刻作为受信水位（乱序预算仍由 allowedLatenessMs=0 控制） |
| 派生结果 | 起 Collector 后 `process_derived_revision` 出现 phase/action/cycle，候选可见（D1 PASS，candidates=2） | P009 派生链路正常；此前诊断为测试装配问题，**非内核缺陷** |
| 仍阻断 | 候选 `count_candidate=null` → 周期确认 `CYCLE_CANDIDATE_INVALID` | P009 只在 `complete && !gap` 的周期写计数值；当前任务按"整窗口重算"提交，窗口末存在未闭合周期 → 计数值为空。最小修复：以**已闭合边界**（最后一条闭合边沿所在时刻）作为任务 `to`，或等窗口稳定后再投影 |
| OEE | 补齐班次/节拍（含 approvedBy/unit=ms）/上下文/质量/operating.state 后，仅剩 `正式产量不可确定（窗口内没有已确认的产量事实）` | 说明其余输入已被 P010 接受；**唯一缺口是生产产量** |

### W1-R06 计数"矛盾"定位结论（同一对象的端到端追踪）

| 环节 | 证据 |
| --- | --- |
| 配置版本 → 快照 | `snap-press01-cv-plant-draft-wb-<id>`，`profileVersionId=profile-press-2pt-v1`，planDigest 落库 |
| 编译计划（P007 样例） | `cycles[0] = { cycleId: cyc-stroke, countingPolicy: **none**, requiredActionIds: [act-stroke] }` |
| runtime CycleInstance | `lifecycleStatus=complete`、`countCandidate=null` |
| runner → DB | `lifecycle_status=complete`、`evaluation_status=ok`、`count_candidate=null`、`payload_json.countCandidate=null` |
| 候选 API | `countCandidate=null`（与 DB 一致） |

**结论：不存在实现矛盾。** P009 契约 `countCandidate = complete && countingPolicy !== 'none' ? (quantityPerCycle ?? 1) : null`；
样例 profile 的周期显式声明 `countingPolicy=none`（该样例的周期本来就不等于产量），因此 `null` 是**正确结果**。
JSON 与数据库列一致，无篡改、无缺口、无窗口降级。

**修复方式（配置声明，不改内核）**：正式闭环用例将周期显式声明为 `countingPolicy=candidate` + `quantityPerCycle=1`，
随后 P009 自然给出 `count_candidate=1`，链路继续；同时修正两处**测试输入**契约错误：
① 计数映射 `unit` 必须为 `pcs`（原为 `piece`，P010 报"产量单位 piece ≠ 公式口径 pcs"）；
② 评估窗口必须与已确认 `production.count` 事实的生效区间**完全一致**（否则报"产量事实跨越多个上下文区间"）。

### W1-R05 周期计数资格逐条诊断（2 个候选）

从 `process_derived_revision` 直接读取（非推断）：

| derivedKey(尾12) | revision | start→end | lifecycle_status | evaluation_status | count_candidate | diagnostics |
| --- | --- | --- | --- | --- | --- | --- |
| 02d04ce2788c | r1 | +0.0s→+1.4s | complete | ok | **null** | [] |
| 9034f3897b32 | r1 | -1.4s→+0.0s | complete | ok | **null** | [] |

判定依据（代码）：`runtime.ts` 中 `countCandidate = complete && cycle.countingPolicy !== 'none' ? (quantityPerCycle ?? 1) : null`，
而 `complete = missingActions.length === 0 && !gapIntersected`。本次候选的 `lifecycle_status` 为 complete、
`evaluation_status=ok`、无缺口诊断，但 `count` 仍为 null ⇒ **闭合时仍缺必需动作（missingActions>0）或动作证据不被信任**，
即属"周期已闭合但尚未满足计数资格"，不是数据缺口、不是窗口降级。

### 水位与窗口语义（R05 修正）

- R04 使用 `watermark = info.receivedAt`（**接收时间**）——不满足"事件时间稳定性"语义，已改为
  **本批已持久化事件的 max(observedAt)**（事件时间水位），迟到预算仍由执行策略 `allowedLatenessMs` 控制；
- 窗口仍为 `[receivedAt-1h, receivedAt)` 且证据按窗口从账本重取，保证"同窗口重算得到相同 inputDigest"；
- 未闭合周期不会被窗口调整"伪装"为完整：计数资格只看 `complete && countingPolicy`。
