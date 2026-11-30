# ForgePulse — P006 Gate 4 实施架构与下一阶段工程基线

**状态：ARCHITECTURE DESIGN — 待项目负责人批准冻结**  
**架构负责人：ChatGPT；实施与证据：Pi；最终批准：项目负责人**  
**审查基线：`9c9f0de4d1cd58ce28c1ee0e9fa45fedc79757d8`**  
**上游冻结：** `docs/P006-GATE1-FREEZE.md` v1（内容提交 `cf8eb5c`）  
**复用决策：** `docs/P006-GATE3-DECISION.md`（Point85 ADAPT；json-logic-js REJECT；ERPNext INTEGRATE）

## 1. 架构结论与范围

**以标准业务能力为产品、受限工艺配置为实施手段、可信事件与版本化 Replay 为系统基础。** 保留 TypeScript + PostgreSQL、现有 Collector / Ingestion / Event Ledger、P004 资源身份和时间化绑定、P005 Replay 与 Golden Case；不一次性替换 `derive.ts`，不把工艺规则嵌进物理传感器属性。不增加 Java/ERPNext 运行时或 json-logic-js 生产依赖。

P006 Gate 4 交付实施架构，不修改生产代码、数据库、旧 Golden Case 预期。后续编码必须按独立 Proposal 分阶段授权。

### 1.1 权威边界

| 层 | 对象/责任 | 禁止 |
| --- | --- | --- |
| 事实 | AcquisitionChannel、SignalPoint、SignalBinding、SignalEvent/CommEvent、业务导入事实 | 将 DI 编号、采集电平或在线率定义为生产业务状态 |
| 工艺定义 | ProcessTemplate、ProcessProfileVersion、ProcessSignalRole、RoleBinding、ConditionDefinition、Phase/Action/Cycle/OperatingState Definition | 客户脚本、任意 JS/SQL、设备类型硬编码业务条件 |
| 工艺执行 | 编译计划、三值条件求值、事件时间状态机、PhaseInterval/ActionInterval/CycleInstance、结果证据 | 另一套在线/Replay 算法；UNKNOWN 自动当 FALSE |
| 业务运营 | 班次、生产上下文、停机、产量、质检、人工确认、OEE 及损失分类 | 周期数直接当总产量；通信在线当开机运行 |
| 产品接口 | 查询、配置草稿/验证/仿真/批准/生效/回滚、外部适配 | 展示缺输入时的虚构指标；静默覆盖历史事实 |

## 2. 模块架构与接口

> 下列为**目标契约与逻辑模块**，路径建议不构成已经存在的文件或已批准数据库表。

| 模块 | 建议归属 | 输入 → 输出 | 最小验收 |
| --- | --- | --- | --- |
| A 配置 AST 与 Schema | `src/models/process/` | VersionedProfile + roles/conditions/phases/actions/cycles/states → 类型安全的配置定义 | 10 条件算子全部可表达；不引用 press/welder 联合 |
| B 配置编译器 | 同上 `compiler/` | Profile + point/role bindings + capabilities + effective interval → `CompiledProcessPlan` 或结构化问题 | DAG、角色类型/单位、缺点、时间窗口、无效区间、版本冲突逐项阻断；无副作用 |
| C 确定性条件解释器 | 同上 `conditions/` | 已排序的观测事实 + 计划 + event-time/watermark → `ConditionEvaluation{truth,reasonCodes,evidenceEventIds,evaluatedAt}` | TRUE/FALSE/UNKNOWN 三值；严格类型；不执行任意代码 |
| D 逻辑信号确认 | 同上 `signals/` | 原始事件（含 snapshot/gap）+ 采集能力/去抖策略 → 已确认逻辑事件 + 诊断 + 不可判定范围 | 抖动不生成伪周期；原始事实不丢；不得假装轮询可观测短脉冲 |
| E 工艺执行状态机 | 同上 `runtime/` | 编译计划 + 逻辑事件 + immutable version snapshot → Phase/Action/Cycle/Anomaly + evidence | 阶段与周期分离，五态生命周期/三态评价，未闭合时 completedDurationMs=null |
| F 兼容适配 | `src/models/process/compat/` | 旧 Press/Welder 配置/结果 ⇄ 新计划/结果的显式映射（仅支持可证明语义） | 不改旧 RuleConfig/derive；不能映射的语义返回明确问题，不伪造 |
| G 历史和发布编排 | `server/src/` 现有 ConfigStore/Replay 周边 | 草稿+编译+模拟+审批+生效时间 → 审计/不可变配置快照 | 版本绑定 `[from,to)`，跨版本起点归属；历史重算不覆盖结果 |
| H 设备运营与 OEE | 后续独立模块 | 状态、班次、原因、产品上下文、产量/质量事实 → `MetricEvaluation` | readiness 四态；数据不齐 `value=null`；数据来源中立 |
| I 集成适配 | 后续独立模块 | ERPNext/MES/QMS/人工来源 → 带来源、时间、去重和对账信息的业务事实 | API 适配，不引入 GPL 源码；可人工补足数据 |

### 2.1 核心函数签名（概念契约）

```ts
// 概念接口；具体字段与 Gate 1 冻结契约保持一致
compileProcessProfile(profile, roleBindings, signalCapabilities, effectiveTimeline)
  -> { ok: true, plan: CompiledProcessPlan } | { ok: false, issues: ValidationIssue[] }

evaluateConditions(plan, orderedEvidence, evaluationContext)
  -> ConditionEvaluation[]  // TRUE | FALSE | UNKNOWN + evidence/reason

deriveProcess(plan, orderedEvidence, evaluationContext)
  -> { phases, actions, cycles, states, anomalies, evidenceVersion }

evaluateMetric(metricRuleVersion, facts, window, productionContext)
  -> MetricEvaluation // value=null when not ready
```

解释器和执行状态机**同一实现**同时供在线及 Replay 调用。Replay 仍使用现有 `ReplayManifest`、输入快照、版本门禁、只读隔离与事件排序契约。不得用另写的 Replay 算法证明正式计算正确。

### 2.2 强制语义

- **三值：** NOT UNKNOWN=UNKNOWN；AND(FALSE,UNKNOWN)=FALSE；AND(TRUE,UNKNOWN)=UNKNOWN；OR(TRUE,UNKNOWN)=TRUE；OR(FALSE,UNKNOWN)=UNKNOWN。
- **时序：** `edge` 仅 transition；snapshot 只设基线；held-for/within/sequence/missing-after 使用事件时间、有界迟到及证据完整性；超时是故障保护而非任务完成条件。
- **单位：** 数值阈值需同类型、同单位或显式标定转换，不可隐式把 `1` 与 `"1"` 判等。
- **时间：** `rawObservedAt`、`confirmedAt`、`receivedAt` 和 `timeQuality` 分离；未知误差必须显式标未知。
- **区间：** 生命周期 `active|complete|aborted|incomplete|unknown` 与评价 `ok|anomaly|undetermined` 正交；未完成的 `completedDurationMs=null`；`elapsedAtEvaluationMs` 单独提供。
- **计数：** 物理边沿、动作区间、生产周期、候选完成、总产量、良品数量六种语义不得自动互推；仅获批准的 countingPolicy 可生成候选，不自动生成正式良品。
- **版本：** 设备绑定 `[from,to)` 无重叠；周期按起点生效快照完成；历史事件与旧快照不能被覆盖。

## 3. 数据存储、版本与迁移

### 3.1 先契约后数据库

第一批工程任务只构建纯 TS 目标契约、验证器和基于独立输入的测试；**不新增持久化表**。后续由专项实施 Proposal 按真实消费路径决定哪些定义需要独立表、哪些可保存为不可变 profile JSON，以及既有字段如何映射。

**保留：** P004 稳定工厂/设备/逻辑点位标识、`signal_binding` 与 `signal_role_binding` 的历史身份、既有 `rule_version_def`、原始事实表、原有迁移锁与 Replay manifest。

**新增目标（不是当前建表指令）：** 不可变工艺模板版本、AST/编译摘要、工艺实例和独立动作区间、业务事实导入/对账、指标输入与评估、输出证据版本。

P004 当前 PostgreSQL/SQLite 共有 37 表/348 列；一旦需持久化改造，必须编写两方言迁移并校验历史数据，不得以“目标对象数量”推导新增表数量。

### 3.2 可复现与旧数据兼容

- 固定每个派生结果的 `profileVersionId`、`engineVersion`、排序版本、规则起点归属、输入快照摘要、依据事件集合。
- 新旧 `cycleFingerprint` **不进行跨语义版本的直接等价比较**；必要时标记 `NOT_COMPARABLE`，而不是报运行时漂移。
- Legacy `CycleRecord`、`SignalPointConfig.role`、`PhaseId` 和旧展示指标保持显式兼容投影；不让兼容字段重新成为权威业务模型。
- **不更改 P005.3.1 的 20 个 Golden Case expected**。新增通用引擎有独立用例/版本基线；对旧输入的差异按设计分类，绝不通过修改预期伪装兼容。

## 4. 正式实施顺序（后续单独 Proposal；一项一项放行）

| 阶段 | 工作包 | 交付物 | 进入下一阶段的关口 |
| --- | --- | --- | --- |
| **P007** | 纯 TS 工艺 AST、类型契约、编译器、静态校验、无生产副作用 | 版本化 schema、编译输出、AC-01..05/11/12 的契约表达测试、错误码与文档 | 无 press/welder 专用分支；不变更现有生产计算/DB；由架构侧审查 |
| **P008** | 三值条件解释器 + 事件时间状态机 + 逻辑信号确认 | 10 算子、统一执行计划、阶段/动作/周期分离、负向和未知证据案例 | AC-01..08 的确定性结果及证据链；不得将 UNKNOWN 当 FALSE；不替换线上引擎 |
| **P009** | 同一内核接入在线/Replay + 版本化持久化和兼容迁移 | 配置历史、引擎版本门禁、Replay 只读/快照、旧版兼容、新旧结果对照 | 逐设备明确切换条件；历史可读、旧版可回放或明确不可复现；禁止双计算真源 |
| **P010** | 标准设备运营 + 人工业务输入 + OEE readiness 和计算 | 班次、状态、停机、计数、质量、损失、OEE 及四态就绪 | 无 MES 可完成正式 OEE 输入；缺数据不显示虚构数值；来源/确认/纠错审计成立 |
| **P011** | 配置产品化 + 外部集成 | 模板实例化、仿真/审批/生效、人工录入入口、ERPNext HTTP 适配及对账 | AC-01..12 端到端，新增第三类设备仅需配置；受控实厂验收后才宣称现场适用 |

编号 P007–P011 为**建议后续独立 Proposal 标识**，需要按实际仓库任务编号冲突检查和项目负责人批准才能使用；并非已经启动的任务。

### 4.1 为什么先 P007，再 P008

没有冻结的 AST 和静态验证，直接编写通用解释器会使运行时自定义语义重新漂移。P007 只定义机器可执行的**结构和验证**，不提供第二条生产业务路径；P008 才为被批准的结构实现确定性的语义执行。

### 4.2 为什么 OEE 不是第一项开发

现有业务对象虽已落库，却缺运行状态、生产数量、合格数与计划时间的消费和确认链。优先把传感器事实转成可靠阶段/动作/周期，并建立质量与就绪语义；其后再实现可独立于 MES 使用的 OEE。Point85 仅用于口径与分类参考。

## 5. P007 第一项可执行工程任务边界（供下一次授权）

**任务目标：** 在不触碰现有生产派生的条件下，建立受限、版本化、严格类型、设备无关的工艺配置定义和编译器。

**允许：** 新增独立纯 TS `src/models/process` 契约/编译模块及相应测试、样例配置、设计说明；复用 P004 类型与验证惯例。

**禁止：** 修改 `derive.ts`、既有 `RuleConfig` 行为、正式 DB schema、Replay、Golden Case expected、前端 Dashboard 或生产依赖；禁止自行增加 M1 算子或修改 Gate 1 冻结字段。

**必须证明：**

1. 第三类设备只通过新模板/角色/点位绑定即可构造合法编译计划，不添加 `EquipmentKind` 联合成员和专用派生分支。
2. 10 种条件的参数与引用按冻结 M1 校验；DAG 无环；未知角色、错误信号类型/单位、无效窗口、冲突有效期均返回稳定错误码。
3. 设备类型与物理通道地址不能决定工艺阶段和业务周期；同一 Role 可经设备实例绑定不同点位。
4. 输出 `CompiledProcessPlan` 是确定性的、不可变的；相同输入及明确排序产生相同摘要；引用版本完整。
5. 全部旧套件（包括 P005.3.1 原始差异分布）保持原状；在测试证据中区分基线“故意 FAIL”与回归失败。
6. 在模拟配置中表达 AC-01..05/11/12，不宣称 AC-06..10 已获得运行时支持；后者属于 P008–P010。

**验收材料：** Proposal、模块 API/Schema、编译验证矩阵、样例输入、真实执行记录、影响文件清单、Git SHA、Handoff。由架构侧独立审查后决定 P008，不自动推进。

## 6. P006 Gate 4 验收清单

| 条件 | 本设计对应 |
| --- | --- |
| 模块与权威接口明确 | §1–2 |
| Gate 1 契约不被替换或修改 | §2.2、§3 |
| Gate 2 缺口有针对性演进顺序 | §4 |
| Gate 3 复用决策生效 | §1、§4.2 |
| 历史快照、Replay 与 Golden Case 保护 | §3.2 |
| 设备独立配置与零代码目标具有验收条件 | §5 P007、§4 P011 |
| 没有新增生产代码/依赖 | 本 Gate 的发布边界 |
| 下一项工程任务可单独批准 | §5 |

## 7. 未决事项、不得误报

- **现场事实：** 钢圈厂 F-01…F-22 均 OPEN；压力机计件边界、采样精度、实际停机/质量输入没有现场确认。产品设计不替代 L5 证据。
- **工程决策：** 目标表结构/迁移 SQL、事件排序水位策略、配置审批权限、兼容切换时间由后续具体 Proposal 明确；本 Gate 不假装已经实施。
- **许可：** ERPNext 只通过独立 API 集成，不复制 GPL 源码；商业交付按实际分发形态确认合规。
- **Gate 3 事实更正：** Point85 `TimeCategory` 为 10 项，`TimeLoss` 10 类；`docs/handoffs/P006.md` 旧 §2.2 尚有 11 档残留，需文档整理更正。
- **阶段完成性质：** P006 完成表示**架构与实施规划获得批准**，不是通用执行引擎或 OEE 产品已经交付。
