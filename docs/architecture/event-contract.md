# 事件契约（Event Contract v1）

- 阶段：P002
- 状态：**已实现并验证**（`npm run verify:p002` S1–S3 / E1–E3 / W1–W2 / I1–I5 / C1–C2 / A1–A9）
- 代码：`src/models/contract.ts`（契约与纯函数）、`src/models/types.ts`（领域类型）
- 版本：`CONTRACT_VERSION = 1`，字段变更必须升版本并在 API 中体现

---

## 1. 分层与职责

```
Physical Signal（DI 电平 / 焊弧信号）
      ↓  采集端采样 + 边沿识别
Signal Event（不可变事实）
      ↓  规则引擎（src/models/derive.ts，前后端唯一实现）
Equipment Action / State（当前阶段、DI 状态、数据质量）
      ↓
Process Phase / Cycle（阶段区间、周期记录，可追溯规则版本与证据事件）
      ↓
Metric / KPI（指标定义独立，按设备类型区分）
```

每层只引用下一层的输出；**不允许跨层直接推算**（例如由通信状态推断动作）。

---

## 2. 对象清单（提案 §5 对应关系）

| 提案对象 | 实现 | 持久化 |
| --- | --- | --- |
| Equipment | `EquipmentConfig` | `equipment` |
| SignalPoint | `SignalPointConfig` | `signal_point` |
| SignalEvent | `SignalEvent` | `signal_event` |
| EquipmentState | `EquipmentState` + `EquipmentStateDto` | `equipment_state` |
| ProcessPhase | `ProcessPhaseRecord` | `process_phase` |
| CycleRecord | `CycleRecord` | `cycle_record` |
| MetricDefinition | `MetricDefinition` / `METRIC_DEFINITIONS` | `cycle_record.metric_*` + API `/metrics` |
| AcquisitionHealth | `AcquisitionHealthRecord` + `DataGap` | `acquisition_health` / `data_gap` |

规则定义：`rule_definition`（版本 + 主体 JSON + 是否现场核实）。

---

## 3. 字段语义（实现事实）

### 3.1 信号事件 `signal_event`

| 字段 | 类型 | 语义与约束 |
| --- | --- | --- |
| `event_id` | text PK | 事件标识。夹具/采集端生成，全局唯一 |
| `dedupe_key` | text **UNIQUE** | 幂等键：`equipmentId\|pointId\|observedAt\|edge\|level`。**不含自增序号**，重放/重启/重复投递结果相同 |
| `schema_version` | int | 契约版本 |
| `equipment_id` / `point_id` | text FK | 稳定 ID，来自配置（`press01` / `press01.di01`），不使用数组下标 |
| `channel` | text | 冗余通道号（`DI-01`），便于导出与人工核对 |
| `level` | 0/1 | **原始电平**，不做有效电平翻转 |
| `edge` | rising/falling | **电气边沿**（0→1 / 1→0），不是"动作开始/结束" |
| `observed_at_ms` | bigint | 采集侧观测时刻。Modbus 无硬件时间戳时为**轮询观测时刻**，不得表述为物理动作的精确发生时间 |
| `received_at_ms` | bigint | 业务层接收时刻，用于时延与缺口判定 |
| `sequence` | bigint? | 设备/采集端单调序号，用于乱序检测 |
| `quality` | good/uncertain/bad | 信号质量（见 §5） |
| `event_origin` | transition/snapshot | **P003.1**：`transition`=真实电平变化；`snapshot`=首次采集/通信恢复的电平快照，**不参与动作与周期识别** |
| `collector_id` | text? | 采集端标识，多源接入防串号 |

**逻辑有效电平不落在事件里**：有效电平由 `signal_point.active_level` 与规则 `activeLevels` 决定，事件只记录物理电平。这是"原始信号值 vs 逻辑有效状态"分离的落地点。

### 3.2 派生对象

| 字段 | 语义 |
| --- | --- |
| `cycle_key` | **跨重算稳定**：`equipmentId\|startedAt\|ruleVersion`。不使用自增序号（重算顺序变化会漂移） |
| `rule_version` | 产生该周期/阶段时生效的规则版本，历史记录不随规则更新而改变 |
| `evidence_event_ids` | 生成该周期/阶段所依据的原始事件 ID（可回溯） |
| `segments` | 周期分段（`pressing` / `bottom` / `return` / `arc`），仅包含实际观测到的阶段 |
| `status` | `ok` / `anomaly` / `incomplete`，异常语义见 §5 |
| `inferred`（阶段） | 该阶段是否为推断（当前只有"回位"标 `true`） |

### 3.3 时间

- 传输格式：`{ epochMs: number, iso: string }`（API），存储为 bigint 毫秒。
- 不使用本地时区字符串；ISO 一律 UTC（`Z` 结尾）。
- `observed_at` 与 `received_at` 语义不同，`received_at - observed_at` 即链路时延（含批量补传）。

---

## 4. 幂等与顺序

| 问题 | 处理 |
| --- | --- |
| 重复投递 | `dedupe_key` 唯一约束 + `ON CONFLICT DO NOTHING`；重复计入 `ingest_batch.duplicate_count`（验证 I1） |
| 乱序到达 | 摄入时按 `observedAt → sequence → dedupeKey` 稳定排序后重算（验证 I2）；乱序条数记录在 `ingest_batch.out_of_order_count` |
| 重启 | 派生结果为纯函数输出，从库中读回事实即可复算（验证 I4） |
| 分批 vs 单批 | 结果一致（验证 I5） |
| 历史重算 | `cycle_record` 以 `cycle_key` UPSERT，重算不产生重复行 |

---

## 5. 数据质量、异常与缺口

| 概念 | 取值 | 触发条件 |
| --- | --- | --- |
| 事件质量 | `good` | 采集链路正常 |
| | `uncertain` | 去抖窗口内抖动、通信质量下降（degraded）、链路重传 |
| | `bad` | 校验失败、通道异常、通信中断期间的数据 |
| 设备状态质量 | `good/uncertain/bad` | 聚合当前事件质量 + 通信状态 + 陈旧判定（`staleSignalMs`） |
| 缺口 `data_gap` | `comm-loss` / `ingest-failure` / `db-unavailable` | 通信 offline→online 之间构成一段缺口；**缺口内不生成任何事件/周期** |
| 周期异常 | `CYCLE_SPANS_GAP` | 周期区间与通信缺口相交 → `status=incomplete`、`quality=bad`，时长不可信 |
| | `PRESS_NO_BOTTOM` | 下压后未检测到"到底"信号 → `status=incomplete` |
| | `PRESS_STROKE_OUT_OF_RANGE` | 下压段耗时超出规则上下限 → `status=anomaly` |
| | `WELD_ARC_OUT_OF_RANGE` | 焊弧时长超出规则区间 → `status=anomaly` |
| | `SIGNAL_FLICKER` | 去抖窗口内反复跳变（信号质量问题，不改写事实） |

**红线**：任何情况下不得用"补数据"方式填补缺口；缺口只能标记（验证 C2）。

**快照语义（P003.1 F03）**：首次采集与通信恢复产生的电平事件 `origin=snapshot`，
只更新电平基线与质量，不得据此开启/闭合周期——否则"启动时 DI 已为高电平"会伪造一个动作起点。

**跨缺口周期（P003.1 F04）**：周期区间与 `data_gap` 相交时，由同一规则引擎降级为
`incomplete` + `quality=bad` + `CYCLE_SPANS_GAP`，不得作为正常周期参与统计解读。

---

## 6. 稳定性约束（可演进而不破坏历史）

1. `equipment_id` / `point_id` 一经使用不得复用或改义；新增设备/点位只追加。
2. 新增 DI 不修改采集核心：只需 `signal_point` 增行 + 规则引用；历史事件不受影响。
3. 同类型设备复用规则模板（三台压力机共用 `PRESS-RULE-v0.1-demo`）。
4. 规则变更必须升 `rule_version`；`cycle_record.rule_version` 保留计算时版本，**新旧口径不得无声明合并统计**。
5. 指标按设备类型分离：`press-action`（下压段）与 `arc-duration`（焊弧时长）语义不同，禁止合并为同一工艺指标。

---

## 7. 与现有 Dashboard 的关系

- 前端 `MockEquipmentProvider` 与后端 `IngestionService` 使用**同一个** `derive.ts`；
- 新增的 `phases`、`cycleKey`、`ruleVersion`、`evidenceEventIds` 为可选字段，Dashboard 77 项验收无回退；
- 前端 `EventQuery` 过滤语义与 `Repository` / API 过滤保持一致（设备、时间、类型、质量）。
