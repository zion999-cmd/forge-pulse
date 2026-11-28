# 领域模型（P004）

- 阶段：P004 · 产品领域模型扩展、配置体系与规则架构定型
- 状态：**已实现并验证**（`npm run verify:p004` → 12/12；P001/P002/P003/P003.1 全部回归通过）
- 代码：`src/models/domain/`（纯模型，前后端共用）、`server/src/db/migration004.ts`、`server/src/config/`
- 原则：**不破坏 POC**（4 设备 / 7 点位原样可跑）、**单一规则引擎**（`src/models/derive.ts` 不变）

---

## 1. 分层视图

```
                 ┌──────────────────────────── 业务资源（Who） ───────────────────────────┐
                 │ Factory → Workshop → ProductionLine ←(时间区间)— Equipment ← EquipmentType │
                 └──────────────────────────────────┬─────────────────────────────────────┘
                                                    │ 逻辑信号点（业务身份）
                 ┌──────────────────────────────────▼─────────────────────────────────────┐
                 │ SignalPoint ──(时间区间/配置版本)── SignalBinding ── AcquisitionChannel    │
                 │                                                        │                     │
                 │                              AcquisitionEndpoint ────┘                    │
                 │                                        │                                     │
                 │                                    Collector                                 │
                 └──────────────────────────────────┬─────────────────────────────────────┘
                                                    │
                 ┌──────────────────────────────────▼─────────────────────────────────────┐
                 │ 规则：EquipmentType → RuleDefinition(implementationKey) → RuleVersion     │
                 │        → EquipmentRuleBinding(时间区间) + SignalRoleBinding(设备×版本×角色)│
                 │        → derive.ts（唯一算法）→ Phase / Cycle / Metric                    │
                 └────────────────────────────────────────────────────────────────────────┘
```

**关键解耦**：设备身份（`equipmentId`）与采集地址无关；换模块只改 `signal_binding`，
历史事件、点位 ID 与幂等键都不变（V9 验证事实身份保持）。

---

## 2. 实体与身份规则

| 实体 | 主键 | 身份不可变约束 |
| --- | --- | --- |
| Factory / Workshop / ProductionLine | `factoryId` / `workshopId` / `lineId` | 代码/名称可变，ID 不复用 |
| Equipment | `equipmentId` | 换线、换采集模块、换规则版本都不改 ID |
| EquipmentType | `equipmentTypeId` + `code` | 类型只是分类，**不代表已有规则算法** |
| Collector / AcquisitionEndpoint / AcquisitionChannel | `collectorId` / `endpointId` / `channelId` | 技术资源，可替换 |
| SignalPoint | `pointId` | 业务身份；`code`（DI-01 等）仅作展示 |
| RuleDefinition / RuleVersion | `ruleId` / `ruleVersionId` | 版本不可变；变更必须新增版本 |
| ProcessPhaseDefinition | `phaseKey` | 阶段含义与测量类型 |

时间区间型关系（历史统计不漂移）：

- `EquipmentAssignment(effectiveFrom, effectiveTo)` —— 设备属于哪条产线
- `SignalBinding(effectiveFrom, effectiveTo, configVersion)` —— 逻辑点位落在哪个物理通道
- `EquipmentRuleBinding(effectiveFrom, effectiveTo)` —— 设备在某段时间用哪个规则版本

解析函数（纯函数 / SQL 两处实现，语义一致）：

- `lineAt()` / `ruleVersionAt()`（TS，`src/models/domain/*`）
- `PlantRepository.lineAt()` / `ruleVersionAt()` / `cycleCountByLine()`（SQL，用于历史统计）

> **V7 证据**：`press02` 在 T1 从 A 线迁到 B 线，T0 的周期仍计入 A 线、T1 后的计入 B 线。

---

## 3. 与 POC 的兼容策略

| 关注点 | 策略 |
| --- | --- |
| 运行时模型 | 新配置**编译成**既有 `EquipmentConfig`（`compilePlant`），因此 `derive.ts`、ingest、API 不需要第二套实现 |
| 默认配置 | 未设置 `PLANT_CONFIG` 时仍用 `src/mock/equipmentConfig.ts`（POC 演示默认）；正式环境用 `server/config/plant.*.json` |
| 旧的 `equipment.kind` 列 | 保留为兼容列；**类型以 `equipment_type_id` 为准**。P004.1 起 `kind` 只允许 `press`/`welder`/`unclassified`，未知类型不再被写成 `press`（见 §7） |
| 旧的 `signal_point` 通道列 | 保留（兼容 P002/P003 路径）；P004 起以 `acquisition_channel` + `signal_binding` 为准，迁移已双写回填 |
| 规则版本字符串 | 旧 `rule_definition.rule_version` 表保留（历史 `cycle_record.rule_version` 外键依赖），新模型用 `rule_template` + `rule_version_def`，迁移时同 ID 回填 |

**V8 证据**：`plant.poc.json` 编译出的 4 设备 / 7 点位与原 `DEFAULT_EQUIPMENT` 逐项等价
（设备 ID、code、点位 ID、通道@地址、规则版本、start/bottom/arc 角色绑定）。

---

## 4. 未配置规则的设备（V5）

`RuleConfig` 新增 `type: 'unconfigured'`：

- 原始事件照常采集、幂等入库、可查询、可导出；
- **不产生阶段、周期、指标**；
- 状态为 `unknown`、质量 `uncertain`，理由写明"设备类型未配置规则实现"；
- 电平仍被跟踪（诊断用），不会伪装成"待机"。

这满足"未知设备类型不得自动套用压力机/焊机规则"的硬约束。

---

## 7. 旧类别适配（P004.1 R04）

```ts
// src/models/domain/plantConfig.ts
legacyKindOf(category) // 'press' → press；'welder' → welder；其余 → 'unclassified'
```

- 权威身份：`EquipmentConfig.equipmentTypeId` + DB `equipment.equipment_type_id`；
- `EquipmentConfig.kind` 仅为旧 Dashboard/图表适配字段，`unclassified` 不允许被渲染成压力机或焊机
  （图表显示"未定义指标"，卡片显示"未分类设备"并跳转采集诊断）；
- `CycleRecord.kind` 收窄为 `press | welder`：**周期只能来自有规则的设备**，未分类设备不产生周期；
- 旧库的 `equipment.kind` CHECK 由迁移重建放宽（`migrateToP004` 的 `equipmentTableRebuilt`），重建后执行 `foreign_key_check`。

## 5. 领域模型落地清单

| 提案要求 | 实现位置 |
| --- | --- |
| 工厂/车间/产线/设备/归属 | `src/models/domain/resources.ts` + `factory` / `workshop` / `production_line` / `equipment_assignment`（迁移时产线**按设备声明的 linea 名称推导**，见 P004.1 R01） |
| 采集器/端点/通道/逻辑点/绑定 | `src/models/domain/acquisition.ts` + `collector` / `acquisition_endpoint` / `acquisition_channel` / `signal_binding` |
| 设备类型 + 规则实现注册 | `src/models/domain/rules.ts`、`ruleRegistry.ts` + `equipment_type` / `rule_template` |
| 规则版本 + 设备绑定 + 角色绑定 + 阶段定义 | `src/models/domain/rules.ts` + `rule_version_def` / `equipment_rule_binding` / `signal_role_binding` / `process_phase_definition` |
| OEE 基础模型 | `src/models/domain/oee.ts` + 9 张 `*` 表（见 `oee-domain-model.md`） |
| 配置加载/校验/生命周期 | `src/models/domain/plantConfig.ts`、`server/src/domain/plant.ts`、`server/src/config/{store,cli}.ts`、`config_version` |

---

## 6. 明确未做（留给后续）

1. **PostgreSQL 驱动与真实库验证**（提案 P004 §9.5 明确不做；`P00x.md` 所述 PG 阶段顺延为 P005）。
2. 任意规则 DSL / 可视化编排（P007）。
3. 生产级 OEE 计算、班次日历引擎、MES 集成。
4. 多产线 Dashboard UI（前端仍展示现有 5 页，数据源可切换到正式配置）。
