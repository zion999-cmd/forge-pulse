# OEE 领域模型（P004，仅结构）

- 对应提案：§8、§12 V10
- 代码：`src/models/domain/oee.ts`
- 表：`shift_definition` / `shift_instance` / `production_context` / `equipment_operating_state`
  / `downtime_reason_definition` / `downtime_record` / `count_record` / `metric_definition` / `metric_rule_version`

> **P004 只定结构、关系与数据质量要求，不交付生产级 OEE 数值。**
> 客户口径未确认前，任何指标都不得被当作"已可计算"对外承诺。

## 1. 四类概念严格分离

| 概念 | 表 | 语义 |
| --- | --- | --- |
| 工艺阶段 | `process_phase` / `process_phase_definition` | 设备动作（下压/到底/焊弧），由规则派生 |
| 设备运行状态 | `equipment_operating_state` | running / idle / stopped / fault / unknown，**带来源** |
| 停机 | `downtime_record` | 时间区间 + 原因 + 是否人工确认 |
| 产量/质量 | `count_record` | production / good / scrap / rework，**带来源** |

**禁止**：把工艺阶段直接当运行状态；把周期数当合格产量；无来源地填入计数。

## 2. 运行状态必须带来源

```ts
type StateSource = 'plc' | 'sensor' | 'rule-derived' | 'manual'
```

同一时刻可能存在多来源状态（PLC 说 running、传感器观测 idle、规则派生 unknown）。
P004 要求**分别存储**，不允许静默合并成单一"事实"。
需要融合时由报表层声明优先级（P006 讨论），并保留证据。

## 3. 班次与生产上下文

- `shift_definition`：模板（起止时刻按工厂时区解释、是否跨零点、休息段）；
- `shift_instance`：实际班次区间（可被节假日/加班覆盖）；
- `production_context`：某设备在某时段的产品/工单/计划节拍/目标产量，`source` 标注 manual/mes/import。

## 4. 指标与口径版本

```ts
interface MetricRuleVersion {
  metricId; version;
  requires: ('shift'|'operating-state'|'count'|'downtime'|'planned-time')[];
  formula: string;   // 文字口径
  verified: boolean;
  effectiveFrom: number; effectiveTo: number | null;
}
```

`metricReadiness(metric, available)` 返回 `{ ready, missing[] }`：
只有全部必需数据具备时才允许声称可计算。

**V10 证据**：
- 缺 `planned-time` 时 `ready=false`，`missing=['planned-time']`；
- 数据齐备时才 `ready=true`；
- 1 个动作周期对应合格数 1180，断言两者不相等、无推导关系。

## 5. 与动作周期/指标的关系（P004 结论）

| 关系 | 是否允许 |
| --- | --- |
| 周期 → 产量 | ❌ 不允许直接换算（一模多件、空打、试模都会破坏） |
| 周期 → 性能开动率 | ⚠️ 需要计划节拍 + 有效产出定义（P006 定口径） |
| 运行状态 → 时间开动率 | ⚠️ 需要班次/计划时间 + 状态融合规则 |
| 停机记录 → 可用率损失 | ⚠️ 需已确认的停机区间与原因分类 |

## 6. 数据质量要求

1. 计数与停机必须带 `source`；`manual` 必须可追溯到人（P007 增加审计字段）。
2. `downtime_record.confirmed=false` 的记录只能进"待确认"视图，不进正式报表。
3. 缺少班次/计划时间时，不得以"设备在线时长"替代计划时间。
4. 跨通信缺口时段的产量与运行状态**只能标记为未知**，不得插值。
5. 指标口径变更必须新增 `metric_rule_version`，历史报表保留原口径版本。

## 7. 未实现（明确范围）

- OEE 实际计算、班次日历引擎、停机原因自动分类
- MES/ERP 工单与报工集成
- 报表与看板（P006）
