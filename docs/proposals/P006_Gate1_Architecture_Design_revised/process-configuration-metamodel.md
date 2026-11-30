# P006 Gate 1 — 工艺配置元模型

**状态：ARCHITECTURE PROPOSED / 待批准**  
**核心目标：设备类型与传感器不得决定工艺语义；使用端在标准条件范围内零代码配置。**

## 1. 层次与对象关系

`AcquisitionChannel → SignalBinding → SignalPoint → RoleBinding → ProcessSignalRole → ConditionDefinition → ProcessPhaseDefinition → ActionDefinition / ProcessCycleDefinition → MetricDefinition`

`ProcessTemplate` 包含可重用的角色、条件、阶段、动作、周期及状态规则；`ProcessProfileVersion` 是某模板的不可变发布快照；`EquipmentProcessAssignment` 通过 `[effectiveFrom,effectiveTo)` 将版本绑定至设备。`ProcessTemplate` 不是设备实例，模板修改不自动修改既有已发布设备实例。

### 1.1 开放角色与持久化归属（冻结约束）

- `ProcessSignalRole` 的最小字段：`roleKey:string`, `name:string`, `signalType:'boolean'|'number'|'enum'`, `required:boolean`；可选 `unit:string`, `description:string`。`roleKey` 在同一个 `ProcessProfileVersion` 中唯一，属于业务模板的不可变版本内容；不是物理点位属性。
- `RoleBinding` 的目标字段：`bindingId:string`, `equipmentId:string`, `profileVersionId:string`, `roleKey:string`, `pointId:string`，对应设备对已发布业务角色的点位绑定；同设备/版本/角色必须唯一，角色的信号类型与点位数据类型必须匹配。
- **复用现有持久化**：P004 `SignalRoleBinding` 已有 `role:string` 与设备/版本/点位绑定，作为优先映射对象；`profileVersionId` 与旧 `ruleVersionId` 的过渡关系由 Gate 2 查证，不在此预设迁移 SQL。角色定义的权威载体为版本化 `ProcessProfileVersion` 内容，不要求单独建角色表。
- `domain/acquisition.ts` 的 `SignalRole` 四值联合及 `SignalPointConfig.role` 是旧兼容字段，**不得**约束新模板的开放 `roleKey`。新业务角色不绑定 `press`/`welder` 类别。

**部署前提：** 现有 P004 规则版本及角色绑定继续保留；新模型经适配编译成现有运行时所需结构直至统一引擎验收，不允许并行形成两套生产判定真源。

## 2. 五类定义及精确字段

### M1 `ConditionDefinition`

必需字段：`conditionId:string`, `type:ConditionType`, `arguments:object`, `onUnknown:'propagate'|'block'|'diagnose'`, `schemaVersion:integer>=1`；可选 `description`, `qualityRequirement`, `clockDomain`。版本属于 `ProcessProfileVersion`，条件自身不得有可变的生效状态。

| type | arguments 必需字段 | 值域与判定 |
|---|---|---|
| `edge` | `role:string`, `direction:'rising'|'falling'` | 仅 `origin=transition` 可触发，snapshot 不可触发 |
| `level` | `role:string`, `equals:boolean|number|string` | 用最后可靠状态判断，缺口/陈旧为 UNKNOWN |
| `threshold` | `role:string`, `operator:'gt'|'gte'|'lt'|'lte'|'between'`, `value:number`, `upper?:number` | 数值角色需配置单位和标定，between 为含边界 |
| `and` | `conditions:string[] (>=2)` | 三值 AND；FALSE 支配 UNKNOWN |
| `or` | `conditions:string[] (>=2)` | 三值 OR；TRUE 支配 UNKNOWN |
| `not` | `condition:string` | UNKNOWN 不可取反为 TRUE |
| `held-for` | `condition:string`, `durationMs:integer>0` | 有效真值连续持续，缺口使区间 UNKNOWN |
| `within` | `trigger:string`, `target:string`, `windowMs:integer>0` | 触发后窗口内目标出现；缺口覆盖则 UNKNOWN |
| `sequence` | `conditions:string[] (>=2)`, `windowMs:integer>0` | 严格按事件时间顺序，不允许乱序自行制造事实 |
| `missing-after` | `trigger:string`, `target:string`, `deadlineMs:integer>0` | 仅窗口闭合且证据完整时才可判断缺失；证据不足为 UNKNOWN |

禁止无界递归与循环依赖；条件引用必须形成 DAG。每个时间运算明确使用 `observedAt`，保留 `receivedAt`、最大事件乱序容忍窗口与不可判定理由。支持有界迟到数据后重新评估；不因处理超时宣称业务完成。

条件结果为 `TRUE / FALSE / UNKNOWN`，同时产出 `reasonCodes[]`, `evidenceEventIds[]`, `evaluatedAt`。`UNKNOWN` 非正常否定。

### M2 `ProcessPhaseDefinition`

必需字段：`phaseId`, `name`, `startConditionId`, `endConditionId`, `completionPolicy:'strict'|'allow-inferred-end'`, `timeoutPolicy:'mark-incomplete'|'raise-provisional-anomaly'`, `observability:'direct'|'inferred'|'unobservable'`, `metricDefinitionIds[]`；可选 `abortConditionId`, `maxDurationMs`, `requiredEvidenceRoles[]`。

派生 `PhaseInterval` 必含：`phaseId`, `startedAt`, `endedAt:null|number`, `elapsedAtEvaluationMs`, `completedDurationMs:null|number`, `lifecycleStatus:'active'|'complete'|'aborted'|'incomplete'|'unknown'`, `evaluationStatus:'ok'|'anomaly'|'undetermined'`, `inferred:boolean`, `quality`, `evidenceEventIds[]`, `profileVersionId`。

**不允许**未闭合区间用 `completedDurationMs` 表示至今历时；其值必须为 `null`。

### M3 `ActionDefinition` / `ProcessCycleDefinition`

- `ActionDefinition`：`actionId`, `name`, `startConditionId`, `endConditionId`, `requiredPhaseIds[]`, `countable:boolean`, `evidencePolicy`, `overlapPolicy:'reject'|'mark-ambiguous'|'allow-distinct-instance'`。
- `ProcessCycleDefinition`：`cycleId`, `name`, `startConditionId`, `completionConditionId`, `requiredActionIds[]`, `optionalActionIds[]`, `incompletePolicy`, `countingPolicy:'none'|'candidate'|'requires-confirmation'`, `quantityPerCycle?:number`, `overlapPolicy`, `evidencePolicy`。
- `ActionInterval` 与 `CycleInstance`：`startAt`, `endAt|null`, `lifecycleStatus:'active'|'complete'|'aborted'|'incomplete'|'unknown'`, `evaluationStatus:'ok'|'anomaly'|'undetermined'`, `completedDurationMs|null`, `elapsedAtEvaluationMs`, `evidenceEventIds[]`, `profileVersionId`, `engineVersion`, `countCandidate|null`（`countCandidate` 仅周期适用）。
- 统一语义：`lifecycleStatus` 代表区间生命周期；`evaluationStatus` 代表规则评价，二者不得合并。旧 `CycleStatus='ok'|'anomaly'|'incomplete'` 仅为兼容投影；缺少终点时 `completedDurationMs=null`。

缺乏工厂确认时，压力机 `bottom.falling` 只能作为一种**可配置的可观测动作区间终点示例**，不得在产品内核中写死为产品完成或计件边界。焊弧开始/结束同理。

### M4 `OperatingStateDefinition`

必需字段：`stateKey:string`, `name`, `entryConditionId`, `exitConditionId`, `priority:integer`, `sourcePolicy:'authoritative'|'prefer-confirmed'|'report-conflict'`, `unknownPolicy:'unknown'|'hold-with-stale-flag'`, `evidenceRequirement`。标准状态键可选 `RUNNING`, `IDLE`, `STOPPED`, `FAULT`, `UNKNOWN`，允许模板新增细分状态，但汇总状态须映射到标准五态之一。

**冲突决策：** PLC 或人工并非无条件最高权威。按该工厂发布的来源策略与确认状态执行；无法解决的跨来源冲突一律 `UNKNOWN` + 原始证据，禁止后写覆盖先写。

### M5 `BusinessMetricDefinition`

**权威来源与兼容界限**：目标 B06 `BusinessMetricDefinition` 优先扩展 `domain/oee.ts` 的 `MetricDefinition/MetricRuleVersion`。`src/models/types.ts` 同名 `MetricDefinition` 中的 `equipmentKind` 仅用于旧展示/报表适配，不属于标准业务指标的必需字段，也不得限定标准公式注册表。

必需字段：`metricId`, `name`, `unit:'ms'|'count'|'ratio'|'percent'`, `formulaKey:string`, `inputRequirements:MetricInputRequirement[]`, `timeAggregation`, `qualityPolicy`, `publicationPolicy:'internal-estimate'|'confirmed-only'`。`formulaKey` 只能来自产品认可的标准指标计算器注册表；普通用户不能注入脚本表达式。

`MetricInputRequirement`：`factType`, `acceptedSources[]`, `minConfidence`, `required:boolean`, `matchingContext`；`MetricEvaluation`：`metricId`, `value:number|null`, `readiness:'READY'|'ESTIMATED'|'INSUFFICIENT_DATA'|'INVALID'`, `missingInputs[]`, `sourceRefs[]`, `formulaVersion`, `evaluationWindow`, `explanation`。

缺少必需字段时 `value=null`；不能用 0 代替未知。

## 3. 抖动、质量、计时、规则版本的统一语义

- **去抖属于信号条件解释的前置环节**：原始事件始终保留，状态转换只能消费已经按规则确认的逻辑变化；检测到原始回跳可以生成诊断，不应默认多生成动作/产量候选。不同采样模式（轮询/边沿捕获）必须分别声明可观测能力。
- **有效边沿时间**：保留 `rawObservedAt`、`confirmedAt`、`timestampPolicy:'raw-observed'|'confirmation-time'` 和实际时间质量；严禁声称确认时间等于物理发生时间。具体策略在实现 Proposal 中按场景验证。
- **规则版本**：设备绑定有效区间半开、不可重叠；阶段/周期默认采用起始时刻有效的配置快照，跨版本期按起点版本完成，不在半程静默变更。若显式配置 `interrupt-on-version-switch`，需产生中断记录而非偷偷重算。
- **时间质量**：采集时间戳来源与可校准误差可分字段记录；未知误差不填伪精度。
- **缺口与 UNKNOWN**：直接观测的两端若被通信缺口覆盖，不允许推断为可靠完成；定时缺信号也只能在确认观察窗口完整后判定。

## 4. 配置发布生命周期

`DRAFT → VALIDATED → SIMULATED → APPROVED → PUBLISHED → EFFECTIVE → SUPERSEDED`

另有 `REJECTED`、`WITHDRAWN`。逻辑阶段不意味着必须新增七张表；Gate 2 应映射到现有 `ConfigStore` 的 `draft/active/archived/rejected`，识别缺少的审批、仿真和时间生效保障。

- 校验：角色存在、信号类型匹配、条件 DAG、持续时间合法、跨规则版本与设备绑定不重叠、外部事实来源匹配。
- 仿真：用已冻结输入与独立预期评估新规则，保存差异报告；FAIL 可供评审但不能自动改 expected。
- 发布：内容摘要、审批身份、生效区间、回滚版本；历史修改必须形成新版本。
- 回滚：追加新版本使旧配置重新生效，保留旧审计与派生结果。

## 5. 12 个 AC 的架构判据

| AC | 必须由哪些配置能力表达 |
|---|---|
| AC-01 压力机 2 点 | 2 个角色 + 下压/到底的 start/end 条件 + 动作定义 |
| AC-02 压力机新增上死点 | 新角色绑定 + 回程阶段，不改事件契约 |
| AC-03 焊弧 1 点 | 1 个角色 + rising/falling + 弧段，不虚构装夹 |
| AC-04 增加门位/盖板 | 追加条件和阶段，旧规则版本仍可 Replay |
| AC-05 第三类设备 2 点 | 使用通用模板和配置定义动作，无新增设备类型派生分支 |
| AC-06 抖动 | 原始事实保留，逻辑边沿防止伪周期 |
| AC-07 通信缺口 | UNKNOWN/INCOMPLETE + 数据质量证据 |
| AC-08 规则变更 | 起点版本归属 + 不可变快照与 Replay |
| AC-09 无 MES OEE | 人工班次/产量/质量 + 可信状态 + 标准公式 |
| AC-10 缺输入 | MetricEvaluation.value=null，缺失项明确 |
| AC-11 换 IO 模块 | 更新 SignalBinding 生效区间，不改 SignalPoint 身份 |
| AC-12 错配置 | 在 VALIDATED 前返回可定位的编译错误 |

本阶段是**契约表达能力的设计验收**，不是声称运行时已经实现 AC-01..12。
