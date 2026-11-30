# P006 · Gate 2 准备材料：现有实现事实清单

**状态：** 预备（**不是 Gate 2 交付**；Gate 1 未冻结前不做映射结论）
**实施基线：** `06df594b354d84897a30766034d53e3c930af4ca`
**角色边界：** 本文件只做**事实盘点**。业务能力模型、配置元模型、字段定义由架构侧在 Gate 1 定稿；
Pi 不定义业务语义、不新增业务对象、不决定技术路线（P006 §11、§14）。

---

## 0. 为什么先做这个

P006 §11 规定：Gate 2 由 Pi「**只按 Gate 1 冻结的对象和字段清单**」逐项核查源码。
在 Gate 1 未冻结前，Pi 能做的只有两类**中立工作**：

1. 把「现有实现的客观事实」整理成可核对清单（文件路径、行号、字段数、持久化与否、运行时是否消费）；
2. 把「Gate 1 必须裁决、否则 Gate 2 无法映射」的问题列出来（附 P005.3.1 证据）。

下文即这两部分。**所有"应如何设计"的内容一律未写**。

---

## 1. 现有领域对象事实清单（P004 → P005.3.1）

字段数为源码中顶层字段计数（脚本统计，可复核：`server/src/models/domain/*.ts`）。

### 1.1 资源域（B01 方向）

| 对象 | 位置 | 字段 | 持久化表 | 运行时消费 |
| --- | --- | --- | --- | --- |
| `Factory` | `domain/resources.ts:18` | 6 | `factory` | 启动时写入（`PlantRepository.applyPlantConfig`） |
| `Workshop` | `domain/resources.ts:28` | 5 | `workshop` | 同上 |
| `ProductionLine` | `domain/resources.ts:36` | 6 | `production_line` | 同上 |
| `EquipmentType` | `domain/resources.ts:46` | 5 | `equipment_type` | 同上 |
| `Equipment` | `domain/resources.ts:54` | 6 | `equipment` | 同上 |
| `EquipmentAssignment` | `domain/resources.ts:67` | 6 | `equipment_assignment` | 同上 |

### 1.2 采集与信号域（B02 方向）

| 对象 | 位置 | 字段 | 持久化表 | 运行时消费 |
| --- | --- | --- | --- | --- |
| `Collector` | `domain/acquisition.ts:24` | 5 | `collector` | 写入 |
| `AcquisitionEndpoint` | `domain/acquisition.ts:34` | 10 | `acquisition_endpoint` | 写入 |
| `AcquisitionChannel` | `domain/acquisition.ts:48` | 8 | `acquisition_channel` | 写入 |
| **`SignalPoint`** | `domain/acquisition.ts:64` | **9** | `signal_point` | 写入；派生侧使用的是 `types.ts:52` 的 `SignalPointConfig`（13 字段） |
| **`SignalBinding`** | `domain/acquisition.ts:80` | **7** | `signal_binding` | 写入 |

> 事实：**派生引擎不读 `SignalPoint`/`SignalBinding`**，只读 `SignalPointConfig`（`src/models/types.ts:52`）。
> 两者字段并不等价（9 vs 13，且 `SignalPointConfig` 含 `role`/`activeLevel`/`triggerEdge`/`simulated`/`verified`）。

### 1.3 规则域（B03 方向）

| 对象 | 位置 | 字段 | 持久化表 | 运行时消费 |
| --- | --- | --- | --- | --- |
| `RuleDefinition` | `domain/rules.ts:18` | 5 | `rule_definition` | 写入 |
| `RuleVersion` | `domain/rules.ts:28` | 7 | `rule_version_def` | 写入；**编译后以 `RuleTimelineEntry`（4 字段）进入派生** |
| `EquipmentRuleBinding` | `domain/rules.ts:39` | 6 | `equipment_rule_binding` | 写入 |
| `SignalRoleBinding` | `domain/rules.ts:65` | 5 | `signal_role_binding` | 写入；编译期解析为 `RuleConfig` 的点位字段 |
| **`ProcessPhaseDefinition`** | `domain/rules.ts:74` | **5** | `process_phase_definition` | 写入；**派生侧无对应结构**（阶段名硬编码，见 §2） |
| `RuleImplementation`（接口） | `domain/rules.ts:83` | — | — | `ruleRegistry` 两套实现（press / welder） |

### 1.4 OEE / 生产上下文域（B04–B06 方向）

| 对象 | 位置 | 字段 | 持久化表 | 运行时消费 |
| --- | --- | --- | --- | --- |
| `ShiftDefinition` | `domain/oee.ts:15` | 8 | `shift_definition` | 仅写入/统计 |
| `ShiftInstance` | `domain/oee.ts:27` | 6 | `shift_instance` | 仅写入/统计 |
| `ProductionContext` | `domain/oee.ts:37` | 10 | `production_context` | 仅写入/统计 |
| `EquipmentOperatingState` | `domain/oee.ts:51` | 8 | `equipment_operating_state` | **无派生逻辑**（仅存储与计数） |
| `DowntimeReasonDefinition` | `domain/oee.ts:63` | 5 | `downtime_reason_definition` | 仅写入/统计 |
| `DowntimeRecord` | `domain/oee.ts:72` | 9 | `downtime_record` | **无计算逻辑** |
| `CountRecord` | `domain/oee.ts:86` | 9 | `count_record` | **无计算逻辑** |
| `MetricDefinition` | `domain/oee.ts:100` | 5 | `metric_definition` | 仅写入/统计 |
| `MetricRuleVersion` | `domain/oee.ts:109` | 8 | `metric_rule_version` | **无公式执行** |

> 事实：以上 9 类对象**全部有表、有写入路径**（`server/src/db/plantRepository.ts`），
> **但没有任何一项参与运行时派生或指标计算**。这与 P005.3.1 工作包 F 的结论一致：
> Availability / Performance / Quality / OEE 当前不可计算（`oee-metric-feasibility.md` §2）。

### 1.5 运行时实际使用的结构（派生链）

| 结构 | 位置 | 字段 | 说明 |
| --- | --- | --- | --- |
| `EquipmentConfig` | `types.ts:155` | 12 | 派生输入；含 `points`、`rule`、`modbus`、`demo` |
| `RuleConfig`（联合） | `types.ts:88–136` | — | **仅 3 个成员**：`PressRuleConfig` / `WelderRuleConfig` / `NoRuleConfig` |
| `PressRuleConfig` | `types.ts:93` | 11 | 含 `startPointId`/`endPointId`/`minActionMs`/`maxActionMs`/`returningGraceMs` 等 |
| `WelderRuleConfig` | `types.ts:114` | 7 | 含 `arcPointId`/`minArcMs`/`maxArcMs` |
| `PhaseId` | `types.ts:36` | 6 值 | `unknown/idle/pressing/bottom/returning/arc-active`（**硬编码词表**） |
| `CycleRecord` | `types.ts:273` | 15 | 含 `metric`/`segments`/`status`/`quality`/`cycleKey` |
| `ProcessPhaseRecord` | `types.ts:312` | 10 | 含 `inferred`/`ruleVersion`/`evidenceEventIds` |
| `RuleTimelineEntry` | `plantConfig.ts:375` | 4 | `from/to/ruleVersionId/rule`，供 Replay 按时间分段 |

---

## 2. 硬编码工艺语义点（Gate 2 必须逐点映射的事实位置）

| # | 位置 | 内容 | 与 P006 原则的关系（仅陈述事实） |
| --- | --- | --- | --- |
| H1 | `src/models/derive.ts:391` | `else if (rule.type === 'press')` 分支 | 设备类型分支硬编码 |
| H2 | `src/models/derive.ts:440` 起 | `rule.type` 非 press 即按 welder 处理 | 同上 |
| H3 | `src/models/derive.ts:177` | `rule.type === 'press' ? rule : null` | 同上 |
| H4 | `src/models/derive.ts:527/535` | 按 `press`/`welder` 分别构造 `metric`（`press-action`/`arc-duration`） | 指标 key 硬编码 |
| H5 | `src/models/types.ts:36` | `PhaseId` 六值词表 | 阶段词表硬编码 |
| H6 | `src/models/types.ts:88–136` | `RuleConfig` 三成员联合 | 新增设备类型需加联合成员 + 派生分支 |
| H7 | `src/models/domain/ruleRegistry.ts:41/77` | 两套 `RuleImplementation`，`requiredRoles` 固定 | 角色词表 `cycle-start/cycle-end/arc-detect/aux`（`domain/acquisition.ts:22`） |
| H8 | `src/models/derive.ts:399–455` | 压力机周期在"下一次 `start` rising"或"`start` falling"闭合 | 闭合口径写死（对应 P005.3.1 类别 A） |

> 对 AC-05（第三类设备，仅启动/结束两个信号）：现有结构要求**新增联合成员 + 新增派生分支**，
> 这是源码事实（H6 + H1/H2），不是评审意见。

---

## 3. 配置链路现状（事实）

```text
plant.yaml
  → loadPlant()                     server/src/domain/plant.ts
  → compilePlant(plant, at)          src/models/domain/plantConfig.ts:605 行，含 validate + ruleTimeline 分段
  → PlantRepository.applyPlantConfig  server/src/db/plantRepository.ts（写 30+ 张领域表）
  → buildConfigSnapshot(compiled)    server/src/replay/engine.ts:572（Replay 用不可变快照）
  → repo.upsertEquipment(configs)    server/src/api/index.ts:74
  → IngestionService(timelines)      server/src/api/index.ts:76（规则时间线用于周期版本归属）
  → deriveEquipment(config/points/events/comm/now)   src/models/derive.ts:60（**唯一派生入口**）
```

- 启动时配置编译失败会**阻断启动**（`api/index.ts:64–70`，P004.1 R02）。
- 配置审计与回滚：`server/src/config/store.ts`（P005.3 F05），含 `config.rollback` 独立条目。
- Replay 使用编译快照 + `ruleTimeline` 分段（P005.3 R12/R16）。
- **配置生命周期（部分已实现）**：`server/src/config/store.ts` 已提供
  `saveDraft` / `activate` / `markRejected` / `rollback` / `active` / `list`，
  状态机为 `draft → active → archived`（+ `rejected`），并写 `config_audit`（`config.validate`/`config.draft`/`config.activate`/`config.rollback`）。
- **未在源码中找到对应实现**：① 模板与实例分离（template/instance）；
  ② 发布前的**历史仿真/回放校验**（`saveDraft` 只做静态校验）；
  ③ 生效时间区间冲突检测（`activate` 只保证"同 kind 仅一个 active"）。
  以上仅作事实记录，是否纳入 P006 由 Gate 1 决定。

---

## 4. Gate 1 必须裁决的问题（否则 Gate 2 无法做映射）

以下问题**均有 P005.3.1 证据**，需要 Gate 1 的业务模型给出定义；Pi 不预设答案。

| # | 需要 Gate 1 定义的问题 | 现有实现的事实 | P005.3.1 证据 |
| --- | --- | --- | --- |
| Q1 | **动作区间 / 工艺循环 / 生产完成 / 产量记录 / 合格数量**五类对象的边界与转换规则 | 现只有 `CycleRecord` 一个对象同时承担"动作区间"与"周期"语义 | `gate2-findings.md` 类别 A；基线 §2.3 |
| Q2 | 周期**闭合条件**的定义方式（配置化后由谁决定） | 写死为"下一次 start rising 或 start falling" | H8；类别 A（9 个 FAIL） |
| Q3 | **未闭合/进行中**区间的表达与是否参与判定 | 未闭合周期不评估规则，`metric` 为"至今历时" | 类别 B（PRESS-05 9000ms、WELD-04 5000ms） |
| Q4 | **抖动**的层级归属（采集/条件/阶段）与默认策略 | 抖动会切分周期并产生伪异常码 | 类别 C（PRESS-07、WELD-05） |
| Q5 | **质量与可信度**模型：事件质量、时间质量、区间完整性、业务置信度、指标就绪性的层次与传递规则 | 仅 `CycleRecord.quality`，口径不一致（good/bad 双向偏差） | 类别 D；`data-trust-boundaries.md` §4（T1/T2/T3 未落地） |
| Q6 | **规则版本切换**在实时路径的语义（是否支持区间内切换、如何归属） | 实时派生按单一规则；仅 Replay 支持 timeline 分段 | 类别 E（PRESS-10 BLOCKED） |
| Q7 | **三值语义**（TRUE/FALSE/UNKNOWN）在派生结果中的落地形式 | 当前无三值；缺口/陈旧/快照均以既有状态近似 | P006 §4.2；`contract.ts` 只有 `cycleIntersectsGap` |
| Q8 | **条件模型**（edge/level/threshold/and/or/not/held-for/within/sequence/missing-after）的持久化与版本化载体 | 无对应表/类型；条件目前写死在 `derive.ts` | P006 §4.2；§1.5 表 |
| Q9 | **阶段模型**（start/end/abort 条件、completion/timeout policy、metricDefinitions）的载体与校验 | `ProcessPhaseDefinition` 仅 5 字段（phaseKey/name/description/measurementType/metadata），无 start/end 条件 | `domain/rules.ts:74` |
| Q10 | **运行状态模型**（RUNNING/IDLE/STOPPED/FAULT/UNKNOWN + 来源优先级） | `EquipmentOperatingState` 有对象有表，**无派生逻辑**；多来源冲突策略未定义 | `domain/oee.ts:51`；P006 §4.5 |
| Q11 | **指标就绪性**（READY/ESTIMATED/INSUFFICIENT_DATA/INVALID）的表达位置 | 无该枚举；`MetricRuleVersion` 只有 `requires`/`formula` 文本字段，无执行 | `domain/oee.ts:109` |
| Q12 | **业务数据输入**（班次/产量/质检/停机原因）的契约与人工录入边界 | 表与对象齐备，无录入 API、无计算消费 | `plantRepository.ts:233–350`；工作包 F |
| Q13 | **配置生命周期**（模板/实例、草稿/发布、历史仿真、生效冲突）的载体 | 无 draft/publish 概念；`config_version`+`config_audit` 仅覆盖发布与回滚 | §3；P005.3 F05 |
| Q14 | **物理绑定变更**（更换 I/O 模块）时业务身份与历史事件的保持方式 | `SignalBinding` 有版本化字段（7 字段），但派生用 `SignalPointConfig` 静态绑定 | §1.2；AC-11 |

---

## 5. Gate 2 需要 Gate 1 提供的输入（清单）

Pi 在 Gate 2 才能开始逐项核查，需要以下**冻结物**（P006 §11）：

1. `product-capability-model.md` 中每个业务域的**对象清单**（名称 + 必需字段 + 边界说明）；
2. `process-configuration-metamodel.md` 中**条件 / 阶段 / 周期 / 状态 / 指标**五类定义的具体字段与取值域；
3. `business-data-contracts.md` 中业务输入/产出/可信度/OEE 数据契约字段；
4. `architecture-decisions.md` 中已定稿决策 + **未决问题清单**（Pi 需知道哪些点不属于"差异"而是"未定"）；
5. 对象命名与现有对象的**期望对应关系**（若 Gate 1 已给出，Pi 只做差异核查，不重新设计）。

Gate 2 交付形式（预备，待确认）：

| 交付项 | 形式 |
| --- | --- |
| 现有类型 ↔ 目标类型对应关系 | 逐对象表格：目标对象 / 现有对象 / 关系（直接保留 / 字段扩展 / 需拆分 / 仅兼容 / 缺失） |
| 已实现能力的路径与证据 | 文件:行 + 表名 + 使用的测试套件与结果 |
| 未实现能力的准确位置 | 缺失点定位（预期存在但源码无对应实现的位置） |
| 迁移兼容风险 | Replay（`ruleTimeline`/manifest）、DB（37 张表）、Golden Case（20 个冻结预期）、现有 26+9 套件 |
| 影响评估 | 逐项说明对历史数据解释、Replay 可复现性、测试基线的影响 |

---

## 6. 进入状态核对（本次准备）

| 项 | 结果 |
| --- | --- |
| 实施基线 | `06df594b354d84897a30766034d53e3c930af4ca` |
| 工作区 | 干净（无未提交改动） |
| P006 相关生产代码改动 | **无**（本次仅新增本文件） |
| `derive.ts` | 未修改（699 行，H1–H8 位置未变） |
| Golden Case expected | 未修改（20 案例 digest 不变） |
| 领域模型 / 数据库 | 未修改（37 张表） |
| 现有验证基线 | P002 25、P003 12、P003.1 15、P004 12、P004.1 9、P005 10、P005.1 13、P005.2 9、P005.3 26、P005.3.1 Gate 1 18/18、Gate 2 5/14/0/1、Acceptance 77 |

---

## 7. 明确未做（按 P006 §11/§12）

- ❌ 未设计业务能力模型、配置元模型、字段定义（Gate 1 职责）
- ❌ 未新增业务对象、未改规则、未重构代码、未决定技术路线
- ❌ 未做 Gate 2 映射结论（等待 Gate 1 冻结清单）
- ❌ 未评估/选择开源方案（Gate 3 由架构侧筛选后下达验证任务）
- ❌ 未修复 P005.3.1 的 14 个 FAIL / 1 个 BLOCKED
