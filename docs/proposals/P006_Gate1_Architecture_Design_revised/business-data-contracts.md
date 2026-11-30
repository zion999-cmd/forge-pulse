# P006 Gate 1 — 业务数据契约、质量与指标就绪性

**状态：ARCHITECTURE PROPOSED / 待批准**  
**不修改现有数据库、生产接口或 P005.3.1 的冻结 Golden Case。**

## 1. 统一时间、身份和来源契约

所有事实必须含 `factId`, `equipmentId`, `sourceKind`, `sourceRef`, `observedAt|occurredAt`, `receivedAt`, `quality`, `schemaVersion`，在适用时附 `clockDomain`, `timeQuality`, `evidenceEventIds`。信号原始观测另保留 `pointId`, `value`, `origin:'transition'|'snapshot'`, `sequence`, `dedupeKey`。

- `observedAt` 表示采集侧观测，不等于物理发生时刻；`receivedAt` 表示服务器接收（不是采集端重复填充的收到时间）。
- 数据来源：`sensor`, `plc`, `manual`, `mes`, `qms`, `erp`, `import`, `rule-derived`；来源必须可审核，不暗示绝对优先级。
- 存疑事件和缺口不能静默转为有效工艺事件；snapshot 不能触发动作开始/结束。
- 事件、配置、输出必须使用稳定 ID 和原有时间线关联；历史重算不覆盖原始事实。

## 2. 业务输入（目标接口，而非本阶段要实现的 API）

| 契约 | 必需字段 | 完整性与约束 |
|---|---|---|
| `ShiftFact` | `shiftId`, `lineId|equipmentId`, `startAt`, `endAt`, `timezone`, `sourceRef` | `[start,end)`，跨午夜使用 IANA 时区解释；支持计划休息/计划停机区间 |
| `ProductionContextFact` | `contextId`, `equipmentId`, `effectiveFrom`, `effectiveTo`, `productRef`, `idealCycleMs`, `sourceRef` | 计划节拍按产品/设备/模具或工单上下文生效；缺少时 Performance 不就绪 |
| `OperatingStateFact` | `stateId`, `equipmentId`, `state`, `startAt`, `endAt`, `sourceKind`, `confirmed` | 多来源冲突明确，UNKNOWN 不等于 STOPPED；不可由通信在线率替代 |
| `DowntimeReasonFact` | `downtimeId`, `equipmentId`, `startAt`, `endAt`, `reasonCode|null`, `sourceRef`, `confirmed` | 无原因可记录未分类停机，但不得自行填业务原因 |
| `ProductionCountFact` | `countId`, `equipmentId`, `contextId|null`, `window`, `quantity`, `unit`, `sourceKind`, `sourceRef` | 允许一循环 0..n 件，不把动作数默认当总产量；人工修订需审计链 |
| `QualityCountFact` | `qualityCountId`, `equipmentId`, `contextId|null`, `window`, `good`, `scrap|null`, `rework|null`, `sourceKind`, `sourceRef` | `good>=0`，若给出总产量则 `good<=total`；口径和统计窗口一致 |
| `SignalFact` | `pointId`, `observedAt`, `value`, `origin`, `quality`, `sourceRef` | 角色由配置绑定，传感器本身没有“下压”属性 |
| `BusinessConfirmation` | `confirmationId`, `targetFactId`, `actorId`, `decision`, `timestamp`, `reason` | 审批/驳回/纠错追加记录，不原地篡改历史 |

这些目标契约将尽量映射到 P004 `Shift*`, `ProductionContext`, `EquipmentOperatingState`, `DowntimeRecord`, `CountRecord`。Gate 2 只核查实现差异，不新增表。

## 3. 业务输出

| 输出 | 必需字段 | 适用约束 |
|---|---|---|
| `ConditionEvaluation` | `conditionId`, `truth`, `evaluatedAt`, `reasonCodes`, `evidenceEventIds` | `truth=TRUE|FALSE|UNKNOWN` |
| `PhaseInterval` | `phaseId`, `startAt`, `endAt|null`, `completedDurationMs|null`, `elapsedAtEvaluationMs`, `lifecycleStatus`, `evaluationStatus`, `confidence`, `profileVersionId`, `evidenceEventIds` | `endAt=null` 时 `completedDurationMs=null` |
| `ActionInterval` | `actionId`, `startAt`, `endAt|null`, `lifecycleStatus`, `evaluationStatus`, `completedDurationMs|null`, `elapsedAtEvaluationMs`, `evidenceEventIds` | 可观测动作区间≠工艺循环/产量 |
| `CycleInstance` | `cycleId`, `startAt`, `endAt|null`, `lifecycleStatus`, `evaluationStatus`, `completedDurationMs|null`, `elapsedAtEvaluationMs`, `profileVersionId`, `engineVersion`, `countCandidate|null`, `evidenceEventIds` | 产品产出由独立计数事实或经验证的 countingPolicy 生成 |
| `OperatingStateInterval` | `state`, `startAt`, `endAt|null`, `sources`, `confidence`, `conflictReason|null` | 不能将 phase=pressing 默认等于 RUNNING |
| `AnomalyRecord` | `code`, `severity`, `occurredAt`, `ruleVersionId`, `evidenceEventIds`, `provisional` | 未闭合的预警区别于最终异常 |
| `MetricEvaluation` | `metricId`, `value|null`, `readiness`, `missingInputs`, `formulaVersion`, `evaluationWindow`, `sourceRefs`, `explanation` | 无输入不可返回伪造的 0 |

**实例统一枚举：** `lifecycleStatus='active'|'complete'|'aborted'|'incomplete'|'unknown'`；`evaluationStatus='ok'|'anomaly'|'undetermined'`。生命周期与异常评价是两个正交维度。现有 `CycleRecord.status='ok'|'anomaly'|'incomplete'` 只允许通过明确适配转换为旧字段。

## 4. 五种不同的可信度概念

1. `eventQuality:'good'|'uncertain'|'bad'` — 原始事件自身可信度，不能仅由后续工艺规则覆写。
2. `timeQuality:{clockSource, calibrated:boolean, maxErrorMs:null|number, measuredAt|null}` — 时间精度；未标定时 `maxErrorMs=null`。
3. `intervalCompleteness:'complete'|'active'|'incomplete'|'unknown'` — 区间是否有足够观测证据。
4. `businessConfidence:'verified'|'conditional'|'unusable'` — 该派生结果用于何种业务的许可程度，必须附原因及证据。
5. `metricReadiness:'READY'|'ESTIMATED'|'INSUFFICIENT_DATA'|'INVALID'` — 指标数据是否齐全、是否满足完整性与一致性校验。

禁止简单将 `good` 等价于 `READY`：即使采集全好，如果没有班次、良品数量，OEE 仍为 `INSUFFICIENT_DATA`。

### 4.1 数据处理原则

- 缺口相交的动作区间可能 `unknown` 或 `incomplete`，不能用缺口时长冒充动作时长。
- 不可信工艺事件不能贡献未经确认的正式产量；历史数据仍保留并可做审计。
- 时间质量未标定只允许趋势级别评价，不承诺毫秒级机械精度。
- **不能因为采集缺口而自动扣除 OEE 计划生产时间分母**；分母来自已批准的班次及计划停机定义。缺口可能让指标无法就绪，是否具备估算口径必须明确标注。

## 5. OEE 计算标准契约

标准指标以同一设备、产品/工单上下文和闭合时间窗口为基础：

- `PlannedProductionTime = ScheduledWindow - ApprovedPlannedStops`。
- `RunTime = PlannedProductionTime - ConfirmedStopTime`，前提是停止/运行区间具备完整覆盖和一致状态口径；不允许拿通信在线率代替运行时间。
- `Availability = RunTime / PlannedProductionTime`。
- `Performance = IdealCycleTime * TotalCount / RunTime`，同一窗口/产品上下文下的理想周期按有效版本归属；多产品应按各自的理想周期时长求和。
- `Quality = GoodCount / TotalCount`。
- `OEE = Availability * Performance * Quality`。

统一处理 `denominator=0` 为 `INVALID` 或 `INSUFFICIENT_DATA`（按原因区分），不产生 NaN/Infinity；校验计数非负、良品数不超过总数、窗口不重叠且来源可信。三要素有一个不就绪则 OEE 数值必须 `null`。

**来源中立：** 人工、MES、QMS 或 PLC 输入均可在被确认、满足一致性要求后用于 OEE。MES 非必需；质检系统也非唯一来源。

## 6. 输入就绪样例

| 场景 | OEE 输出 |
|---|---|
| 仅有 7 个 DI 与通信状态 | `INSUFFICIENT_DATA`, `value=null`, 缺班次/状态/节拍/产量/良品输入 |
| 有运行状态、班次、节拍、数量，缺良品 | 三要素中 Quality 不就绪；OEE `value=null` |
| 有经确认的人工全部输入 | 可以 `READY`；审计显示人工来源及确认身份 |
| 使用估算产量/未标定时间 | 若标准口径允许则 `ESTIMATED`，不得当正式 OEE 发布 |
| 良品数大于产量/状态区间重叠冲突 | `INVALID`，保留冲突证据 |

## 7. 不在 Gate 1 决定的现场参数

真实阈值、采样误差、压力机周期计件关系、上死点信号、停机原因分类等仍是 `FIELD_UNVERIFIED`。产品架构设计允许这类参数配置，但**不替现场赋予事实值**。
