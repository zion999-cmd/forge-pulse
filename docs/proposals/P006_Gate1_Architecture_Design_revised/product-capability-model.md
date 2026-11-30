# P006 Gate 1 — 标准业务能力模型

**状态：ARCHITECTURE PROPOSED / 待项目负责人批准**  
**设计责任：ChatGPT；执行核查：Pi**  
**现有源码参考：62dbfa8863f9584a5c5d2ee89790e666f378da7d，生产基线 06df594b354d84897a30766034d53e3c930af4ca**

## 1. 产品边界与目标

ForgePulse 定位为**设备运营事实、可配置工艺解释和标准 OEE/绩效分析**产品，不是通用 PLC 控制器，也不是覆盖 BOM、MRP、工单派工、库存和全流程质检的完整 MES。

- **标准业务能力完整**：阶段、动作、周期、状态、停机、计数、质量、班次、OEE、损失分析、追溯等由产品内置；客户不得被要求编写代码。
- **现场语义配置化**：使用设备模板、信号角色绑定、有限条件表达式、参数和数据来源映射交付。低频复杂定制通过经审查的插件实现，不等同于零开发标准能力。
- **无 MES 可独立使用**：人工输入可提供班次、计划停机、理想节拍、总产量与质量数量；对输入可信度和确认流程负责。
- **证据受约束**：物理事实 ≠ 工艺推断 ≠ 产品完成 ≠ 产量 ≠ 合格数量；不可观测时输出 UNKNOWN/INSUFFICIENT_DATA，而不伪造。

## 2. 八个业务域及目标对象（ID 为 Gate 2 逐项核查范围）

| 业务域 | 目标对象（每项为逻辑模型，不承诺一对象一数据库表） | 必需功能与边界 |
|---|---|---|
| B01 设备资源 | `Factory`, `Workshop`, `ProductionLine`, `EquipmentType`, `Equipment`, `EquipmentAssignment` | 稳定设备身份、历史归属与工厂时区；不写 PLC |
| B02 采集事实 | `Collector`, `AcquisitionEndpoint`, `AcquisitionChannel`, `SignalPoint`, `SignalBinding`, `ObservedEvent`, `CommunicationInterval` | 采样、来源、时间、质量、去重、缺口；不写工艺完成语义 |
| B03 工艺解释 | `ProcessTemplate`, `ProcessProfileVersion`, `ProcessSignalRole`, `RoleBinding`, `ConditionDefinition`, `ProcessPhaseDefinition`, `ActionDefinition`, `ProcessCycleDefinition`, `ProcessInstance`, `PhaseInterval`, `ActionInterval`, `CycleInstance`, `AnomalyRecord` | 条件与生命周期语义由版本化配置定义；派生输出须附证据 |
| B04 设备运营 | `OperatingStateDefinition`, `OperatingStateEvidence`, `OperatingStateInterval`, `DowntimeReasonDefinition`, `DowntimeRecord` | 状态/停机多源冲突明确、人工确认；不承担完整 CMMS |
| B05 生产上下文 | `ShiftDefinition`, `ShiftInstance`, `ProductionContext`, `ProductionCount`, `QualityCount`, `BusinessConfirmation` | 班次、计划、产品与工单引用、产量/合格量；不拥有完整 MES 工单与质检工作流 |
| B06 OEE 与绩效 | `BusinessMetricDefinition`, `MetricRuleVersion`, `MetricInputRequirement`, `MetricEvaluation`, `LossClassification` | 标准公式、来源及就绪检查；无输入不计算 |
| B07 数据产品 | `EvidenceReference`, `ReplayManifest`, `DerivedResultVersion`, `AuditRecord`, `QueryContract` | 原始证据、规则/引擎版本、历史对比；不另造第二个报表算法 |
| B08 外部集成 | `SourceMapping`, `BusinessFactImport`, `IntegrationAdapter`, `ImportReconciliation` | 人工、PLC、MES、QMS、ERP 等作为事实来源；明确主数据所有者、幂等与冲突处理 |

**说明：** `ObservedEvent` 是逻辑接口，沿用现有 `SignalEvent`/`CommEvent` 契约。`BusinessConfirmation`、`MetricEvaluation`、`ProcessInstance` 等是目标业务对象，Gate 2 核查其是否已有对应实现，不允许 Pi 自行增加表。

## 3. 最小字段规则（所有历史实体共通）

- 业务定义实体：`id`, `code`, `name`, `schemaVersion`, `metadata?`。
- 业务信号角色：`ProcessSignalRole{roleKey,name,signalType,required,unit?,description?}` 存在于不可变的 `ProcessProfileVersion` 模板内容；实例 `RoleBinding{bindingId,equipmentId,profileVersionId,roleKey,pointId}` 复用 P004 角色绑定路径。旧四值 `SignalRole` 不是新的业务角色枚举。
- 指标权威模型：`BusinessMetricDefinition` 以 `domain/oee.ts` 的 `MetricDefinition` 及 `MetricRuleVersion` 为扩展来源；`types.ts` 中带 `equipmentKind` 的同名定义是旧报告兼容投影，不得污染通用指标模型。
- 区间实例统一字段：`lifecycleStatus:'active'|'complete'|'aborted'|'incomplete'|'unknown'` 与 `evaluationStatus:'ok'|'anomaly'|'undetermined'` 分离，前者描述生命周期、后者描述评价结果。
- 业务定义版本：`versionId`, `definitionId`, `effectiveFrom`, `effectiveTo?`, `revision`, `status`, `contentDigest`, `createdAt`, `createdBy`。生效区间统一 `[from,to)`；已发布内容不可原地改写。
- 事实记录：`factId`, `equipmentId`, `occurredAt|interval`, `sourceKind`, `sourceRef`, `quality`, `evidenceEventIds[]`, `recordedAt`, `revision`。手工事实必须保留确认人与更正链。
- 派生记录：`derivedId`, `equipmentId`, `ruleVersionId`, `engineVersion`, `evidenceEventIds[]`, `evaluationAt`, `completeness`, `confidence`, `resultRevision`。不得覆盖原始事实。
- 外部系统可用字符串引用，禁止未经授权复制完整工单、质检与仓储事务。

## 4. 关键语义分隔（绝不合并）

| 对象 | 定义 | 可以生成什么 | 不能自动代表什么 |
|---|---|---|---|
| `PhaseInterval` | 一个工艺阶段的可观测/推断区间 | 阶段时长与异常 | 独立设备运行时间 |
| `ActionInterval` | 一次动作的证据起止区间 | 动作次数与动作耗时 | 完整工艺循环/合格品 |
| `CycleInstance` | 配置定义的完整工艺循环 | 周期耗时、候选完成事件 | 产品件数 |
| `ProductionCount` | 有来源与计数口径的产出事实 | 总件数 | 合格数量 |
| `QualityCount` | 有来源的良品/不良品事实 | Quality 所需数量 | 自动推断合格产品 |

`CycleInstance` 允许映射 0..n 件，但只有已配置且验证的 `countingPolicy` 才能产生候选计数；正式产量需有可信来源或人工确认。设备状态 `RUNNING` 不由某个工艺阶段名称直接推导，除非存在已发布的状态映射规则和足够证据。

## 5. 标准业务能力的实现优先级

- **P0 — 工艺内核契约**：信号角色、条件、阶段、动作、周期、时间质量、可信度、规则版本、Replay，保持现有事实链不退化。
- **P1 — 可配置运营业务**：运行状态、停机、班次、人工输入、产量与质量数量、指标就绪性、OEE 基本计算和损失分类。
- **P2 — 集成与行业扩展**：MES/QMS/ERP/CMMS 适配、设备模板库、报表、复杂统计与告警扩展。
- **后续独立阶段**：AI 只读查询及受控动作。

这里的优先级不授权 P006 编码。P006 是架构冻结阶段。

## 6. Gate 2 核查标准

对每个上述对象：标记 `RETAIN`, `EXTEND`, `SPLIT`, `COMPAT_ONLY`, `MISSING`；记录现有定义、使用位置、数据表/无表、消费路径、测试证据和迁移影响。**不能以“有数据表”代替“业务能力已实现”。**
