# 规则架构（P004）

- 对应提案：§6（设备类型）、§7（规则编排模型）、§12 V5/V6
- 代码：`src/models/domain/{rules,ruleRegistry,plantConfig}.ts`、`src/models/{rules,derive}.ts`
- 表：`equipment_type` / `rule_template` / `rule_version_def` / `equipment_rule_binding` / `signal_role_binding` / `process_phase_definition`

## 1. 契约链

```
EquipmentType ──rule_template(implementationKey)──> RuleImplementation（代码注册）
                     │
                     └──> rule_version_def(parameters, 不可变)
                              ├── equipment_rule_binding（设备 × 时间区间）
                              └── signal_role_binding（设备 × 版本 × 角色 → 逻辑点位）
                                        │
                                        ▼
                             compilePlant() → EquipmentConfig.rule
                                        │
                                        ▼
                             derive.ts（唯一算法）→ Phase / Cycle / Metric
```

- **规则实现**是代码（`press-v1` / `welder-v1`），只负责"参数 + 角色点位 → `RuleConfig`"；
- **规则版本**是数据（不可变参数 + 生效区间），可切换、可追溯；
- **算法**只有一份：`src/models/derive.ts`，前端 Dashboard 与后端共用。

## 2. 注册表

```ts
interface RuleImplementation {
  key: string                       // 'press-v1'
  equipmentTypeCodes: string[]      // 适用类型（提示/校验）
  requiredRoles: string[]           // ['start','bottom'] / ['arc']
  description: string
  build({ ruleVersionId, parameters, resolveRole, roleLevels }):
    | { ok: true; rule: RuleConfig }
    | { ok: false; error: string }
}
registerRuleImplementation(impl)
```

内置：`press-v1`（两信号压力机，复用 P001 已验证阈值与边沿语义）、`welder-v1`（焊弧区间）。

新增工艺 = 新注册一个实现 + 新 `rule_template`/`rule_version_def`；
**采集端代码零改动**（提案 §6 要求）。

## 3. 角色绑定：为什么按"设备 × 版本 × 角色"

同一规则版本会被多台设备复用（三台压力机都是 `PRESS-RULE-v1`），
但各自的 `start`/`bottom` 指向不同点位。因此：

```
signal_role_binding(equipment_id, rule_version_id, role, point_id)
UNIQUE (equipment_id, rule_version_id, role)
```

早期实现按 `(rule_version_id, role)` 唯一，会导致 press02 复用 press01 的点位——
该缺陷在 V8（POC 编译等价性）中被测试发现并修正。

规则只按角色取名（`resolveRole('start')`），**与 DI 序号无关**；
未来三点压力机增加 `release` 角色即可，不需要改算法结构（提案 §7.4）。

## 4. 未知类型 / 未配置规则

| 情况 | 编译结果 | 运行行为 |
| --- | --- | --- |
| 类型有 `rule_template` 但无 `equipment_rule_binding` | `unconfigured`（reason=未绑定规则版本） | 只采集 |
| 类型无任何 `rule_template`（如 conveyor） | `unconfigured`（reason=规则定义缺失/实现未注册） | 只采集 |
| 实现未注册 | 配置校验报 `ruleDefinition.implementation_unknown` | 拒绝加载 |
| 角色缺失 | 配置校验报 `roleBinding.missing_roles`；编译期 `build` 返回错误 → `unconfigured` | 只采集 + 明确告警 |

**绝不**把未知类型默认当作压力机或焊机（V5 断言 `rule.type === 'unconfigured'`、0 周期 0 阶段）。

## 5. 规则版本切换与历史

- `ruleVersionAt(equipmentId, ts)` 解析任意时刻的生效版本（SQL 与 TS 各一份，语义一致）；
- 编译/重算使用**求值时刻**生效的版本；
- 派生记录带 `rule_version` 与 `cycle_key`（`equipmentId|startedAt|ruleVersion`），
  因此不同版本的同一动作不会被覆盖成同一行；
- **已知行为（风险已记录）**：重算会用"当前生效版本"重新解释历史事实，
  因此重算后的 `rule_version` 标签会变化。P005 计划：在摄入/首次派生时固化版本快照，
  重算仅对"未固化"区间生效。

**V6 证据**：`press03` 在 T0→`PRESS-RULE-v1`、T2→`PRESS-RULE-v2`；
同一事实集用两版本重算，分别标注 v1/v2 且 `cycleKey` 不同。

## 6. 阶段定义

`process_phase_definition` 只描述**阶段身份与测量类型**（`duration` / `state`），
不包含判定逻辑；判定仍由规则实现 + `derive.ts` 完成。
新增阶段必须新增定义，避免"未定义阶段"悄悄出现在报表里（V4 断言阶段键集合）。

## 7. 配置校验（规则相关）

| 代码 | 含义 |
| --- | --- |
| `ruleDefinition.type_missing` | 规则模板引用的设备类型不存在 |
| `ruleDefinition.implementation_unknown` | 实现键未注册 |
| `ruleVersion.rule_missing` | 版本引用的模板不存在 |
| `equipmentRuleBinding.overlap` | 同一设备规则版本区间重叠 |
| `equipmentRuleBinding.version_missing` | 绑定的版本不存在 |
| `roleBinding.missing_roles` | 某设备生效版本缺必需角色 |
| `roleBinding.duplicate_role` | 同设备/版本重复角色 |
| `compile.rule_build_failed` | 参数非法导致构造失败 |
