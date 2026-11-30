# P006 Gate 3 — 开源复用受控验证证据

**阶段：** P006 · Gate 3（开源复用受控验证）
**对照基线：** `docs/P006-GATE1-FREEZE.md`（v1，内容提交 `cf8eb5c`，摘要未变）
**扫描基线：** `95e70483e32da7ea2c16ad77815beff2a573f16c`
**执行者：** Pi（受控验证与证据）；**候选由架构侧指定**；**复用结论由架构侧决策**
**边界：** 所有验证在隔离目录 `/tmp/p006-gate3` 完成；**未修改** `derive.ts`、P004 领域对象、数据库、Golden Case、Replay、Gate 1 冻结文档；**未引入任何候选到生产依赖**

> 本文件只提供事实与证据，**不含 Adopt/Adapt/Build/Integrate/Reject 结论**。
> 相关实验脚本与原始输出：`docs/architecture/p006-gate3-experiments/`。

---

## 1. 候选 A — Point85 OEE-Designer / OEE-Domain

### 1.1 仓库与许可（实测）

| 项 | 值 |
| --- | --- |
| 仓库 | `https://github.com/Point85/OEE-Domain`（领域库）、`https://github.com/Point85/OEE-Designer`（桌面/编辑器） |
| 固定版本 | tag **`v3.12.10`**（`pom.xml` `<version>3.12.10</version>`） |
| commit | OEE-Domain `a289935631ff4c073ce39847f9addd96e15f9ef7`；OEE-Designer `aa800228d763ea1f899d617d8738d56441ceacc3` |
| 提交时间 | 2026-11-19（两仓库同日发布，近期活跃） |
| 许可证 | **MIT**（`LICENSE` 原文首行 "MIT License"，Copyright (c) 2018 Kent Randall） |
| 规模 | OEE-Domain `src/main/java` 共 **256** 个 Java 文件（仓库 18MB）；OEE-Designer 64MB |
| 技术栈 | Java **25**、JavaFX 25、Maven；依赖含 Jetty 12.1.14、Eclipse Milo 0.6.16（OPC UA）、BouncyCastle 1.87、Jackson 2.23.0、ActiveMQ 5.19.12、Log4j2 2.26.1；JPA 持久化；**Nashorn (`nashorn-core`)** 作为事件解析脚本引擎 |

> **更正记录 CORR-01（2026-11-30，固定 SHA 复核）**
> 本文件初版把 `TimeCategory` 记为「11 档」，经固定 SHA 复核实为 **10 档**。
> 复核方式：`raw.githubusercontent.com/Point85/OEE-Domain/a289935631ff4c073ce39847f9addd96e15f9ef7/.../oee/TimeCategory.java`
> （文件 sha256 `af206f17db9a1260ccbc3ca2bf070ce2d346a08087b8f7db8eb5cffdc79041f8`，49 行），
> 枚举成员实测 **10 个**：`TOTAL, REQUIRED_OPERATIONS, AVAILABLE, SCHEDULED_PRODUCTION, PRODUCTION,
> REPORTED_PRODUCTION, NET_PRODUCTION, EFFICIENT_NET_PRODUCTION, EFFECTIVE_NET_PRODUCTION, VALUE_ADDING`。
> 同步复核：`TimeLoss` **10**、`OeeComponent` **5**、`OeeEventType` **7**（均与初版一致）。
> **本更正不改变任何复用决策**；仅修正事实计数。

### 1.2 关键源码位置（能力 → 类型/文件）

| 能力 | 位置（OEE-Domain，`src/main/java/org/point85/domain/`） |
| --- | --- |
| OEE 组件（三要素枚举） | `oee/OeeComponent.java:5` → `PERFORMANCE, AVAILABILITY, QUALITY, NON_WORKING, NORMAL` |
| **时间档阶梯（10 档，CORR-01）** | `oee/TimeCategory.java:5` → `TOTAL, REQUIRED_OPERATIONS, AVAILABLE, SCHEDULED_PRODUCTION, PRODUCTION, REPORTED_PRODUCTION, NET_PRODUCTION, EFFICIENT_NET_PRODUCTION, EFFECTIVE_NET_PRODUCTION, VALUE_ADDING` |
| **损失分类（10 类）** | `oee/TimeLoss.java:8` → `NOT_SCHEDULED, UNSCHEDULED, REJECT_REWORK, STARTUP_YIELD, PLANNED_DOWNTIME, UNPLANNED_DOWNTIME, MINOR_STOPPAGES, REDUCED_SPEED, SETUP, NO_LOSS` |
| 设备损失累计与帕累托 | `oee/EquipmentLoss.java:24`；方法 `getLoss(TimeLoss)` `:225`、`incrementReasonLoss(Reason,Duration)` `:233`、`getLossReasonsByCategory(TimeLoss)` `:266`、`getLossItems(Unit)` `:128`（Pareto） |
| 损失管理 | `oee/EquipmentLossManager.java`；`oee/ParetoItem.java` |
| **停机原因（层级树）** | `plant/Reason.java:34` → `parent`(`:41`)、`children`(`:45`)、`timeLoss`(`:50`) |
| 设备/产线/工作中心/企业层级 | `plant/Equipment.java`、`plant/ProductionLine.java`、`plant/WorkCell.java`、`plant/Area.java`、`plant/Site.java`、`plant/Enterprise.java`、`plant/Material.java:16` |
| **班次与排班** | `schedule/Shift.java:54`、`schedule/ShiftInstance.java:37`、`schedule/WorkSchedule.java:67`、`schedule/Rotation.java`、`schedule/Break.java`、`schedule/Team.java`、`schedule/ExceptionPeriod.java` |
| 数量与单位 | `uom/Quantity.java:42`（`qtyAmount`、`qtyUOM`）、`uom/UnitOfMeasure.java` |
| **设备事件类型** | `script/OeeEventType.java:8` → `AVAILABILITY, PROD_GOOD, PROD_REJECT, PROD_STARTUP, MATL_CHANGE, JOB_CHANGE, CUSTOM`（含 `isProduction()` / `getProductionTypes()`） |
| 事件解析（脚本） | `plant/EquipmentEventResolver.java:110 invokeResolver(...)`；`script/EventResolver.java`、`script/OeeContext.java` |
| OEE 结果 DTO | `dto/OeeResponseDto.java`、`dto/OeeEventDto.java`、`dto/QuantityDto.java`、`dto/ParetoItemDto.java` |
| 采集适配（多协议） | `modbus/`（`ModbusMaster`、`ModbusSource`）、`opc/ua`、`mqtt/`、`kafka/`、`jms/`、`http/`、`proficy/`、`socket/` |

### 1.3 与 ForgePulse 冻结 B04–B06 的对应关系

| Gate 1 目标对象 | Point85 对应 | 判定 |
| --- | --- | --- |
| `OperatingStateInterval`（RUNNING/IDLE/STOPPED/FAULT） | 由 `OeeEventType.AVAILABILITY` + `EquipmentLoss` 时间档推算（无独立状态对象） | **适配可用**（概念可映射，需自建状态区间对象） |
| `OperatingStateDefinition`（entry/exit 条件、priority、sourcePolicy） | 无 | **缺失** |
| `DowntimeReasonDefinition` | `plant/Reason.java`（层级 + `timeLoss` 分类） | **原生支持**（比 ForgePulse 现有 5 字段更丰富：父子树 + 损失归类） |
| `DowntimeRecord` | `EquipmentLoss.incrementReasonLoss()` + 各 `TimeLoss` 累计；`dto/EquipmentStatusResponseDto` | **适配可用**（以"原因 × 时长"累计表达，非逐条记录） |
| `LossClassification`（B06） | `oee/TimeLoss.java` 10 类 + `ParetoItem` | **原生支持** |
| `ShiftDefinition` / `ShiftInstance` | `schedule/Shift.java`、`ShiftInstance.java`、`WorkSchedule`、`Rotation`、`Break`、`Team`、`ExceptionPeriod` | **原生支持**（比现有 8 字段更完整：rotation/team/exception） |
| `ProductionContext`（productRef / workOrderRef / idealCycleMs） | `plant/Material.java` + `OeeEventType.MATL_CHANGE / JOB_CHANGE`；理想节拍需由 `Quantity` + 损失推算，无独立"理想周期"对象 | **适配可用**（物料/工单切换有事件；理想节拍需外部输入） |
| `ProductionCount` | `OeeEventType.PROD_GOOD` / `PROD_REJECT` / `PROD_STARTUP` 计数 + `uom/Quantity` | **原生支持**（事件驱动的良品/不良/试产分类） |
| `QualityCount` | `PROD_REJECT` 计数（无独立"质检检验"对象，无 sample/readings） | **适配可用**（仅数量级，不含检验明细） |
| `BusinessMetricDefinition` / `MetricRuleVersion` | `oee/TimeCategory.java`（10 档，CORR-01） + `OeeComponent`（5） | **适配可用**（提供口径阶梯，无版本化指标定义与 readiness） |
| `MetricEvaluation`（READY/ESTIMATED/INSUFFICIENT_DATA/INVALID） | 无 | **缺失** |
| `ConditionDefinition`（三值、held-for、sequence…） | 无（事件解析依赖 **Nashorn JS 脚本**，`EquipmentEventResolver:110`） | **缺失**，且实现方式与 P006 §2.4「禁止客户配置执行 JS」**方向相反** |
| 事件账本 / 去重 / 缺口 | 无（无事件 ledger、无 dedupeKey、无 data gap 模型） | **缺失** |
| Replay / 历史版本解释 | 无（无不可变规则版本时间线、无 Replay manifest） | **缺失** |

### 1.4 接入与风险

| 项 | 事实 |
| --- | --- |
| 接入复杂度 | **高**：跨语言（Java 25/JavaFX vs TypeScript/PostgreSQL）；若复用需以独立服务进程方式集成（HTTP/MQ），无法作为库直接引入 Node 进程 |
| 商业许可 | MIT，宽松；但需保留版权声明 |
| 维护风险 | 单维护者（Kent Randall），2026-11 仍活跃；Java 25 为最新 LTS 之后版本，长期升级节奏需关注 |
| 语义冲突 | 事件解析采用 Nashorn 脚本 → 与 P006 §2.4（禁止客户脚本）冲突；若只复用 OEE 域对象（oee/、schedule/、uom/）可规避 |
| 依赖体积 | 含 OPC UA / ActiveMQ / Kafka / Jetty / BouncyCastle 等重依赖，仅为 OEE 域对象引入不经济 |

---

## 2. 候选 B — json-logic-js

### 2.1 版本与许可（实测）

| 项 | 值 |
| --- | --- |
| 仓库 | `https://github.com/jwadhams/json-logic-js` |
| 固定版本 | **`2.0.5`**（`npm view` 与安装实测一致） |
| 最近发布 | 2024-07-09（`time.modified`） |
| 许可证 | **MIT**（`node_modules/json-logic-js/LICENSE` 首行 "The MIT License (MIT)"） |
| 规模 | 单文件 `logic.js` **475 行**，零运行时依赖 |
| 类型声明 | **无 `.d.ts`**（`package.json` 无 `types` 字段，目录内无声明文件） |
| 维护风险 | 单人维护、发布间隔较长（2024-07 为最后修改时间） |

### 2.2 受控实验（隔离目录 `/tmp/p006-gate3/js`，`npm install --no-save`）

实验脚本与完整输出：`docs/architecture/p006-gate3-experiments/jsonlogic-exp.mjs`、
`jsonlogic-limit-exp.mjs`、`jsonlogic-transcript.md`。摘要：

| ID | 验证点 | 表达式（简化） | 实测输出 | 结论 |
| --- | --- | --- | --- | --- |
| E1 | 布尔组合 and/or/not | `and(==a 1, !(==b 2))`，`{a:1,b:3}` | `true` | **原生支持** |
| E2 | 缺失输入 | `==missing 1` / `==missing null` / `!missing`，`{}` | `false` / `true` / `true` | **原生**（缺失 → `null`），但**无法区分"缺失"与"值为 null"** |
| E3 | 三值 UNKNOWN | `!unknownFlag`、`and(unknown,true)`、`or(unknown,false)` | `true` / `null` / `false` | **不支持**：UNKNOWN 被当作 falsy，`!UNKNOWN` 会得到 **TRUE**（危险：缺口被解释为"条件成立"） |
| E4 | 时间窗口 | `within(a,b,100)` | `ERROR: Unrecognized operation within` | **不支持** |
| E4b | 标量时间比较 | `>ts 1000` | `true` | 原生（仅比较，无窗口语义） |
| E5 | 确定性 | `map(b, *2)` 两次求值 + data 快照 | 两次均 `[2,4,6]`；data 未变 | **原生支持**（纯函数、无副作用） |
| E6 | 自定义算子 | `add_operation('held_for', …)` → `held_for(true,500)` | `{"cond":true,"ms":500}` | 可注册，但**全局可变注册表**、需自行定义语义（等于自建规则语言） |
| E7 | 类型严格性 | `==x '1'`，`{x:1}` | `true` | **弱类型**（P006 要求"禁止隐式类型转换"→ 冲突） |
| E8 | UNKNOWN 端到端风险 | `!(!=rising true)`、`held_for`、`sequence` | `!expr=true`；`held_for/sequence` ERROR | 见上 |

### 2.3 与冻结 M1 条件模型（10 类算子）逐项对照

| M1 条件 | json-logic-js 能力 | 判定 | 说明 |
| --- | --- | --- | --- |
| `edge`（rising/falling，仅 transition 触发） | 无事件语义；需外部把事件预处理成布尔输入 | **适配可用** | "仅 `origin=transition` 可触发"必须由调用方保证，库无法表达 |
| `level`（最后可靠状态，缺口→UNKNOWN） | `==`/`!` 可用 | **适配可用（有损）** | 缺口无法表达为 UNKNOWN（E3） |
| `threshold`（gt/gte/lt/lte/between + 单位/标定） | `>` `>=` `and` 组合（E4b） | **适配可用** | 单位与标定信息库内无概念 |
| `and` / `or` / `not`（三值） | 原生二值（E1） | **适配可用但语义不符** | FALSE 支配 UNKNOWN / TRUE 支配 UNKNOWN 的三值规则无法表达 |
| `held-for`（持续满足 durationMs） | 无（E8 ERROR） | **缺失** | 需状态机 + 时钟，库无状态 |
| `within`（窗口内目标出现） | 无（E4 ERROR） | **缺失** | |
| `sequence`（严格事件顺序 + 窗口） | 无（E8 ERROR） | **缺失** | |
| `missing-after`（deadline 内缺后续证据） | 无 | **缺失** | 需要"证据完整性"概念，库无 |
| 条件结果附带 `reasonCodes[]` / `evidenceEventIds[]` / `evaluatedAt` | 只返回值本身 | **缺失** | P006 §4.2 要求的结果证据链库不支持 |
| 条件 DAG 校验、引用完整性 | 无 | **缺失** | 需自建校验层 |
| 确定性求值 | 原生（E5） | **原生支持** | |

### 2.4 风险

| 项 | 事实 |
| --- | --- |
| 语义安全 | **E3 是最关键事实**：`!UNKNOWN → true`，若直接使用会把"信号缺口"判成"条件成立"，与 P006 §4.2 明文冲突 |
| 类型安全 | 弱类型相等（E7：`1 == "1"`），与"禁止隐式类型转换"冲突 |
| 隔离性 | `add_operation` 为**全局注册表**（E6），多租户/多模板下需自行隔离 |
| 工程性 | 无 `.d.ts`、单维护者、475 行单文件 → 体量小、易审计，但需自建类型与适配层 |
| 结论边界 | 若采用，必须自建三值语义层与时间算子——**是否属于"自建规则引擎"需架构侧判断**；本 Gate 不自行扩展实现 |

---

## 3. 候选 C — ERPNext Manufacturing

### 3.1 版本与许可（实测）

| 项 | 值 |
| --- | --- |
| 仓库 | `https://github.com/frappe/erpnext` |
| 固定版本 | tag **`v16.61.0`**，commit **`d770a3a62e21113b61c0c9fb932ad5ee236b74ef`** |
| 维护状态 | 近 24h 有推送（`pushed_at 2026-11-30T10:15:54Z`），41.7k stars |
| 许可证 | **GPL-3.0**（GitHub API `license.spdx_id = GPL-3.0`） |
| 技术栈 | Python（Frappe Framework / DocType 元数据驱动）、MariaDB/PostgreSQL、Redis、Node（前端） |

### 3.2 数据对象（`*.json` DocType 定义，字段数为实测）

| DocType | 文件 | 字段数 | 与 ForgePulse 相关的关键字段 |
| --- | --- | --- | --- |
| **Work Order** | `erpnext/manufacturing/doctype/work_order/work_order.json` | **90** | `production_item`, `qty`, `produced_qty`, `status`, `bom_no`, `planned_start_date`, `actual_start_date`, `actual_end_date`, `sales_order`, `project`, `company` |
| **Job Card** | `.../job_card/job_card.json` | **90** | `work_order`, `operation`, `workstation`, `for_quantity`, `total_completed_qty`, `time_logs`(子表), `status`, `actual_start_date`, `actual_end_date` |
| **Job Card Time Log** | `.../job_card_time_log/job_card_time_log.json` | **8** | `from_time`, `to_time`, `time_in_mins` |
| **Downtime Entry** | `.../downtime_entry/downtime_entry.json` | **11** | `workstation`, `from_time`, `to_time`, `operator`, `downtime`, `stop_reason` |
| **Quality Inspection** | `erpnext/stock/doctype/quality_inspection/quality_inspection.json` | **30** | `inspection_type`, `reference_type`, `reference_name`, `item_code`, `sample_size`, `readings`(子表), `status`, `inspected_by`, `verified_by`, `manual_inspection` |
| **Workstation** | `.../workstation/workstation.json` | **30** | `hour_rate`（产能/成本参数；无"理想节拍"字段） |

### 3.3 接口（集成入口，实测）

| 入口 | 证据 |
| --- | --- |
| REST 资源 API（Frappe 通用） | DocType 驱动：`/api/resource/{DocType}`（CRUD），`/api/method/{dotted.path}`（whitelisted 方法） |
| Whitelisted 业务方法 | `work_order.py` 中 **19** 处 `@frappe.whitelist`；`job_card.py` 中 **16** 处 |
| 关键业务方法 | `work_order.py:986 update_work_order_qty()`、`:3584 make_stock_entry(...)`；`job_card.py` 内 whitelisted（如 `:272`、`:941`、`:1734`…） |
| 变更通知 | Frappe hooks / webhooks（DocType 事件）；本 Gate 未部署实例，仅依据 DocType 与源码确认存在 |

### 3.4 与 ForgePulse 输入契约对应表（B04–B06，Gate 1 冻结契约）

| Gate 1 契约 | ERPNext 来源 | 对应质量 | 判定 |
| --- | --- | --- | --- |
| `ProductionContextFact{productRef, workOrderRef, idealCycleMs}` | Work Order `production_item` / `name`（工单号）/ `qty`；Job Card `operation` | `productRef`/`workOrderRef` 可直取；**`idealCycleMs` 无对应字段**（Workstation 仅 `hour_rate`） | **适配可用（缺理想节拍）** |
| `ProductionCountFact{quantity, window, sourceKind}` | Work Order `produced_qty`；Job Card `total_completed_qty` | 数量级可直取；窗口需由 `actual_start_date`/`actual_end_date` 或 Time Log 推导 | **适配可用** |
| `QualityCountFact{good, scrap, rework}` | Quality Inspection `readings` + `status`；`sample_size` | 有检验明细与状态，**但 `good/scrap/rework` 需按 `reference_type/reference_name` 聚合**，非现成字段 | **适配可用（需聚合口径）** |
| `OperatingStateFact{state, startAt, endAt, sourceKind, confirmed}` | Downtime Entry（`from_time`/`to_time`/`stop_reason`）；Job Card Time Log（作业时段） | 只覆盖"停机"与"作业"两段，**无 RUNNING/IDLE/FAULT 完整状态区间** | **部分适配** |
| `DowntimeReasonFact{reasonCode}` | Downtime Entry `stop_reason` | 原生 | **原生支持** |
| `ShiftFact` | ERPNext 侧为 Shift Assignment / Shift Type（本 Gate 未取，制造模块外） | 未验证 | **待验证（不在本轮候选范围之外扩展）** |
| `BusinessConfirmation`（确认/纠错审计链） | Frappe 文档版本/评论机制（通用能力） | 存在但语义为通用文档审计 | **适配可用（语义不对齐）** |

### 3.5 接入与风险

| 项 | 事实 |
| --- | --- |
| 接入复杂度 | **中**：以 HTTP REST 方式读取 DocType 数据；**不需要**部署完整 ERPNext 也能设计契约映射，但实际验证需实例 |
| **商业许可风险（重大）** | **GPL-3.0**：若以代码方式链接/分发需开源义务评估；纯 HTTP API 集成通常不传染，但**必须由法务/架构侧判定**，本 Gate 不裁决 |
| 维护风险 | 大项目、活跃维护；版本升级（v16.x）可能变更 DocType 字段，需版本锁定与契约测试 |
| 语义差异 | ERPNext 是"工单执行"模型（qty/produced_qty/operation）；ForgePulse 是"设备事件派生"模型。二者需经映射层，不能直接当作业务事实来源 |
| 数据归属 | ERPNext 为业务主数据所有者；ForgePulse 只应保存引用与派生事实（与 P006 §7.3 一致） |

---

## 4. 汇总矩阵（事实，不含结论）

| 能力（Gate 1 冻结） | A. Point85 v3.12.10 | B. json-logic-js 2.0.5 | C. ERPNext v16.61.0 |
| --- | --- | --- | --- |
| 时间档阶梯 / 损失分类（B06） | **原生**（`TimeCategory` **10** 档、`TimeLoss` 10 类、Pareto） | 缺失 | 部分（无 OEE 损失模型） |
| 停机原因模型（B04） | **原生**（`Reason` 层级 + 损失归类） | 缺失 | **原生**（Downtime Entry `stop_reason`） |
| 班次/排班（B05） | **原生**（Shift/Rotation/Team/Exception） | 缺失 | 部分（制造模块外，未验证） |
| 产量与质量数量（B05） | 适配（事件计数，无检验明细） | 缺失 | **原生**（produced_qty / Quality Inspection） |
| 工艺条件模型（M1，三值/时长/顺序） | 缺失（Nashorn 脚本，方向冲突） | 仅二值布尔；时间/顺序算子缺失 | 缺失 |
| 事件账本/去重/缺口/Replay（B02/B07） | 缺失 | 缺失 | 缺失（属 ForgePulse 自有能力） |
| 指标就绪性（M5 / MetricEvaluation） | 缺失 | 缺失 | 缺失 |
| 技术栈契合（TS+PG 核心） | 低（Java 25/JavaFX/JPA） | 高（纯 JS，475 行，零依赖） | 中（HTTP 集成） |
| 许可证 | MIT | MIT | **GPL-3.0（需法务评估）** |
| 维护活跃度 | 活跃（单维护者） | 低频（单人，2024-07） | 高度活跃（41.7k stars） |

---

## 5. 交由架构侧决策的问题（本 Gate 不回答）

1. **A**：是否接受"跨语言 OEE 域模型"作为概念参考/独立服务，而不是代码复用？若只取概念，是否需要逐字段对齐 `TimeCategory` 10 档（CORR-01）与 `TimeLoss` 10 类？
2. **B**：三值语义与时间算子若必须由我们自建，是否已越过"复用"边界、落入 Gate 4 的规则引擎设计？**（Pi 不判断，仅提出边界位置）**
3. **C**：GPL-3.0 在"HTPP API 集成"场景下的合规结论需法务意见；`idealCycleMs` 在 ERPNext 无对应字段，需确认来源。
4. 三候选均**不提供**：事件账本/去重/缺口、Replay 与历史版本解释、指标就绪性——这些属 ForgePulse 既有自有能力（P002–P005.3 已实现并有证据）。
5. 是否需要为 A 的"OEE 时间档阶梯"与 C 的"工单/质量对象"分别做**契约级**（非代码级）验证（Gate 4 前的受控实验）。

---

## 6. 复现命令与证据位置

```bash
# A. Point85（隔离目录）
git clone --depth 1 https://github.com/Point85/OEE-Domain.git      # tag v3.12.10
git clone --depth 1 https://github.com/Point85/OEE-Designer.git
cd OEE-Domain && head -3 LICENSE && grep -n "public enum TimeCategory" -A3 src/main/java/org/point85/domain/oee/TimeCategory.java

# B. json-logic-js（隔离目录，未写入生产依赖）
npm view json-logic-js version license
npm install --no-save json-logic-js@2.0.5
node docs/architecture/p006-gate3-experiments/jsonlogic-exp.mjs
node docs/architecture/p006-gate3-experiments/jsonlogic-limit-exp.mjs

# C. ERPNext（只取 DocType 定义，不部署）
curl -s https://api.github.com/repos/frappe/erpnext/tags?per_page=1        # v16.61.0 → d770a3a…
curl -s https://raw.githubusercontent.com/frappe/erpnext/<SHA>/erpnext/manufacturing/doctype/work_order/work_order.json
```

**隔离性声明**：以上命令均在 `/tmp/p006-gate3` 执行；仓库 `package.json` 未新增任何依赖（`git diff` 无 `package.json` 变更），生产代码零改动。

---

## 7. 更正记录（Corrections）

| 编号 | 日期 | 位置 | 原文 | 更正为 | 依据 | 是否影响决策 |
| --- | --- | --- | --- | --- | --- | --- |
| CORR-01 | 2026-11-30 | §1.2 / §1.3 / §4 汇总 | `TimeCategory` **11 档** | **10 档** | 固定 SHA `a289935…` 的 `oee/TimeCategory.java`（sha256 `af206f17…`）逐成员计数 | **否**（复用决策与档位数无关） |

同步复核（同一固定 SHA）：`TimeLoss` = 10、`OeeComponent` = 5、`OeeEventType` = 7，均与初版一致。
