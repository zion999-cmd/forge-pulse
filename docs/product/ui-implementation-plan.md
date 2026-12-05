# UI 分批实施计划（P012/W0 产出，**未开始编码**）

> 前置：本计划需 ChatGPT 技术审查 + 项目负责人确认后方可进入第一批。
> 每条任务都标清性质：**原任务质量闭环（修 P011 缺陷）** / **新产品能力** / **仅规划**。
> 约束：不修改 P007–P010 内核、Collector、事件账本；不放宽服务端审批/时间区间约束。

## 0. 依赖关系（先核实后排序）

```
第一批（P011 缺陷闭环）── 无外部依赖，后端已具备
   │
   ├─▶ 第二批（通用工作台）
   │       ├─ 需要决策 D-1：身份/会话接入方式
   │       ├─ 需要新增只读接口：工厂/产线视图（earss：equipment 已有归属，缺聚合视图）
   │       └─ 结构化配置编辑范围需决策 D-2
   │
   └─▶ 第三批（分析平台）
           ├─ 需要决策 D-3：停机损失/节拍/可靠性/质量/能源的数据口径
           └─ 需要第二批的模块框架与 Copilot 入口
```

**顺序核实结论**：第一批的所有条目都只依赖既有后端契约（`config/*`、`business/*`、`diagnostics/*`），
可以立即开始且不改变架构；第二、三批都含"需后端新增（只读视图）或产品决策"的条目，不应与第一批混在一个提交里。

## 1. 第一批：P011 业务闭环修复（原任务质量闭环，非新功能）

| # | 任务 | 性质 | 依赖后端 | 改动面（预估） | 验收条件（可验证） |
| --- | --- | --- | --- | --- | --- |
| 1.1 | **时间权威化**：审批/生效请求**省略** `effectiveFromMs`，由服务端取 `input.at`（需 1 处最小后端改动：`approve` 的 `effectiveFromMs` 改为可选、缺省 `input.at`）；界面移除所有 `Date.now()` 推算 **✅ 已实施（P012/W1）：服务端 `approve` 的 `effectiveFromMs` 改为可选（缺省 `input.at`）；界面移除 `Date.now()` 推算** | 缺陷 A1（根因：浏览器时钟早于服务端 3ms 即被拒） | `config/versions/:id/{approve,activate}` | `server/src/api/business.ts`（1 处默认值）+ `src/pages/ConfigWorkbench` | ① 不改任何参数点「生效」→ 200 且库内 `status='active'`、`runtime.status='APPLIED'`；② 显式传 `from < approvedAtMs` 仍 400 `CONFIG_EFFECTIVE_INTERVAL_INVALID`（约束未被放宽）；③ 服务端日志/审计记录 `effective_from_ms == approved_at_ms` 或其后 |
| 1.2 | 未来计划与已生效严格区分：用户选未来时间 → 提示"已登记未来计划，运行版本在 <时间> 前保持不变" **✅ 已实施：未来时间 → `PENDING_EFFECTIVE` + `pendingPlan`，界面明确"运行版本不变"** | 缺陷 A1 | `activate`(PENDING_EFFECTIVE) + `runtime.pendingPlan` | 同上 | 未来时间 → 库内仍只有旧 active、`scheduled_at_ms` 非空、`runtime.status='PENDING_EFFECTIVE'` 且 `pendingPlan.effectiveFromMs` 正确；界面文案**不得**出现"已生效" |
| 1.2b | 计划到期执行验证（用注入时钟/短间隔窗口，不等待真实时间）：到期后 `status='active'`、旧 active 归档、`runtime.status='APPLIED'`；失败时 `apply_failure_code` 落库且 `runtime.status!=='APPLIED'` **✅ 已实施（调度器真实触发 + 注入失败 sink）：到期执行、旧版本终点=新版本起点、失败写 `runtime.failure` 且不虚报 APPLIED** | 缺陷（计划执行可见性） | `applyDuePlans()` + 启动恢复 | 后端已有；界面需展示"最近一次计划执行/失败" | 断点续跑（重启 API）仍能执行已登记计划；失败不虚报 APPLIED |
| 1.3 | 回滚可达性：`active/archived` 目标按钮可用，展示"生成新版本、历史不改写"；请求带 `expectedActiveConfigVersionId` **✅ 已实施：回滚按钮可用、生成 `origin=rollback` 新版本、历史区间不改写、基线过期 409 `CONFIG_RELEASE_STALE_BASE`** | 缺陷 A2 | `rollback` | `src/pages/ConfigWorkbench` | 点击回滚 → 新版本 `origin='rollback'`、`source_config_version_id=<目标>`、旧 active `effective_to_ms=回滚时刻`；基线不匹配 → `CONFIG_RELEASE_STALE_BASE` 且运行态不变 |
| 1.4 | 发布状态展示：**已批准 / 未来计划（PENDING_EFFECTIVE）/ 运行已切换（APPLIED）/ 采集运行配置需重载（RELOAD_REQUIRED）** 四项分别可见；**采集端回执 = 未实现，仅显示"待确认"** **✅ 已实施：运行态面板分别显示 approved / PENDING_EFFECTIVE / APPLIED / RELOAD_REQUIRED，并显式标注"采集端回执 未实现"** | 缺陷 A1（状态混同） | `runtime.status`、`runtime.pendingPlan`、`runtime.collector{status,artifactDigest,reloadCommand}` | ConfigWorkbench | 四项状态与 `/config/runtime` 字段一一对应；`RELOAD_REQUIRED` 显示摘要与重载命令；**界面任何位置不得出现"Collector 已确认"** |
| 1.5 | 业务事实行显示修复：`Invalid Date`、空主体、类型名 `production_context` vs `production.context`、缺数量/来源/理由列 **✅ 已实施：事实行显示 类型(人类可读)+原始 kind、数量/来源/理由/提交者/确认者/时间，无 `Invalid Date`/空主体** | 缺陷 F1–F3 | `business/.../facts` DTO | `src/components/business/BusinessPanels.tsx` | 事实行显示：类型人类可读、数量、来源、理由、提交者、确认者、时间可读；无 `Invalid Date`/空主体 |
| 1.6 | 事实「拒绝」补原因输入（按钮已存在） **✅ 已实施：拒绝需填原因（空原因 400），审计记录 `business.fact.reject/success`** | 缺陷 F4 | `business/facts/:id/reject` | 同上 | 拒绝需填原因；审计可见原因 |
| 1.7 | 生产数据准备入口：班次 / 理想节拍 / 生产计划 / 生产上下文 / 质量计数 **✅ 已实施：总览页「生产业务数据准备」（shift/ideal.cycle/context/quality/downtime.reason，payload 原样提交，DRAFT→独立确认）** | 缺陷 A3（P011 W3 未达成） | `business/facts` + `operations/*` | 新增 1 个页面/区块 | 录入后 `operations.describeAll` 的 views 有值；OEE readiness 从 INSUFFICIENT_DATA 变为 READY（缺项清零时） |
| 1.8 | 周期确认入口（确认 / 修正 + 原因） **🟡 部分实施：总览页「周期确认」区块 + 只读发现端点 `GET /business/equipment/:id/cycle-candidates`；**演示库无 P009 候选/已批准映射**，正式产量闭环仍被阻断（见 `docs/p012-w1-verification.md` D1）** | 缺陷 A3 | `cycle-confirmations` | 新增区块 | 确认 N 个周期 → `production.count` 增加 N；修正留审计 |
| 1.9 | OEE 就绪清单：使用 P010 **正式枚举** `READY/ESTIMATED/INSUFFICIENT_DATA/INVALID` + `reasonCodes`/`missingInputs`；缺项可跳转补齐 **🟡 部分实施：OEE 面板显示正式四态/reasonCodes/缺失输入；`READY` 仍不可达（缺班次/产量/策略，且 persist 被 fail-closed 拒绝，见 C1/C1b）** | 缺陷 A3 | `oee-evaluations`（readiness/reasonCodes/missingInputs） | 现有 OEE 面板改造 | ① 界面出现的状态值必须属于四态枚举，不得自造 `CONFLICT/NOT_APPLICABLE`；② 冲突以 reasonCode 呈现（`CONTEXT_CONFLICT` 等）；③ 缺项时 `value=null` 且显示对应 reasonCodes；④ **READY 只能由完整且符合审批要求的输入产生**（班次+计划+上下文+经确认产量+质量+理想节拍已审批，且无缺口/冲突），不得用演示数据触发 |
| 1.10 | Replay 可达且语义正确：**ORIGINAL 只读复算**（用记录中的输入/规则/策略版本重算并比对摘要），不修改原评价、不写业务事实 **⛔ 未验证（NOT VERIFIED）：无持久化 OEE 评价 → Replay 前后一致性无法验证（C2）；代码未改动 Replay** | 缺陷 A3 | `oee-evaluations/:id/replay` | 现有面板 | 有持久化评价 → 可点击；返回含 `persisted:false`；**回放前后原评价记录的 `resultDigest`/`readiness` 不变**（DB 断言）；无持久化评价时按钮不可用并说明原因 |
| 1.11 | 演示点位增删改的误导处理：改为"生成配置草稿"或明确标注"仅前端演示、不写库" **✅ 已实施：诊断页点位增删改统一标注「仅前端演示（内存态）」，成功提示改为警示并声明不写配置** | 缺陷 B5 | `config/drafts`（若选草稿路径） | Diagnostics 页 | 页面不再暗示"已改设备"；选择草稿路径时进入配置流程 |

**第一批完成判据（整体）**：在干净演示环境（`npm run demo`）中，一名使用者**不粘贴任何 Token 以外的手工操作**即可完成
"录入业务数据 → 确认 → 周期确认 → 看到 OEE 数值 → Replay"与"改配置 → 校验 → 审批 → 生效 → 回滚 → 查审计"两条闭环，
且每一步状态与库内数据一致（脚本化验证 + 截图）。

> 说明：1.7–1.10 是 P011 W3「正式产量 + OEE + 授权工作流」的**原范围补齐**，不是 P012 新功能。

## 2. 第二批：通用产品工作台（新产品能力，需决策后启动）

| # | 任务 | 依赖/决策 | 后端 | 验收条件 |
| --- | --- | --- | --- | --- |
| 2.1 | 登录/会话（替代手工 Token） | **D-1 决策** | 复用 `authenticate`/`authorize`/审计 | 登录后顶栏显示主体/角色/作用域；Token 输入框移除；401/403 有明确界面态 |
| 2.2 | 模块化导航（七工作区骨架 + 旧路由兼容）— ✅ **已实施（P012/W2-1，Issue #1）**：`src/app/workspaces.ts` 单一来源、7 区路由、未上线区占位、旧路由保留；`verify:product.w2nav` **15/15**（含 #/overview、未知路由、未归类设备、窄屏、离线不回退 Mock） | 无 | 无 | 七个入口可达；未上线区显示"规划中"且无数据 |
| 2.3 | 结构化设备/端点/点位/工艺阈值编辑（草稿内） | **D-2 范围决策** | `config/{validate,drafts}` | 表单编辑 → 校验 → 草稿；与 JSON 编辑双向一致（同 digest） |
| 2.4 | 配置审计页 | 无 | `config/audit` | 可按 时间/主体/操作/结果 筛选；失败记录含错误码 |
| 2.5 | 系统集成工作区（来源健康/收据/对账） | 无（Mock 数据源） | `integrations/*` | 三来源状态可见；对账分类正确；越权设备只显示"已排除"计数 |
| 2.6 | 工厂/产线只读聚合视图 | 需新增**只读**接口 | 新增只读 API（不改业务契约） | 工厂树可展开到设备；数据与 `equipment` 一致 |
| 2.7 | 设备详情统一模型（类型视图组件化） | 依赖 2.2/2.3 | `equipment`、`state` | 压力机/焊机/未归类在同一页面表达差异；未归类明确"不可分析" |

## 3. 第三批：工业分析平台扩展（**仅规划，不编码**）

| # | 主题 | 需要先解决 | 产出形态 |
| --- | --- | --- | --- |
| 3.1 | 分析模块框架（`AnalysisModule` 契约：依赖/readiness/视图/动作） | 与 2.2 导航、2.3 配置契约对齐 | 框架 + OEE 迁移为第一个模块 |
| 3.2 | 停机损失分析 | 停机原因事实口径（`operations/downtime` 候选/确认/冲突裁决规则） | 独立提案 |
| 3.3 | 工艺节拍分析 | 阶段/周期口径（P007/P009 已有，需定义分析口径） | 独立提案 |
| 3.4 | 设备可靠性 / 质量过程 / 能源 | 故障/维护事实、质量事实扩展、能耗采集通道 | 各自提案 |
| 3.5 | AI Copilot 产品化（只读能力发现 + 受控调用） | 3.1 框架 + 权限/审计口径 | 可在第二批后先行小规模落地 |
| 3.6 | 自然语言分析 / 多工具编排 / 写操作代理 | 独立提案 + 安全评审（P012 明确不做） | 未来 |

## 3.4 实施状态（P012/W1，含 W1-R01 收口；验证见 `docs/p012-w1-verification.md`）

| 项 | 状态 | 验证编号 |
| --- | --- | --- |
| 1.1 时间权威化（approve 可省略起点） | ✅ 已实施 | A1 / A1b（反向用例仍 400） |
| 1.2 未来计划 ≠ 已生效 | ✅ 已实施 | A3（PENDING_EFFECTIVE、运行版本不变） |
| 1.2b 计划到期执行 + 失败记录 | ✅ 已实施 | A4（真实调度器触发）/ A6（注入失败：不虚报 APPLIED） |
| 1.3 回滚可达 + 历史不改写 + 基线保护 | ✅ 已实施 | A5（新版本 origin=rollback；409 STALE_BASE） |
| 1.4 状态分离（含回执未实现） | ✅ 已实施 | A2（APPLIED + RELOAD_REQUIRED）/ A3 / E1（界面显示"采集端回执 未实现"） |
| 1.5 事实展示字段 | ✅ 已实施 | B1（DTO 字段完整、payload 原值保留） |
| 1.6 拒绝原因 + 审计 | ✅ 已实施 | B3（空原因 400；审计 success） |
| 1.7 生产数据准备 | ✅ 已实施 | E1（页面区块 + 真实提交结果） |
| 1.8 周期确认 | 🟡 部分（缺 P009 候选 + 已批准映射；已给出代码证据与最小修复范围） | P0（`SHADOW_DISABLED`/`MISSING_SNAPSHOT` 实测 + 无 `SnapshotStore.publish`/映射路由调用方）/ D1 / D2 |
| 1.9 OEE 就绪 | 🟡 部分（READY 不可达） | C1 / C1b（fail-closed `METRIC_NOT_COMPUTABLE`） |
| 1.10 Replay | ✅ 已实施（W1-R06：ORIGINAL Replay，回放前后摘要/readiness/事实账本不变） | C2 |
| 1.11 演示点位误导 | ✅ 已实施 | E1（诊断页"仅前端演示"标注） |

**未完成原因（不是断言放宽，已附代码证据）**：
1. P009 派生：`ShadowQueue.submit()` 在无生效快照时返回 `MISSING_SNAPSHOT`，而 `SnapshotStore.publish()` **应用内无调用方**
   → 运行中不会产生 `process_derived_revision`（cycle 候选）。
2. 计数映射：`CountMappingService.publish()` 已实现但**无 HTTP 路由** → `business_count_mapping` 为空，
   周期确认必然 `CYCLE_MAPPING_NOT_FOUND`（数量只能来自已批准映射）。
3. 由此正式产量无法产生 → OEE 输入不全 → `persist` fail-closed（422 `METRIC_NOT_COMPUTABLE`）→ Replay 无对象可验。

**W1-R02 已实现的接线（`9a5ce65` 之后）**：
- `POST /api/v1/business/count-mappings`：复用 `CountMappingPublisher.publish()`（`policy.publish` + 设备作用域 + 批准证据 + 内容摘要），
  实测 401/403/201/幂等 200/内容冲突拒绝；发现端点可见已批准映射（E2 PASS）。
- `POST /api/v1/config/versions/:id/process-snapshot`：复用 `SnapshotStore.publish()`，只允许 `approved|active` + `SIGNED` 审批，
  生效区间取自版本自身、幂等 snapshotId、历史不可覆盖，与配置发布**解耦**（失败不得宣称工艺已生效）；E3 实测缺 profile → 400 `PROCESS_PROFILE_MISSING`。

**R03 进展**：F1 **通过**（带 P007 工艺 Profile 的版本 → 草稿 → 审批 → 生效 → 快照发布，`process_snapshot` 可核对）；
期间修复两处装配缺陷：workbench 校验硬编码 `equipmentId='w1-validate'`（改为绑定声明设备）、校验 digest 适配器形状（`sha256Hex`）。

**仍未完成（NOT VERIFIED，附实测阻断）**：
1. 工艺 Profile 绑定：`pressTwoSignals()` 样例提交后 workbench 报 `ROLE_BINDING_MISSING`（校验用的是 PlantConfig 绑定，不是提交的 profile.roleBindings）
   → 需确认产品口径（联合解析 or 要求一致），属最小修复；
2. Run Time 可验证性：补齐班次/节拍/上下文/质量后仍 `INSUFFICIENT_DATA`（"Run Time 有 4200000ms 不可验证"），
   需补 `operating.state` 事实覆盖窗口（`ENTRY_FACT_KINDS` 已支持，属数据准备入口扩展，不改算法）；
3. 由 1/2 → 无候选/无正式评价 → Replay 仍 NOT VERIFIED。
4. **R03 新发现**：影子派生在快照生效后 120s 内未产出 cycle 候选（需查 `process_shadow_job.last_error`）；
   `business_approval_policy` 无发布入口 → `标准节拍缺少批准来源` → READY 仍不可达；
   同版本快照二次发布返回 `SNAPSHOT_IMMUTABLE`（幂等口径待对齐）。

## 3.5 验收纪律（防止把未实现能力写进验收）

| 规则 | 说明 |
| --- | --- |
| 不得以"Collector 已确认使用新配置"作为验收条件 | 当前**没有采集端回执协议**；`CollectorRuntimeStatus` 的 `APPLIED` 无产生路径。验收只能到 `RELOAD_REQUIRED` + 工件摘要 + 重载命令 |
| 不得用演示数据凑 `READY` | OEE `READY` 必须由完整、有效且经审批的输入产生（班次/计划/上下文/已确认产量/质量/理想节拍已审批 + 无缺口冲突） |
| 不得绕过业务事实确认 | 演示种子只能创建 `DRAFT`；必须由**不同主体** `confirm` 后才可能影响 readiness（`business_fact` 契约不变） |
| Replay 不得被描述为"修改/覆盖原评价" | Replay 是 ORIGINAL 只读复算，回放不改写原评价与业务事实 |
| 每条验收都要有**字段级**断言 | 例如"`config_version.status='active'` 且 `runtime.status='APPLIED'` 且 `runtime.configVersionId` 一致"，不接受"看起来生效了" |

## 4. UI 与新后端 API 的映射（逐项）

| UI 动作 | 现有 API（已实现） | 需新增 | 说明 |
| --- | --- | --- | --- |
| 总览 KPI/设备状态 | `GET /api/v1/equipment`、`/equipment/:id/state`、`/health`、SSE `/stream` | — | 直接复用 |
| 工厂树 | `GET /api/v1/equipment`（含归属） | `GET /api/v1/plants`（只读聚合，2.6） | 需新增只读视图 |
| 端点/点位编辑 | `POST /config/validate`、`POST /config/drafts`、`GET /config/versions/:id` | — | 走草稿，不直改库 |
| 采集诊断 | `GET /diagnostics/delivery`、`/diagnostics/time`、`/metrics/runtime` | — | 已实现 |
| OEE 评价/历史/回放 | `POST /business/oee-evaluations`、`GET .../history`、`POST .../:id/replay` | — | 已实现 |
| 就绪清单 | `GET .../oee-evaluations`（readiness/reasonCodes）+ `operations/describeAll` | — | 已实现 |
| 班次/节拍/计划/上下文/质量 | `GET/POST /business/equipment/:id/operations/*`、`/business/facts*` | — | 已实现（界面全新） |
| 周期确认 | `POST /api/v1/business/cycle-confirmations` | — | 已实现（界面全新） |
| 配置校验/草稿/仿真/审批/生效/回滚 | `/config/{validate,drafts,versions/:id/{simulate,approve,activate,rollback}}` | approve 的 `effectiveFromMs` 允许缺省（=服务端 `input.at`） | 已实现；1.1 需 1 处最小改动 |
| 运行态四类事实（approved / PENDING_EFFECTIVE / APPLIED / RELOAD_REQUIRED） | `GET /config/runtime` | — | 已实现；采集端回执未实现 |
| 审计 | `GET /config/audit` | — | 已实现（界面全新） |
| 集成健康/导入/对账 | `GET /integrations/:source/health`、`POST /integrations/:source/events`、`POST /integrations/reconcile` | 来源映射管理 API（后续） | 已实现（界面全新） |
| Copilot 能力发现 | `GET /api/v1/capabilities`（4 项注册只读能力） | — | 已实现 |
| Copilot 业务目录（仅可发现，无 invoke） | `GET /api/v1/business/capabilities`（16 项，含 4 写） | — | 已实现；**不得为 Copilot 新增调用通道** |
| Copilot 只读调用 | `POST /api/v1/capabilities/<id>:invoke`（仅 4 项，READ_ONLY_ONLY） | — | 已实现（P006 网关） |
| 登录/会话 | `authenticate`/`authorize`（服务端） | 会话端点（D-1 后） | 第二批 |

## 5. 复用清单（P011 已有能力，禁止重复实现）

| 复用对象 | 证据 |
| --- | --- |
| 事件账本 + 派生（`derive.ts` 单一真源） | P002/P004；`p010` 89/89 |
| 工艺编译与执行（P007/P008/P009） | `p007`/`p008`/`p009` 回归全绿 |
| OEE 评价与 Replay（P010） | `p010.w7` 15/15、`p010.c-replay` |
| 业务事实与审计（P010 B3/B4） | `p010.b3` 29、`p010.b4` 25 |
| RBAC / 作用域 / 职责分离（P010） | `p010.b3`、`p011.w2` W2-4/5 |
| 配置工作台/发布/运行态（P011 W1/W2） | `p011.w1` 18、`p011.w2` 14、`w2r1` 10 |
| Live Provider + SSE + 无 Mock 回退（P011 W3/W3-R01） | `p011.w3` 9、`w3r1` 8 |
| 集成契约与对账（P011 W4/W4-R01） | `p011.w4` 16 |
| 采集周期心跳（W5-R02） | `p011.w5` A12b-1/2/3 |
| 数据来源透明标记 | `p011.w5` A03 |

## 6. 风险与控制

| 风险 | 控制措施 |
| --- | --- |
| 第一批被当成"重写 UI" | 第一批**不新增一级导航**，只修现有页面与面板；导航改造放第二批 |
| 为了让 OEE 出数而填假数据 | 硬性红线：界面禁止写入估算/示例值；readiness 由后端决定；验收用"缺项→补齐→READY"验证 |
| 身份方案未定就动权限 | 第一批不引入新身份层（仍用现有 Token 机制，仅修文案与按钮态）；D-1 决策后才做 2.1 |
| 配置编辑破坏冻结契约 | 只允许通过 `config/drafts` 写入；不直改 `equipment`/`signal_binding` |
| 迁移期双入口混乱 | 旧路由保留但顶部提示"已迁移"；旧页面禁止新增功能 |
| A09b 等 DEFERRED 被误读为完成 | UI 明确标注"未归类设备不产生周期/分析"；文档与截图保持一致 |

## 7. 本阶段（W0）明确不做

- 不写任何业务代码、不改现有页面；
- 不新增迁移、不改 API 契约；
- 不实现登录、不选型第三方身份服务；
- 不实现分析模块、不实现 Copilot 调用 UI（原型仅示意）；
- 不启动全量 UI 编码（等待技术审查与负责人确认）。
