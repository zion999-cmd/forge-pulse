# P006 Gate 1 — 架构决策、源码映射期望与未决事项

**状态：DECISIONS PROPOSED / 等待项目负责人批准成为冻结基线**  
**设计：ChatGPT；证据输入：P005.3.1 与 Pi 的 `p006-gate2-readiness.md`（62dbfa8）；Pi 不拥有决策权。**

## 1. 已设计、待批准的架构决策

| ID | 决策 | 理由 | 对现有架构的影响 |
|---|---|---|---|
| AD-01 | **维持现有 TypeScript + PostgreSQL 事实链与唯一正式派生来源**，先做契约再迁移 | 已有稳定采集/去重/Replay 证据 | 不重写 `derive.ts`，不立刻换 DB |
| AD-02 | 传感器只描述观测能力；业务角色仅由 `ProcessSignalRole` 与 `RoleBinding` 定义和绑定；`roleKey:string` 为开放词汇 | 支持同点不同工艺、增加/更换传感器 | 扩展现有 `signal_role_binding` 的 `role` 字符串契约；旧 `SignalRole` 四值联合与 `SignalPointConfig.role` 均退为兼容字段，不能限制业务角色 |
| AD-03 | 采用设备无关的 `ProcessTemplate` + 不可变 `ProcessProfileVersion` | 新设备标准配置零代码；历史可重算 | 新增模型，复用 P004 `RuleVersion` 及绑定身份 |
| AD-04 | 配置条件为**受限、确定性、三值逻辑的声明式 AST** | 禁止缺口推断为 false，降低脚本安全与维护成本 | 未来编译成统一执行计划，不运行客户脚本 |
| AD-05 | `PhaseInterval`、`ActionInterval`、`CycleInstance`、产量与良品是**不同事实语义** | 解决 Gate2 A/B 与错误计件风险 | `CycleRecord` 作为兼容投影，不能直接担当全部含义 |
| AD-06 | 设备运行状态与工艺阶段分离，状态冲突显式暴露 | 避免“有动作=运行、有在线=稼动” | 沿用 P004 OEE 状态对象，新增运行时判定契约 |
| AD-07 | 原始事件质量、时间质量、区间完整度、业务可信度、指标就绪性分别建模 | Gate2 D 与 Gate4 误用风险 | 不再仅依赖一个 `quality` 字段 |
| AD-08 | 规则版本采用设备/时间轴绑定，跨周期默认以**起点有效规则**完成 | 保持历史归属和 Replay 确定性 | 保留 P004 RuleTimeline，统一实时派生和 Replay 选择规则 |
| AD-09 | 人工业务输入作为标准数据源，与 MES/QMS/ERP 适配并列 | 服务无 MES 工厂 | 不强制采购 MES 才能计算 OEE |
| AD-10 | OEE 为标准业务模块，须经 readiness 门禁，不用占位数值 | 防止假 OEE | 现有 OEE 数据结构可复用，计算后续开发 |
| AD-11 | 配置生命周期重用现有 `ConfigStore`，补模板实例化/发布前仿真/时间有效性/审批 | 避免双套配置系统 | 不另立独立管理真源 |
| AD-12 | 工厂零代码配置限于受支持的条件操作符及标准业务模块；复杂算法经审批插件化 | 控制产品复杂度及稳定性 | 插件不可被普通配置直接执行任意代码 |

## 2. Q1–Q14 逐项裁决

| 问题 | Gate 1 设计答复 |
|---|---|
| Q1 五类语义 | AD-05，阶段/动作/周期/生产量/良品量严格分开 |
| Q2 周期闭合 | `ProcessCycleDefinition.completionConditionId` 定义；物理点位不承载闭合规则 |
| Q3 未闭合 | 阶段、动作、周期实例统一采用 `lifecycleStatus:'active'|'complete'|'aborted'|'incomplete'|'unknown'`；未闭合时 `completedDurationMs=null`，另输出 `elapsedAtEvaluationMs`；`ok/anomaly` 属独立 `evaluationStatus`，不是生命周期状态 |
| Q4 抖动 | 保留 raw 事实；逻辑有效边沿必须经条件层判定才允许切分动作；不假设轮询能抓到短抖动 |
| Q5 可信度 | 分为 Event/Time/Completeness/Business/Metric 五维，绝不以单一质量标志推断 OEE 可用 |
| Q6 规则版本 | `[from,to)` 生效，起点规则快照完成当前周期；切换中断需显式策略 |
| Q7 三值 | 条件运算使用 TRUE/FALSE/UNKNOWN，缺口、陈旧或无法验证时 propagate UNKNOWN |
| Q8 条件模型 | M1 十类受限条件，AST DAG，确定性、角色绑定、结果证据 |
| Q9 阶段模型 | M2 start/end/abort、completion/timeout、direct/inferred、单独 active elapsed |
| Q10 状态模型 | M4 多源来源策略，冲突显式 UNKNOWN，不按最后写入覆盖 |
| Q11 指标就绪 | M5 `READY/ESTIMATED/INSUFFICIENT_DATA/INVALID`，value nullable；领域指标定义以 B06 `BusinessMetricDefinition` 为权威，旧设备类型专用指标仅兼容 |
| Q12 业务输入 | 标准人工、MES、QMS、PLC 等适配；来源/确认/更正审计，不做完整 MES |
| Q13 配置生命周期 | 复用已有 draft/activate/rollback；增加模板/实例、验证、模拟、批准和生效区间检查 |
| Q14 IO 更换 | SignalPoint 身份稳定，SignalBinding 生效区间变更，历史按当时绑定解释 |

## 3. Gate 2 对象映射的**期望关系**（核查目标而非已确认实现）

| 新目标模型 | 现有概念 | 期望关系 | 核查重点 |
|---|---|---|---|
| Factory/Workshop/ProductionLine/EquipmentType/Equipment/Assignment | `domain/resources.ts` 对应六实体 | RETAIN | 现有表、归属时间线、消费路径 |
| Collector/Endpoint/Channel/SignalPoint/SignalBinding | `domain/acquisition.ts` 五实体 | RETAIN + EXTEND | `SignalPointConfig` 兼容与物理绑定被谁消费 |
| ObservedEvent / CommunicationInterval | `types.ts` SignalEvent/CommEvent、DataGap | RETAIN + EXTEND | event-time、server receivedAt、缺口追溯 |
| ProcessTemplate / ProcessProfileVersion | RuleDefinition/RuleVersion/RuleImplementation | EXTEND | 定义范围、模板实例、生效版本与编译路径 |
| ProcessSignalRole / RoleBinding | `SignalRoleBinding`（`domain/rules.ts` 的 `role:string`）、旧 `SignalRole` 四值联合（`domain/acquisition.ts`） | EXTEND + COMPAT_ONLY | `ProcessSignalRole` 以模板内 `roleKey:string` 定义，版本随 `ProcessProfileVersion`；`RoleBinding` 复用现有 `signal_role_binding.role:string`（保留设备/版本/点位绑定），旧 `SignalRole` 四值联合只用于旧代码兼容；新配置不得由该联合限制 |
| ConditionDefinition | `derive.ts` 内的隐含判断 | MISSING | 声明条件 AST、编译验证、三值 |
| ProcessPhaseDefinition | 现有五字段 ProcessPhaseDefinition | EXTEND | start/end/abort、质量及结束策略 |
| ActionDefinition / ActionInterval | `CycleRecord`, `ProcessPhaseRecord` | SPLIT | 动作区间与生产循环解耦，历史兼容 |
| ProcessCycleDefinition / CycleInstance | Press/Welder RuleConfig + CycleRecord | SPLIT + COMPAT_ONLY | 业务口径不由设备类别决定 |
| OperatingStateDefinition / OperatingStateInterval | `domain/oee.ts` EquipmentOperatingState | EXTEND | 来源冲突与历史运行态 |
| DowntimeReason/DowntimeRecord | `domain/oee.ts` 对应对象 | RETAIN + EXTEND | 停机时长覆盖、确认与原因来源 |
| ShiftDefinition/ShiftInstance/ProductionContext | `domain/oee.ts` 对应对象 | RETAIN + EXTEND | 时间归属、理想节拍版本 |
| ProductionCount/QualityCount | CountRecord | SPLIT | 总数/良品来源与双重计数 |
| BusinessMetricDefinition/MetricRuleVersion | `domain/oee.ts` 的 `MetricDefinition`（5 字段）及 `MetricRuleVersion` | EXTEND | B06 业务指标权威定义；扩展标准 formula registry、输入需求、readiness、口径历史；无强制设备类别绑定 |
| Legacy metric presentation | `src/models/types.ts` 的 `MetricDefinition`（带 `equipmentKind:'press'|'welder'`） | COMPAT_ONLY | 保留旧报表/演示类型适配，不属于 B06 正式指标定义；不将 `equipmentKind` 复制到标准指标契约 |
| MetricEvaluation / InputRequirement | `metricReadiness()`（布尔+缺字段） | EXTEND + MISSING | nullable value、四态结果、来源链 |
| Process instance version/replay evidence | `ruleTimeline`, ReplayManifest, config audit | RETAIN + EXTEND | 快照与 engineVersion、跨版本正确性 |
| SourceMapping / ImportReconciliation | 现有 IngestionService | MISSING | 人工/MES 输入独立契约及去重审计 |

**词汇：** `RETAIN` 直接保留；`EXTEND` 扩展；`SPLIT` 拆分语义；`COMPAT_ONLY` 旧字段只作适配；`MISSING` 尚待实现。Pi 应逐项核查上述期望是否和当前源码一致，不能凭自己的偏好更改目标模型。

## 4. Gate 1 冻结前已裁决的契约一致性（架构侧）

- **C-01 开放角色**：`ProcessSignalRole` 的最小字段为 `roleKey:string`, `name:string`, `signalType:'boolean'|'number'|'enum'`, `unit?:string`, `required:boolean`, `description?:string`；以 `ProcessProfileVersion` 作为版本范围。设备实例的绑定以 `RoleBinding{bindingId,equipmentId,profileVersionId,roleKey,pointId}` 为目标契约；复用现有 `SignalRoleBinding` 的持久化和历史身份，`profileVersionId → ruleVersionId` 的迁移映射仅待 Gate 2 核查。角色定义暂不指定独立新表，版本化定义应保存在不可变的 profile 内容中。
- **C-02 同名指标**：标准业务定义是 B06 `BusinessMetricDefinition`；现有 `domain/oee.ts` 的 `MetricDefinition/MetricRuleVersion` 作为扩展来源。`types.ts` 的同名 `MetricDefinition` 含设备类别绑定，仅作兼容投影（`COMPAT_ONLY`）。Gate 2 不得把它归入标准业务模型。
- **C-03 生命周期**：实例统一用 `lifecycleStatus=active|complete|aborted|incomplete|unknown`。`evaluationStatus=ok|anomaly|undetermined` 是另一个正交字段，允许在 complete 或 incomplete 下按已获证据给出评价，但不得虚构完成时间；旧 `CycleStatus` 为兼容字段。

## 5. 未决问题与明确边界

### U-01 现场事实（Gate 1 不替工厂批准）

压力机传感器实际位置、上死点边沿、1 次动作对应几件产品、真实异常阈值、停机状态来源、时钟误差及焊接多弧工艺。均为 `FIELD_UNVERIFIED`，不阻塞**架构设计**，但阻塞对应指标正式发布。

### U-02 工程实现细节（Gate 2 查证、后续实施 Proposal 决定）

目标模型落库表结构、兼容迁移 SQL、引擎替换分批顺序、条件执行时间复杂度、迟到事件水位线细节、配置发布 API 路由和认证授权；Pi 在 Gate 2 只登记差距与技术约束，不自行选择。

### U-03 开源候选（P006 Gate 3 单独决策）

Point85/OEE、ERPNext/MES、CEP/规则引擎、工业协议、BI/时序数据等是否 Adopt/Adapt/Build/Integrate/Reject，必须基于许可证、维护、确定性与集成成本证据决定；不预设更换现有 TS/PG 核心。

## 6. 审批及冻结条件

- 本文件和另三份 Gate 1 设计文档经项目负责人批准后，以同一内容摘要及 Git commit 冻结。
- 目前是 ChatGPT 交付的**架构设计候选基线**，并未写入 Git 仓库，不可标识为已批准生产规范。
- Pi Gate 2 只能对冻结版本做源码事实映射，按 `RETAIN/EXTEND/SPLIT/COMPAT_ONLY/MISSING` 给出证据，不得修改业务规则、领域模型、数据库或 20 个 Golden Case 预期。
