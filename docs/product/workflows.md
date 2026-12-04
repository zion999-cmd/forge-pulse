# 关键业务闭环与权限（P012/W0）

> 设计稿：`docs/product/prototype/index.html`（`#/governance`、`#/production`、`#/login`、`#/copilot`）。
> 每个闭环都给出：状态机 → 界面表达 → 后端映射 → 失败处理 → 权限判定。
> **原则**：界面只负责"表达与引导"，所有判定、计算、审计都在服务端；不得为让界面好看而放宽服务端约束。

## 1. 配置管理闭环（**以 `server/src/config/release.ts` 实际契约为准**）

> 本节所有字段/条件均来自代码核查（`release.ts`、`runtime.ts`、`api/business.ts` 配置路由），不是设计假设。

### 1.1 真实状态机

```
draft ──approve(from,to)──▶ approved(effective_from=from)
   │                          │
   │                          ├── activate(from ≤ at) ──▶ active（运行投影 + 内存交换 + config.activate 审计）
   │                          │        └─ 同作用域未执行的未来计划被 supersede（status=archived, superseded_by_config_version_id）
   │                          ├── activate(from > at) ──▶ 记录"未来计划"：仍 status=approved + scheduled_at_ms
   │                          │        └─ 旧 active 的 effective_to_ms 记为计划起点（区间无重叠、无空洞）
   │                          └── 到期：调度器 / 启动恢复调用 applyDuePlans() 在事务内切换 → active
   │                                   └─ 失败：apply_failure_code/at_ms/detail + apply_attempts（不虚报 APPLIED）
   └── reject（W2 已实现状态位）
active|archived ──rollback──▶ 新版本 origin=rollback（source_config_version_id、携带原审批证据）──▶ active
```

### 1.2 时间契约（修正 W0 首版假设）

| 规则 | 代码事实 |
| --- | --- |
| 审批**必须**显式给 `effectiveFromMs`（当前） | `api/business.ts` approve 分支：缺失 → 400 `invalid_argument` |
| 生效起点不得早于审批时刻 | `validateInterval(from, to, lowerBound=approvedAtMs)` → 400 `CONFIG_EFFECTIVE_INTERVAL_INVALID`（"不得追溯改写历史"） |
| `from > at`（服务端当前时刻）→ **不切换运行态** | `release.activate`：`if (from > input.at) return this.registerFuturePlan(...)` |
| `from ≤ at` → 立即切换 | 否走计划分支，直接事务内切换 active |
| 生效时省略起点 | `const from = input.effectiveFromMs ?? existing.effectiveFromMs ?? input.at` |

**因此 W0 首版写的"默认 `max(now, approvedAt+1s)`"是错误的**：若该值大于服务端 `at`，会被当作**未来计划**而不是立即生效。
**正确做法（第一批实施项）**：

1. 界面**不自行计算时间**（浏览器时钟与服务端时钟存在毫秒级偏差，P011 实测偏差 3ms 即导致 400）。
2. 审批请求**省略** `effectiveFromMs`，由服务端取 `input.at` —— 需要一处最小后端改动：approve 的 `effectiveFromMs`
   改为可选（缺省 `input.at`）。**这不是放宽约束**：时间仍由服务端权威决定，`from < approvedAt` 依旧拒绝。
3. 生效请求同样**省略** `effectiveFromMs` → 复用审批起点（= 审批时刻 ≤ 服务端 now）→ 立即生效（`runtime.status='APPLIED'`）。
4. 用户显式填写未来时间 → 界面必须提示"**已登记未来计划，运行版本在 <时间> 前保持不变**"，禁止显示"已生效"。

### 1.3 必须分开显示的**五类事实**及对应字段

| # | 事实 | API 字段 | 数据库事实 | UI 展示 | 测试断言 |
| --- | --- | --- | --- | --- | --- |
| 1 | 版本已获批准 | `version.status='approved'`、`approved_by`、`approved_at_ms`、`approved_digest` | `config_version` 同行字段 | 版本行徽标 `approved` + 审批人/时间 | 审批后 `status='approved'` 且 `approved_digest=content_digest` |
| 2 | 未来计划已登记（≠已生效） | `runtime.status='PENDING_EFFECTIVE'`、`runtime.pendingPlan{configVersionId,version,effectiveFromMs}` | `config_version.scheduled_at_ms`（状态仍 `approved`）；旧 active 的 `effective_to_ms` | "已登记计划：<时间> 生效，运行版本未变" | 库内仍只有旧 active；`pendingPlan` 非空；`runtime.status='PENDING_EFFECTIVE'` |
| 3 | 运行配置已切换（API 侧） | `runtime.status='APPLIED'`、`runtime.source='CONFIG_VERSION'`、`runtime.configVersionId`、`runtime.appliedAtMs`、`runtime.ruleVersions` | `config_version.status='active'` + 运行投影表（`equipment/signal_point/signal_binding/...`） | 运行版本 + 生效区间 + 已装载规则版本 | 内存运行版本 = DB active = `runtime.configVersionId`，且无 `runtime.failure` |
| 4 | 采集运行配置已生成 · 需重载 | `runtime.collector.status='RELOAD_REQUIRED'`、`artifactPath`、`artifactDigest`、`reloadCommand`、`message` | `.data/**` 采集运行配置文件（含 `forgepulse.configVersionId/contentDigest`） | 黄色提示 + 摘要 + 重载命令 | 生成工件且摘要可复算；**断言不得声称采集端已使用** |
| 5 | 采集端回执确认 | **不存在**（`CollectorRuntimeStatus` 类型里有 `APPLIED`，但**当前无任何代码路径产生它**） | — | 必须显示"未实现/待确认"，不得显示"已确认" | 不允许作为验收条件 |

### 1.4 回滚（与当前运行版本的关系）

| 字段/条件 | 代码事实 |
| --- | --- |
| 并发基线 | 请求必须带 `expectedActiveConfigVersionId`，须等于当前 active，否则 `CONFIG_RELEASE_STALE_BASE` |
| 目标版本 | `active` 或 `archived`（`status` 校验）；`LEGACY_UNVERIFIED` 审批证据不得作为回滚来源 |
| 结果 | **生成新版本** `cv-plant-rollback-*`，`origin='rollback'`、`source_config_version_id=<目标>`、携带原审批证据（`approval=SIGNED` 要求） |
| 历史 | 旧 active 的 `effective_to_ms` 记为回滚时刻；**历史区间不被改写** |
| 未来计划 | 回滚同时 `supersedePlans()`（旧计划作废，避免旧定时器事后覆盖） |
| 返回 | 新版本 + `runtime`（同上字段），UI 必须展示新版本号与"历史不改写" |

### 1.5 审计（P011 缺口 A6）

| 维度 | 事实 |
| --- | --- |
| 操作枚举 | `config.draft | config.validate | config.simulate | config.approve | config.activate | config.rollback | rule.version_switch | binding.change` |
| 事务性 | 状态变更与审计**同事务**（审计写失败 → 整体回滚）；失败请求单独事务记录（可能 `auditDegraded`） |
| 查询 | `GET /api/v1/config/audit`（当前无 UI，第二批补） |
| UI 要求 | 可按 时间/主体/操作/结果 筛选；显示 `errorCode`（如 `CONFIG_DUTY_SEPARATION`、`CONFIG_EFFECTIVE_INTERVAL_INVALID`） |

### 1.6 权限（复用 P010，不新增模型）

| 动作 | 权限 | 额外约束 | 界面行为 |
| --- | --- | --- | --- |
| 校验/仿真 | `fact.read` + 设备作用域 | 只读，`persist=false` | 直接可用 |
| 保存草稿 | `policy.publish` + 每台设备作用域 | `baseActiveConfigVersionId` 基线保护 | 无权限 → 禁用 + 说明 |
| 审批 | `policy.publish` + 作用域 | **提交者 ≠ 审批者**（`CONFIG_DUTY_SEPARATION` 403）、摘要一致、区间合法 | 自己是提交者 → 禁用 + 原因 |
| 生效 | `policy.publish` + 作用域 | 必须 `approved` + `approval='SIGNED'` + 摘要一致 + 区间不重叠 + 基线一致 | 失败 → 显示服务端错误码与原因 |
| 回滚 | 同上 | `expectedActiveConfigVersionId` 必须匹配 | 同上 |

## 2. 生产数据与 OEE 闭环

### 2.1 数据链与界面位置

```
事件账本（signal/comm）
   └─▶ 工艺周期（P007/P009，只读派生）
         └─▶ 周期确认（cycle.confirm）──▶ 正式产量 production.count
班次日历 / 理想节拍 / 生产计划 / 生产上下文 / 质量计数（business_fact，DRAFT → 独立确认）
         └─▶ OEE readiness（READY / INSUFFICIENT_DATA / CONFLICT / NOT_APPLICABLE）
               └─▶ OEE 评价（A/P/Q + reasonCodes）──▶ 历史评价 ──▶ Replay（ORIGINAL 只读）
```

界面位置：

| 步骤 | 页面 | 组件 | 后端 |
| --- | --- | --- | --- |
| 1 班次 | 生产业务 步骤 1 | 班次日历表 + 新增/续期 | `operations/shifts` + `business/facts`（`shift.occurrence`） |
| 2 理想节拍 | 步骤 2 | 每设备类型节拍 + 生效区间 | `operations/ideal-cycle` |
| 3 生产计划 | 步骤 3 | 计划产量/工单号/批次 | `business/facts`（`production.plan`） |
| 4 质量事实 | 步骤 4 | 良品/报废/返工 | `business/facts`（`quality.count`） |
| 5 周期确认 | 步骤 5 | 周期表：确认/修正（原因必填） | `cycle-confirmations` |
| 6 OEE 就绪 | 步骤 6 + 工艺与分析 | 就绪清单 + 评价（readiness 四态 + reasonCodes） | `oee-evaluations` |

### 2.1.1 readiness 与 reasonCodes（**只使用 P010 正式契约**）

| 项 | 正式取值 | 出处 |
| --- | --- | --- |
| readiness | `READY` / `ESTIMATED` / `INSUFFICIENT_DATA` / `INVALID` | `src/models/operations/metrics.ts:63`（`Readiness`），网关同型（`gateway.ts` `GatewayReadiness`） |
| 结果 | `value: number \| null`（不就绪时恒为 `null`，**不补 0、不补 100%**） | `MetricEvaluation.value` |
| 原因 | `reasonCodes: OeeReasonCode[]` + `reasons[]` + `missingInputs[]` | `metrics.ts` `OEE_REASON`（33 个码） |
| 冲突 | **不新增枚举**：冲突用 reasonCode 表达，如 `CONTEXT_CONFLICT`、`QUALITY_SLOT_CONFLICT`、`PRODUCTION_SLOT_CONFLICT`、`DOWNTIME_STATE_CONFLICT`、`COUNT_SPANS_MULTIPLE_CONTEXTS` | 同上 |
| 不可适用 | 用 `INVALID` 或对应 reasonCode（如 `ZERO_DENOMINATOR`、`NON_FINITE_RESULT`） | 同上 |

常用 reasonCodes（界面须原样展示，不得改写为自造状态）：`SHIFT_MISSING`、`PLANNED_PRODUCTION_NOT_COMPUTABLE`、
`RUN_TIME_UNVERIFIED`、`DATA_GAP_PRESENT`、`CONTEXT_MISSING`、`CONTEXT_COVERAGE_INCOMPLETE`、`IDEAL_CYCLE_MISSING`、
`PRODUCTION_COUNT_MISSING`、`PRODUCTION_COVERAGE_INCOMPLETE`、`QUALITY_COUNT_MISSING`、`QUALITY_COVERAGE_INCOMPLETE`、
`OEE_FACTOR_UNAVAILABLE`、`ESTIMATION_POLICY_MISSING_OR_UNAPPROVED`。

> **OEE 达到 `READY` 的条件**（由后端评价判定，界面不得推断）：窗口内班次/计划生产时间可计算、运行时间经确认、
> 生产上下文已确认且覆盖完整、理想节拍有已审批版本且覆盖完整、产量来自**已确认周期**、质量事实完整、
> 无未解决缺口/冲突；任一项不满足即 `INSUFFICIENT_DATA` 或 `INVALID`，并给出对应 reasonCodes。

### 2.2 界面必须回答的五个问题

| 问题 | 界面组件 | 数据 |
| --- | --- | --- |
| OEE 现在能不能算？ | 就绪清单顶部结论（READY / INSUFFICIENT_DATA / CONFLICT） | readiness |
| 缺哪些输入？ | 每项输入的状态徽标 + 说明 + "去录入" | `reasonCodes` + views 空态 |
| 哪些数据未确认？ | 事实状态 `DRAFT` 计数 + 周期"待确认"计数 | facts/cycles 状态汇总 |
| 哪些输入冲突？ | `CONFLICT` 徽标 + 冲突项列表（如两套计划重叠） | `operations/*.conflicts` |
| 哪些指标已具备正式条件？ | 每指标 readiness（A/P/Q 各自独立） | 评价结果 metrics[].readiness |

### 2.3 禁止事项

1. 不得用示例/估算/历史均值填充 `INSUFFICIENT_DATA`；
2. 不得让"未确认周期"计入正式产量（`production.count` 只经周期确认）；
3. 不得在界面自行计算 OEE/A/P/Q（必须来自 `/business/oee-evaluations`）；
4. 不得提供"一键补全演示数据"按钮把演示值写入正式账本；演示种子只能创建 **DRAFT**，
   必须经独立主体 `confirm` 才可能影响 readiness（不允许绕过 `business_fact` 确认流程）；
5. **Replay 语义**：`POST /business/oee-evaluations/:id/replay` 是 **ORIGINAL 只读复算**——使用评价记录保存的
   输入/规则/策略版本重算并比对摘要，**不修改原评价、不写业务事实、不产生新评价**；
   界面不得出现"用回放覆盖/修正评价"之类表述。

## 3. 身份与权限闭环

| 环节 | 设计 | 复用 |
| --- | --- | --- |
| 登录 | 企业 SSO / 平台会话（**W0 不选型**） | P010 `authenticate(token)` |
| 会话 | 浏览器保存会话凭据；顶栏显示主体/角色/作用域 | `business_principal`、`business_role_grant` |
| 判定 | 每次动作由服务端 `authorize(action, equipmentId)` | P010 对象级授权（PLANT scope 按 D-07 默认拒绝） |
| 职责分离 | 提交者≠确认者（事实）、提交者≠审批者（配置） | P010 B3 / W2 |
| 审计 | 所有写动作落 `config_audit`（或业务审计表） | P011 W2/B4 |
| 令牌展示 | **移除手工粘贴**；迁移期旧页面保留 | — |

**界面不做的事**：不缓存角色到本地做"前端鉴权"；按钮禁用只是提前反馈，最终以服务端为准。

## 4. 工业分析能力入口

```
工艺与分析
├── OEE 综合评价（live）
│    ├── A / P / Q / OEE 四指标（readiness 各自独立）
│    ├── 缺口清单 → 跳转生产业务对应步骤
│    └── 历史评价 → Replay（只读）
├── 停机损失分析（planned）   依赖 operations/downtime 候选 + 确认 + 原因
├── 工艺节拍分析（planned）   依赖 cycles + phases（P009）
├── 设备可靠性（planned）     依赖故障/维护事实（未建模）
├── 质量与过程分析（planned）  依赖 quality.count 事实
└── 能源分析（future）        需要能耗采集通道（当前无）
```

未实现模块的界面只展示：名称、状态徽标（规划中/未来）、数据依赖、缺失能力说明；**不展示任何数值或假图**。

## 5. AI Copilot 入口（能力边界以 Registry/网关代码为准）

### 5.1 两类能力必须分开

| 类别 | 来源 | 数量 | 是否可从 Copilot 调用 | 依据 |
| --- | --- | --- | --- | --- |
| **注册能力（可调用）** | `GET /api/v1/capabilities`（`CapabilityRegistry`，`effect` 恒为 `READ_ONLY`，注册期拒绝 `MUTATION`/`EXTERNAL_ACTION`） | **4 项**：`forgepulse.equipment.status.get`、`forgepulse.process.cycles.query`、`forgepulse.diagnostics.explain`、`forgepulse.oee.evaluate` | **是**：`POST /api/v1/capabilities/<id>:invoke`（固定 JSON + Schema 校验 + RBAC + 对象作用域，响应含 `data/readiness/reasonCodes/evidenceRefs/definitionVersion`） | `server/src/capabilities/{registry,gateway}.ts`、`api/business.ts` |
| **业务能力目录（仅可发现）** | `GET /api/v1/business/capabilities` | **16 项**（含 4 项写操作：`business.fact.submit/revise/confirm/reject`、`production.count.confirm`） | **否**：目录只描述 `method/path/permission/input/output/errorCodes`，**没有 invoke 端点**；写操作必须由人工在产品页面按 RBAC 执行 | 同上（`BUSINESS_CAPABILITIES`） |

### 5.2 界面要求

```
AI Copilot（只读）
├── 注册能力（4）：显示 id/title/权限，提供「发起只读调用」→ 参数表单 → 结构化结果区
├── 业务能力目录（16）：只读清单，标注 只读/写操作，**不提供任何执行按钮**
└── 明确说明：自然语言问答、多工具编排、写操作代理未上线，不在 P012
```

硬性禁止：

1. 不得把 16 项业务能力（尤其写操作）设计成"在 Copilot 里点一下就执行"；
2. 不得为 Copilot 新增写通道或绕过 RBAC/审计；
3. 结果区只展示后端返回的结构化数据与 `readiness/reasonCodes`，不得由前端推断或生成数值。

## 6. 失败与空态的统一表达（避免"看起来坏了"）

| 场景 | 界面 | 依据 |
| --- | --- | --- |
| 未认证 | 跳登录 / 提示"需要登录" | 401 `unauthenticated` |
| 无权限 | 按钮禁用 + 原因（缺角色/缺作用域/职责分离） | 403 + `businessCode` |
| 区间/基线冲突 | 行内错误 + 当前生效区间展示 | `CONFIG_EFFECTIVE_*`、`CONFIG_RELEASE_STALE_BASE` |
| 数据不足 | `INSUFFICIENT_DATA` + reasonCodes + "去补齐" | readiness |
| 输入冲突 | `CONFLICT` + 冲突项 + 裁决入口 | operations conflicts |
| 后端不可用 | 顶部"正式数据源离线…页面不显示 Mock 数据" | W3-R01 既有行为 |
| 审计不可写 | 显示 `auditDegraded` 状态，不隐藏 | B4 失败隔离 |
