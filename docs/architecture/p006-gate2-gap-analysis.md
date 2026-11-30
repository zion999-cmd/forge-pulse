# P006 Gate 2 — 现有实现差距核查

**阶段：** P006 · Gate 2（现有实现差距核查）
**对照基线：** `docs/P006-GATE1-FREEZE.md`（v1，内容提交 `cf8eb5c`）
**扫描基线：** `4011b3c`（本文件提交前的工作树）
**角色：** Pi 只做**事实核查**；不设计模型、不修改代码、不决定技术路线（P006 §11、§14）
**标记词：** `RETAIN` / `EXTEND` / `SPLIT` / `COMPAT_ONLY` / `MISSING`

---

## 0. 方法与口径

### 0.1 核查手段（可复现）

| 手段 | 命令/方式 |
| --- | --- |
| 类型与对象 | 枚举 `src/models/types.ts`、`src/models/domain/*.ts` 的 `export interface/type`，统计顶层字段 |
| 持久化 | 解析 `server/db/schema.postgres.sql` 与 `schema.sqlite.sql`（各 37 表，P004 **S1** 断言两方言 348 列一致，实测 12/12 通过） |
| 消费路径 | 追踪 `server/src/api/index.ts` 启动链与 `deriveEquipment()` 入参，判断对象是否进入运行时派生 |
| 写入路径 | `server/src/db/plantRepository.ts`（`applyPlantConfig` 及各 `upsert*`） |
| 测试证据 | `npm run verify:p002…p005.3.1` 九套 + Acceptance，逐一记录覆盖对象 |
| 缺口判定 | 对目标对象名在 `src/`、`server/src/`（排除 `verify/`）与两份 schema 中检索；无类型且无表且无消费路径 → `MISSING` |

### 0.2 两条硬口径（防止误判）

1. **有表 ≠ 已实现**：`rule_template` 表存在，但它是"规则实现注册表"（`implementation_key` 按 `equipment_type`），
   不是工艺模板；`CountRecord` 表存在，但不是"产量事实 + 质量事实"两个对象。
2. **无表 ≠ 未实现**：`ObservedEvent` 无同名类型，但由 `SignalEvent`/`CommEvent`/`AnomalyEvent`/`InfoEvent`
   与 `signal_event`/`system_event` 两表实现；`CommunicationInterval` 无同名类型，但由 `DataGap` + `data_gap` + `acquisition_health` 实现。

---

## 1. 17 行期望映射逐项核查（冻结 `architecture-decisions.md` §3）

结论列含义：**确认** = 与架构侧期望一致；**修正** = 与源码事实不符（附更正后结论），不代表设计变更。

| # | 目标模型 | 现有概念（实测） | 期望 | **核查结论** | 关键证据 |
| --- | --- | --- | --- | --- | --- |
| 1 | Factory/Workshop/ProductionLine/EquipmentType/Equipment/Assignment | `src/models/domain/resources.ts:18/28/36/46/54/67` | RETAIN | **确认 RETAIN** | 6 表均存在；`PlantRepository.applyPlantConfig` 写入；`compilePlant` 消费；P004 12/12 |
| 2 | Collector/Endpoint/Channel/SignalPoint/SignalBinding | `domain/acquisition.ts:24/34/48/64/80` | RETAIN + EXTEND | **确认 RETAIN+EXTEND**，补一条事实：派生**不读**这五个对象 | 5 表存在；派生入参是 `EquipmentConfig.points: SignalPointConfig`（`types.ts:52`，13 字段）；`SignalPoint` 仅 9 字段 |
| 3 | ObservedEvent / CommunicationInterval | `types.ts:179` EventBase + `SignalEvent` 等；`contract.ts:183` `DataGap` | RETAIN + EXTEND | **确认 RETAIN+EXTEND**；缺失字段需登记：`clockDomain`、`timeQuality` | `signal_event`/`system_event`/`data_gap`/`acquisition_health` 均存在；`deriveDataGaps()` 由 `comm offline→online` 推导 |
| 4 | ProcessTemplate / ProcessProfileVersion | `domain/rules.ts:18` RuleDefinition、`:28` RuleVersion、`rule_template`/`rule_version_def` 表 | EXTEND | **修正**：拆分为两行 —— `ProcessProfileVersion` **EXTEND**（RuleVersion 7 字段 + `RuleTimelineEntry` 4 字段）；`ProcessTemplate` **MISSING**（`rule_template` 是 `implementation_key` 注册表，不是工艺模板） | `schema.postgres.sql` `rule_template`(6 列)；`ruleRegistry.ts:41/77` 两个实现 |
| 5 | ProcessSignalRole / RoleBinding | `domain/rules.ts:65` `SignalRoleBinding`（5 字段，`role:string`）；`domain/acquisition.ts:22` `SignalRole` 四值联合 | EXTEND + COMPAT_ONLY | **确认**（C-01 已裁决）：持久化 `role` 为字符串可直接承载开放 `roleKey`；四值联合与 `SignalPointConfig.role` 为 `COMPAT_ONLY` | `signal_role_binding` 表；`plantConfig.ts` 编译期按角色解析点位 |
| 6 | ConditionDefinition | 无类型、无表；条件写死在 `derive.ts:391–455` | MISSING | **确认 MISSING** | `grep ConditionDefinition` 于 `src/`、`server/src/`：0 命中 |
| 7 | ProcessPhaseDefinition | `domain/rules.ts:74`（5 字段：phaseKey/name/description/measurementType/metadata） | EXTEND | **确认 EXTEND**；缺 start/end/abort 条件、completion/timeout policy、observability、qualityPolicy、metricDefinitions | `process_phase_definition` 表；派生侧无对应结构 |
| 8 | ActionDefinition / ActionInterval | 无 Action 对象；`CycleRecord.segments: CycleSegment[]`（`types.ts:265`，5 字段） | SPLIT | **修正**：`ActionDefinition` **MISSING**；`ActionInterval` **MISSING**（段只在周期内部存在，无独立身份，无表） | `derive.ts` 段 key 固定 `pressing/bottom/return`（`:140–166`） |
| 9 | ProcessCycleDefinition / CycleInstance | `types.ts:93` PressRuleConfig（11 字段）、`:114` WelderRuleConfig（7 字段）、`:273` CycleRecord（15 字段） | SPLIT + COMPAT_ONLY | **确认 SPLIT+COMPAT_ONLY**；补：`CycleRecord.status` 单字段承载 `ok/anomaly/incomplete`，与 C-03 的 `lifecycleStatus`+`evaluationStatus` 二分为未覆盖 | `cycle_record` 表；P005.3.1 Gate 2 已实测该字段语义（114 条差异中 11 条为 `status`） |
| 10 | OperatingStateDefinition / OperatingStateEvidence / OperatingStateInterval | `domain/oee.ts:11` `OperatingState` 联合、`:13` `StateSource`、`:51` `EquipmentOperatingState`（8 字段） | EXTEND | **修正**：`OperatingStateDefinition` **MISSING**（无 entry/exit 条件、priority、sourcePolicy、unknownPolicy）；`OperatingStateInterval` **EXTEND**（有 `startedAt/endedAt/state/source/evidence`，**无任何派生逻辑与消费路径**）；`OperatingStateEvidence` 仅内联 `evidence?: string[]`，记 **COMPAT_ONLY** | `equipment_operating_state` 表；`plantRepository.ts:274` 仅写入；`grep` 无读取方 |
| 11 | DowntimeReasonDefinition / DowntimeRecord | `domain/oee.ts:63/72` | RETAIN + EXTEND | **确认**；补：`DowntimeRecord` 用 `confirmed:boolean`，与 `BusinessConfirmation` 审计链不等价 | `downtime_reason_definition`/`downtime_record` 表；`plantRepository.ts:292` 写入；无计算消费 |
| 12 | ShiftDefinition/ShiftInstance/ProductionContext | `domain/oee.ts:15/27/37` | RETAIN + EXTEND | **确认**；补：`ShiftDefinition` 以 `startTime/endTime` + `crossesMidnight` 表达，时区来自 `Factory.timezone`（`resources.ts:24`），班次本身无 `timezone` 字段 | 3 表；`plantConfig.ts:325` 校验工厂时区 |
| 13 | ProductionCount / QualityCount | `domain/oee.ts:86` `CountRecord`（9 字段，`kind:'production'|'good'|'scrap'|'rework'`） | SPLIT | **确认 SPLIT**（单表单对象承担两类语义） | `count_record` 表；`plantRepository.ts:312` 写入；无计算消费 |
| 14 | BusinessMetricDefinition / MetricRuleVersion | `domain/oee.ts:100/109`；`types.ts:302` 同名 `MetricDefinition`（含 `equipmentKind`） | EXTEND | **确认**（C-02 已裁决）：权威为 `domain/oee.ts`；`types.ts` 同名对象 **COMPAT_ONLY**；`MetricRuleVersion` 的 `requires:string[]`/`formula:string` 为文本，**无执行器** | `metric_definition`/`metric_rule_version` 表；`oee.ts:126` 仅 `metricReadiness()` 布尔判定 |
| 15 | MetricEvaluation / MetricInputRequirement | `oee.ts:126` `metricReadiness()` → `{ready:boolean, missing:string[]}` | EXTEND + MISSING | **修正**：`MetricInputRequirement` **MISSING**（`requires` 是自由字符串数组，无 `acceptedSources/minConfidence/required/matchingContext`）；`MetricEvaluation` **MISSING**（无 `value:null`、无四态 readiness、无 `metric_evaluation` 表） | `grep MetricEvaluation`：0 命中 |
| 16 | Process instance version / replay evidence | `ruleTimeline`（`plantConfig.ts:375`）、`ReplayManifest`（`server/src/replay/manifest.ts:37`）、`config_audit` | RETAIN + EXTEND | **确认**；补：`ReplayManifest` 已有 `calculatorVersion`/`orderingVersion`/`inputSnapshotAt`/`compareBaselineRule`/`compareCandidateRule`/`driftOf`/`reportDigest`（P005.3 R12–R16） | `replay_manifest` 表；P005.3 26/26 |
| 17 | SourceMapping / ImportReconciliation | 无类型、无表；`IngestionService` 只接收采集事件 | MISSING | **确认 MISSING**；同时登记：事实对象已有 `source` 枚举（`ProductionContext.source:'manual'|'mes'|'import'`、`CountRecord.source`），但**无导入/映射/对账管线** | `grep SourceMapping|ImportReconciliation`：0 命中 |

**汇总**：17 行中 **11 行与期望一致**，**6 行需修正核查结论**（第 4、8、10、15 行拆分/改判；第 2、9、11、12 行补充事实）。
修正均为"现有实现的事实"，不涉及设计变更。

---

## 2. 八域目标对象逐项核查

### B01 设备资源（6/6 已实现）

| 目标对象 | 现有对应 | 结论 | 证据 |
| --- | --- | --- | --- |
| Factory | `resources.ts:18`（6 字段） | RETAIN | `factory` 表；P004 12/12 |
| Workshop | `resources.ts:28`（5） | RETAIN | `workshop` 表 |
| ProductionLine | `resources.ts:36`（6） | RETAIN | `production_line` 表 |
| EquipmentType | `resources.ts:46`（5） | RETAIN | `equipment_type` 表 |
| Equipment | `resources.ts:54`（6） | RETAIN | `equipment` 表 |
| EquipmentAssignment | `resources.ts:67`（6） | RETAIN | `equipment_assignment` 表（含归属时间线） |

### B02 采集事实（5 已实现 / 2 部分）

| 目标对象 | 现有对应 | 结论 | 证据 |
| --- | --- | --- | --- |
| Collector | `acquisition.ts:24`（5） | RETAIN | `collector` 表 |
| AcquisitionEndpoint | `acquisition.ts:34`（10） | RETAIN | `acquisition_endpoint` 表 |
| AcquisitionChannel | `acquisition.ts:48`（8） | RETAIN | `acquisition_channel` 表 |
| SignalPoint | `acquisition.ts:64`（9） | RETAIN + EXTEND | `signal_point` 表；**派生侧用 `SignalPointConfig`（13 字段）**，两模型字段不等价 |
| SignalBinding | `acquisition.ts:80`（7） | RETAIN + EXTEND | `signal_binding` 表；**无运行时消费**（派生用静态 `pointId`） |
| ObservedEvent | `types.ts:179` EventBase（12）+ 4 个事件子类型 | RETAIN + EXTEND | `signal_event`/`system_event` 表；缺 `clockDomain`、`timeQuality` |
| CommunicationInterval | `contract.ts:183` `DataGap`（8）+ `AcquisitionHealthRecord` | RETAIN | `data_gap`/`acquisition_health` 表；`deriveDataGaps()` 由 comm 事件推导 |

### B03 工艺解释（2 部分 / 11 缺失或需拆分）

| 目标对象 | 现有对应 | 结论 | 证据 |
| --- | --- | --- | --- |
| ProcessTemplate | — | **MISSING** | `rule_template` 是规则实现注册表（`implementation_key`），非工艺模板 |
| ProcessProfileVersion | `rules.ts:28` RuleVersion（7）+ `RuleTimelineEntry`（4） | EXTEND | `rule_version_def` 表；`plantConfig.ts:375` |
| ProcessSignalRole | `acquisition.ts:22` `SignalRole` 四值（COMPAT_ONLY）+ `SignalRoleBinding.role:string` | EXTEND + COMPAT_ONLY | C-01 裁决已覆盖 |
| RoleBinding | `rules.ts:65` `SignalRoleBinding`（5） | EXTEND | `signal_role_binding` 表 |
| ConditionDefinition | — | **MISSING** | 条件在 `derive.ts` 内写死（`:391–455`） |
| ProcessPhaseDefinition | `rules.ts:74`（5） | EXTEND | `process_phase_definition` 表 |
| ActionDefinition | — | **MISSING** | 无对象、无表 |
| ProcessCycleDefinition | `types.ts:93/114` RuleConfig 联合 | SPLIT + COMPAT_ONLY | 周期语义由设备类别分支决定 |
| ProcessInstance | — | **MISSING** | 仅有运行时 `EquipmentState.activeCycle`（非持久对象） |
| PhaseInterval | `types.ts:312` `ProcessPhaseRecord`（10） | EXTEND | `process_phase` 表；缺 `lifecycleStatus`/`evaluationStatus`/`profileVersionId`；**未闭合阶段不入 `runtime.phases`**（P005.3.1 Gate 2 执行器实测需由 `state.phase` 补） |
| ActionInterval | — | **MISSING** | 仅 `CycleRecord.segments` 内联段 |
| CycleInstance | `types.ts:273` `CycleRecord`（15） | SPLIT + COMPAT_ONLY | `cycle_record` 表；`status` 单字段（P005.3.1 实测 11 条 `status` 差异） |
| AnomalyRecord | `types.ts:327` `DerivedAnomaly`（7） | EXTEND | `system_event`(kind='anomaly') 表；缺 `ruleVersionId`、`provisional`、`evidenceEventIds` |

### B04 设备运营（2 已实现 / 3 缺失或部分）

| 目标对象 | 现有对应 | 结论 | 证据 |
| --- | --- | --- | --- |
| OperatingStateDefinition | — | **MISSING** | `oee.ts:11` 只有 5 值联合，无 entry/exit 条件、priority、sourcePolicy |
| OperatingStateEvidence | 内联 `EquipmentOperatingState.evidence?: string[]` | COMPAT_ONLY | `oee.ts:51` |
| OperatingStateInterval | `oee.ts:51`（8 字段） | EXTEND | `equipment_operating_state` 表；**无派生逻辑、无读取方** |
| DowntimeReasonDefinition | `oee.ts:63`（5） | RETAIN | `downtime_reason_definition` 表 |
| DowntimeRecord | `oee.ts:72`（9） | RETAIN + EXTEND | `downtime_record` 表；`confirmed:boolean` ≠ 确认审计链 |

### B05 生产上下文（3 已实现 / 3 缺失或需拆分）

| 目标对象 | 现有对应 | 结论 | 证据 |
| --- | --- | --- | --- |
| ShiftDefinition | `oee.ts:15`（8，含 `breaks`） | RETAIN | `shift_definition` 表；时区取自 `Factory.timezone` |
| ShiftInstance | `oee.ts:27`（6） | RETAIN | `shift_instance` 表 |
| ProductionContext | `oee.ts:37`（10，含 `plannedCycleMs`/`targetQuantity`） | RETAIN + EXTEND | `production_context` 表 |
| ProductionCount | `oee.ts:86` `CountRecord.kind='production'` | SPLIT | 与 QualityCount 同表同对象 |
| QualityCount | `oee.ts:86` `kind ∈ {good, scrap, rework}` | SPLIT | 同上；`good<=total` 校验未见 |
| BusinessConfirmation | — | **MISSING** | 无对象、无表、无审计链 |

### B06 OEE 与绩效（2 部分 / 3 缺失）

| 目标对象 | 现有对应 | 结论 | 证据 |
| --- | --- | --- | --- |
| BusinessMetricDefinition | `oee.ts:100`（5） | EXTEND（权威） | `metric_definition` 表；C-02 |
| MetricRuleVersion | `oee.ts:109`（8，`requires`/`formula` 文本） | EXTEND | `metric_rule_version` 表；无执行器 |
| MetricInputRequirement | — | **MISSING** | `requires:string[]` 非结构化 |
| MetricEvaluation | — | **MISSING** | 仅 `metricReadiness()`（`:126`）返回 `{ready,missing}` |
| LossClassification | — | **MISSING** | 0 命中 |

### B07 数据产品（2 已实现 / 1 部分 / 2 缺失）

| 目标对象 | 现有对应 | 结论 | 证据 |
| --- | --- | --- | --- |
| EvidenceReference | 内联 `evidenceEventIds[]` / `evidence?:string[]` | COMPAT_ONLY | 分散在 `CycleRecord`/`ProcessPhaseRecord`/`DerivedAnomaly`；无独立对象与校验 |
| ReplayManifest | `replay/manifest.ts:37` | RETAIN + EXTEND | `replay_manifest` 表；字段见 §1 第 16 行 |
| DerivedResultVersion | `cycle_record.rule_version`；`report_digest` | **MISSING** | 无派生结果版本对象 |
| AuditRecord | `config_audit`（12 列）+ `ConfigAuditRepository` | EXTEND | 仅覆盖配置操作，不含派生结果审计 |
| QueryContract | `types.ts:462` `EventQuery`（8 字段）+ `/api/v1/{events,cycles,phases}` | EXTEND | 有查询参数，无版本化契约对象 |

### B08 外部集成（4/4 缺失）

| 目标对象 | 现有对应 | 结论 | 证据 |
| --- | --- | --- | --- |
| SourceMapping | — | **MISSING** | 0 命中 |
| BusinessFactImport | — | **MISSING** | `IngestionService` 只接收采集事件 |
| IntegrationAdapter | — | **MISSING** | 0 命中 |
| ImportReconciliation | — | **MISSING** | 0 命中；无对账/冲突记录 |

**对象级汇总（按表格逐行实测统计，共 51 行；9 行为组合判定，按主判定计数）**：

| 主判定 | 行数 | 说明 |
| --- | --- | --- |
| `RETAIN` | 19 | 含 4 行同时标注 `+ EXTEND`（`SignalPoint`、`SignalBinding`、`ObservedEvent`、`DowntimeRecord`、`ProductionContext`、`ReplayManifest` 中的若干） |
| `EXTEND` | 10 | 含 `EXTEND + COMPAT_ONLY`（`ProcessSignalRole`） |
| `SPLIT` | 3 | 含 `SPLIT + COMPAT_ONLY`（`ProcessCycleDefinition`、`CycleInstance`） |
| `COMPAT_ONLY` | 2 | 仅兼容、无需新实现的旧对象 |
| `MISSING` | 15 | 无类型且无表且无消费路径 |
| 合计 | 51 | 目标对象清单（8 域） |

> 组合判定的原因：同一目标对象既有可复用部分、也有必须新增/拆分部分，
> 例如 `SignalPoint` 现有 9 字段可保留，但派生实际使用另一套 `SignalPointConfig` 结构。

---

## 3. 未实现能力定位（MISSING 明细）

| 能力 | 缺失位置（源码事实） | 影响面 |
| --- | --- | --- |
| 工艺模板 / 实例化 | 无 `ProcessTemplate` 类型与表；`rule_template` 语义不同（`implementation_key`） | AC-05、模板复用 |
| 条件模型 | 无类型/表；条件内嵌于 `derive.ts` | AC-06/07/12、三值语义 |
| 动作定义与动作区间 | 无对象/表；仅 `CycleSegment` 内联 | AD-05 五类语义分隔 |
| 工艺实例 | 仅运行态 `state.activeCycle`，不持久 | 追溯与审计 |
| 运行状态定义 | 无 entry/exit 条件、priority、sourcePolicy | AD-06、多源冲突 |
| 产量/质量事实分离 | `CountRecord.kind` 单对象 | B05 计数口径 |
| 业务确认 / 纠错链 | 无对象（仅 `confirmed:boolean`） | 人工输入可信度 |
| 指标输入需求 / 指标评价 | `metricReadiness()` 布尔；无 `value:null`、无四态 | 工作包 F、AC-10 |
| 损失分类 | 0 命中 | OEE 损失分析 |
| 外部来源映射 / 导入 / 对账 | 0 命中（`source` 枚举存在但无管线） | AC-09、B08 |
| 派生结果版本 | 仅 `cycle_record.rule_version` + `report_digest` | 历史重算可追溯性 |
| 配置发布前仿真 | `ConfigStore.saveDraft` 只做静态校验 | 冻结 §4 生命周期 SIMULATED 阶段 |

---

## 4. 迁移风险（事实评估，不含方案）

### 4.1 Replay / 历史解释

| 风险 | 证据 | 影响 |
| --- | --- | --- |
| 周期语义变更会使历史 Replay 不可比 | `replay/manifest.ts:37` 记录 `calculatorVersion`/`orderingVersion`，R16 已实现版本不符即拒绝复现 | 改语义 = 提升版本，旧记录将被判 `REPLAY_NOT_REPRODUCIBLE`（不可静默重算） |
| `cycleFingerprint` 依赖 `segments` 与 `metric` | `manifest.ts` `summarizeCycles()` | 段结构变化会改变指纹，Replay 一致性统计失去可比性 |
| 规则时间线归属 | `RuleTimelineEntry{from,to,ruleVersionId,rule}`；AD-08 起点归属 | 现实现按起点版本完成，与 AD-08 一致；但**实时路径不支持区间内切换**（P005.3.1 类别 E，PRESS-10 BLOCKED） |
| 输入快照不可变约束 | `input_snapshot_at_ms` + 迁移 006 | 任何写入路径改动需保持快照早于计算 |

### 4.2 数据库

| 风险 | 证据 |
| --- | --- |
| 双方言必须同步 | 37 表 / **348 列**，P004 **S1** 断言 PG 与 SQLite 一致（实测 12/12）；改一处必须改两份 |
| 迁移机制 | `schema_migrations` + 会话级 advisory lock（P005.1/P005.2 9/9、13/13）；新增表须走幂等迁移 |
| 只读隔离依赖事务 | Replay 使用 `BEGIN TRANSACTION READ ONLY`（O4 实测拒绝写入） |
| 旧设备类别假设 | `equipment.kind`、`cycle_record.kind`（`press`/`welder`）为兼容字段（P004 已登记为待退役列） |

### 4.3 Golden Case 与验证基线

| 风险 | 证据 |
| --- | --- |
| 20 个冻结案例预期不可改 | `verify:p005.3.1:baseline` 18/18 校验摘要；修正须登记 `CHANGELOG` 并升级版本 |
| Gate 2/3 结果即"当前语义的度量" | PASS 5 / FAIL 14 / BLOCKED 1、**114 条差异**、证据哈希 `3b734612…`；语义变更后该分布必然变化，**不等于回归失败** |
| 测试库串行约束 | `verify/support/testdb-lock.ts` 仅覆盖 `p005.3`/`p005.3.1`（DEBT-01） |

### 4.4 派生引擎耦合点（改动面清单）

| 位置 | 内容 |
| --- | --- |
| `derive.ts:177` | `rule.type === 'press' ? rule : null` |
| `derive.ts:391–455` | press 分支：阶段切换与周期闭合（`closePress` 由 next-start-rising 或 start-falling 触发） |
| `derive.ts:440–470` | welder 分支：arc 区间 |
| `derive.ts:527/535` | `metric` 构造（`press-action` / `arc-duration`） |
| `types.ts:36` | `PhaseId` 六值词表 |
| `types.ts:88–136` | `RuleConfig` 三成员联合 |
| `types.ts:52` | `SignalPointConfig`（派生实际输入，含 `role`/`activeLevel`/`triggerEdge`） |

### 4.5 与 P005.3.1 差异的对应关系

| Gate 2 差异类别 | 对应 Gate 1 设计条目 | 现状 |
| --- | --- | --- |
| A 周期闭合口径 | Q2 / M3 `ProcessCycleDefinition.completionConditionId` | 闭合条件写死（`derive.ts:391–455`） |
| B 未闭合不评估 + `metric`=至今历时 | Q3 / M2 `completedDurationMs=null` + `elapsedAtEvaluationMs` | 现 `CycleRecord.metric.valueMs` 被复用为"至今历时" |
| C 抖动切分周期 | Q4 / §3 抖动语义 | 无逻辑有效边沿层 |
| D 质量传播 | Q5 / 五维可信度 | 仅 `CycleRecord.quality` 单字段 |
| E 版本切换 | Q6 / AD-08 | 实时路径单规则 |

---

## 5. 核查结论（事实，不含方案）

1. **可直接保留（RETAIN）**：B01 六个资源对象、B02 五个采集对象、B04/B05 的停机与班次/上下文对象、`ReplayManifest`。
2. **需要扩展（EXTEND）**：`ProcessProfileVersion`（RuleVersion+timeline）、`SignalPoint/SignalBinding`、`ObservedEvent`、`ProcessPhaseDefinition`、`PhaseInterval`、`AnomalyRecord`、`OperatingStateInterval`、`MetricDefinition/MetricRuleVersion`、`AuditRecord`、`QueryContract`。
3. **必须拆分（SPLIT）**：`CycleRecord`（→ 动作区间 / 周期实例 / 评估状态）、`CountRecord`（→ 产量 / 质量）、周期定义（→ 配置定义 / 实例）。
4. **仅兼容（COMPAT_ONLY）**：`SignalRole` 四值联合、`SignalPointConfig.role`、`types.ts` 的 `MetricDefinition.equipmentKind`、内联 `evidence` 数组、`CycleRecord.status`。
5. **缺失（MISSING，19 项）**：模板/实例化、条件模型、动作定义与区间、工艺实例、运行状态定义、业务确认、指标输入需求与评价、损失分类、外部来源映射/导入/对账、派生结果版本、配置发布前仿真。
6. **运行时事实**：P004 的 27 个领域对象**全部有表且被写入**，但 **9 个 OEE/上下文对象无任何计算消费**；
   派生引擎只消费 `EquipmentConfig` + `SignalPointConfig`，不读 `SignalPoint`/`SignalBinding`。
7. **兼容性事实**：现有 9 套验证 + 20 个冻结案例 + 114 条差异 + 证据哈希构成不可静默变更的基线；
   任何语义变更都会体现在 Replay 指纹与 Gate 2 差异分布上。
