# 资源层级模型（P004）

- 对应提案：§4（工厂资源模型）、§12 V1/V7
- 表：`factory` / `workshop` / `production_line` / `equipment_type` / `equipment` / `equipment_assignment`

## 1. 层级

```
Factory（工厂，带 timezone）
  └── Workshop（车间）
        └── ProductionLine（产线）
              └── EquipmentAssignment（设备归属，时间区间）
                        └── Equipment（设备，引用 EquipmentType）
```

- 关联全部使用稳定 ID，不使用名称/编码作为外键；
- 同层级内 `code` 唯一（`workshop(factory_id, code)`、`production_line(workshop_id, code)`）。

## 2. 归属是时间区间，而不是一个字段

`equipment_assignment(equipment_id, line_id, effective_from_ms, effective_to_ms)`

- 迁线 = 关闭旧区间 + 新开区间（`effectiveTo = T`），**不修改旧行**；
- 同一设备的区间不得重叠（配置校验 `assignment.overlap`；DB 有 `CHECK` 保证区间顺序）；
- 历史统计必须按事件时间命中区间：

```sql
-- 按"当时所属产线"统计周期（PlantRepository.cycleCountByLine）
SELECT COUNT(*)
FROM cycle_record c
JOIN equipment_assignment a
  ON a.equipment_id = c.equipment_id
 AND a.effective_from_ms <= c.started_at_ms
 AND (a.effective_to_ms IS NULL OR c.started_at_ms < a.effective_to_ms)
WHERE a.line_id = ? AND c.started_at_ms BETWEEN ? AND ?
```

**V7 验证**：`press02` 从 `line-f1-a` 迁到 `line-f1-b` 后，
迁移前周期仍计 A 线 1 个、迁移后计 B 线 1 个，A 线迁移后为 0。

## 3. 设备类型

- `equipment_type(code, category)`：`hydraulic-press` / `butt-welder` / `conveyor`；
- 类型只是分类，**是否具备规则算法由 `rule_template` 决定**，不是由类型存在与否决定；
- 未登记规则实现的类型（如 `conveyor`）编译为 `rule.type = 'unconfigured'`（V5）。

## 4. 多工厂隔离

- 查询路径：设备 → 归属 → 产线 → 车间 → 工厂；
- 不同工厂/产线的设备与事件互不混淆（V1 断言两条产线的设备集合互斥）；
- 事件本身只带 `equipment_id`，不做 `factory_id` 冗余，避免两处真相；
  需要按工厂聚合时通过归属区间 JOIN。

## 5. 配置校验规则（已实现）

| 代码 | 含义 |
| --- | --- |
| `factory.timezone_missing` | 工厂缺时区（影响班次口径） |
| `workshop.factory_missing` / `line.workshop_missing` | 层级断链 |
| `equipment.type_missing` | 设备引用了不存在的类型 |
| `assignment.equipment_missing` / `assignment.line_missing` | 归属引用缺失 |
| `assignment.overlap` | 同一设备归属区间重叠 |
| `assignment.time_order` | `effectiveTo <= effectiveFrom` |
