# P007 验证记录（自动生成）

- 执行时间：2026-11-30T14:30:02.819Z
- 命令：`npm run verify:p007`
- 结果：**60/60 通过，0 失败**
- 覆盖：H1 摘要适配器自检、V01–V26 断言矩阵、AC-01/02/03/04/05/11/12 配置表达验收

| 检查 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- |
| H1 | 摘要适配器为真实 SHA-256（已知向量） | PASS | SHA-256("abc") = ba7816bf8f01cfea… |
| V01 | 正常 Profile 编译成功并产出计划 | PASS | plan: phases=2 cycles=1 digest=e4120f734829… |
| V02 | 未知 schemaVersion 被阻断 | PASS | schemaVersion=99 → PROFILE_SCHEMA_UNSUPPORTED |
| V03 | 重复 ID 被阻断（roleKey / conditionId / phaseId） | PASS | 重复项检出 3 条 PROFILE_DUPLICATE_ID |
| V04 | 非法枚举与缺失字段被阻断 | PASS | 非法枚举 + 缺失 createdBy 均被阻断并定位 |
| V05 | M1 十类条件全部被接受 | PASS | 条件 11 个，覆盖 10 类算子 |
| V06 | 条件参数非法被阻断（held-for 时长 / threshold between） | PASS | durationMs=0 与 between 缺 upper 均返回 CONDITION_ARGUMENT_INVALID |
| V07 | 条件引用不存在被阻断 | PASS | not → c-missing：CONDITION_REFERENCE_MISSING @ conditions[2].arguments（relatedIds=c-missing） |
| V08 | 条件 DAG 环被检测 | PASS | 环被检出：条件 DAG 存在循环：c-a → c-b → c-a |
| V09 | 角色解析到逻辑点位（不含物理通道） | PASS | press.bottom→press01.di02, press.start→press01.di01 |
| V10 | 必需角色缺少绑定被阻断 | PASS | 缺少 press.bottom 绑定 → ROLE_BINDING_MISSING |
| V11 | 信号类型与单位不匹配被阻断 | PASS | 类型不匹配与单位不匹配均被阻断 |
| V12 | 同一角色绑定冲突被阻断 | PASS | 重复绑定 → ROLE_BINDING_CONFLICT（含两条绑定证据） |
| V13 | 阶段引用不存在的条件被阻断 | PASS | phases[0].startConditionId=c-ghost → PROCESS_REFERENCE_MISSING |
| V14 | 动作引用不存在的阶段被阻断 | PASS | requiredPhaseIds=[ph-ghost] → PROCESS_REFERENCE_MISSING |
| V15 | 周期引用不存在的动作被阻断 | PASS | requiredActionIds=[act-ghost] → PROCESS_REFERENCE_MISSING |
| V16 | 策略取值与组合非法被阻断 | PASS | 非法 sourcePolicy 与 countingPolicy=none+quantityPerCycle 均被阻断 |
| V17 | 半开区间相邻不重叠可编译 | PASS | [from,from+1000) 与 [from+1000,∞) 相邻合法 |
| V18 | 无效区间被阻断 | PASS | to==from → EFFECTIVE_INTERVAL_INVALID |
| V19 | 生效区间重叠被阻断 | PASS | 重叠区间 → EFFECTIVE_INTERVAL_OVERLAP（含两条 assignment 证据） |
| V20 | 相同输入两次编译摘要与计划完全一致 | PASS | digest=e4120f7348298687…（两次一致） |
| V21 | 仅对象键顺序不同不改变摘要 | PASS | profile 键顺序反转后摘要不变 |
| V22 | 有业务意义的顺序改变会改变摘要（sequence / and 集合语义） | PASS | sequence 顺序变化→摘要变化；and 操作数顺序变化→摘要不变 |
| V23 | AC-05 第三类设备零专用代码编译成功 | PASS | 第三类设备编译成功：phases=1 cycles=1；process 模块无 press/welder/derive 引用 |
| V24 | AC-11 更换物理点位不改变逻辑角色身份 | PASS | 角色身份不变（press.bottom,press.start），pointId 由 press01.di0x → press01.di1x，摘要随之变化 |
| V25 | 与旧引擎严格隔离（不引用 derive/RuleConfig，不产出运行时结果） | PASS | 计划仅含编译产物（无 phases/cycles 实例），模块无旧引擎导入 |
| V26 | 纯函数：输入不被修改、无隐藏状态、不触达外部系统 | PASS | 输入冻结且未被修改；两次编译一致；模块无 fs/crypto/fetch/env/Date.now/random |
| F01-1 | 缺少 requiredPhaseIds / requiredActionIds 被结构化阻断 | PASS | 缺少 requiredPhaseIds / requiredActionIds → PROFILE_FIELD_INVALID（定位到字段） |
| F01-2 | metricDefinitionIds / requiredRoles 元素类型错误被阻断 | PASS | metricDefinitionIds / requiredRoles 的类型错误均被阻断（元素类型 + 数组类型） |
| F01-3 | 非法时间线 / 绑定 / 能力结构不抛异常且返回结构化错误 | PASS | 时间线/绑定/能力三类非法结构均返回 ok:false + PROFILE_FIELD_INVALID（无异常抛出） |
| F01-4 | 恶意/残缺输入不抛异常（null 元素、非对象、缺失 ID） | PASS | 5 类恶意/残缺输入均返回结构化失败（无异常、无部分计划） |
| F02-1 | 同一 Profile 用于设备 A/B：角色解析互不混合 | PASS | A→pressA01.di02,pressA01.di01 / B→pressB01.di02,pressB01.di01；摘要不同 |
| F02-2 | 不同设备同 roleKey 不再误报绑定冲突 | PASS | A/B 各有同名角色绑定 → 编译 A 时无 ROLE_BINDING_CONFLICT |
| F02-3 | 跨设备错绑被识别为点位不属于目标设备 | PASS | 跨设备错绑 → SIGNAL_POINT_NOT_OWNED（点位 pressB01.di02,eq-press-b01） |
| F02-4 | 未指定目标设备或绑定指向不存在点位被阻断 | PASS | 空 equipmentId → EQUIPMENT_ID_MISSING；不存在点位 → SIGNAL_POINT_NOT_FOUND（两种错误可区分） |
| F03-1 | edge / threshold 的角色类型受限 | PASS | edge↛number、threshold↛boolean 均返回 SIGNAL_TYPE_MISMATCH |
| F03-2 | level.equals 与角色类型不一致被阻断（禁止隐式转换） | PASS | boolean 角色 + equals="true" → CONDITION_ARGUMENT_INVALID（要求 boolean） |
| F03-3 | threshold 需要已声明单位且点位已标定 | PASS | 未标定 → SIGNAL_UNIT_MISMATCH（含"标定"提示）；已标定 → 编译通过 |
| F03-4 | 被条件引用的 optional 角色必须有绑定 | PASS | optional 角色被条件引用但无绑定 → ROLE_BINDING_MISSING（消息标注引用原因） |
| F04-1 | 定义数组重排不改变计划与摘要 | PASS | roles/conditions/phases/actions/cycles 逆序 → 计划与摘要完全一致 |
| F04-2 | 条件乱序不改变稳定拓扑序 | PASS | 拓扑序稳定：c-bottom-fall → c-bottom-rise → c-chain-1 …（含 7 个条件） |
| F04-3 | sequence 顺序改变与语义变化都必须改变摘要 | PASS | sequence 改序与 maxDurationMs 变更均改变摘要（无摘要碰撞） |
| F05-1 | 同设备多版本：只解析目标版本的绑定与时间线 | PASS | v2 解析 press01.di21,press01.di22；时间线仅 a-v2（v1 旧绑定被忽略，未触发 SIGNAL_POINT_NOT_FOUND） |
| F05-2 | 同设备同角色跨版本不误判绑定冲突 | PASS | v1 + v2 同角色绑定共存 → 无 ROLE_BINDING_CONFLICT（各自版本独立） |
| F05-3 | 旧版本绑定不得被借用来补新版本缺口 | PASS | 仅存在 v1 绑定时编译 v2 → ROLE_BINDING_MISSING（不回退旧版本） |
| F06-1 | 设备 B 的增删改不影响设备 A 的计划与摘要 | PASS | B 缺席 / 存在 / 实质变更 → A 的计划与摘要完全一致 |
| F06-2 | 设备 A 的有效绑定/能力/时间线变化必须改变摘要 | PASS | A 的绑定 / 已用能力 / 生效区间变化 → 摘要分别改变 |
| F06-3 | 设备 A 未参与计划的点位噪声不进入摘要 | PASS | 额外未绑定点位不影响摘要（摘要只含计划相关输入） |
| F07-1 | metricReferences 缺省时按可选字段处理 | PASS | metricReferences 缺省（阶段不引用指标）→ 编译通过（可选字段） |
| F07-2 | metricReferences 显式错误类型必须结构化报错 | PASS | 4 类错误容器 + 1 类错误元素 → PROFILE_FIELD_INVALID（不静默转空数组） |
| F08-1 | 同一设备跨版本区间重叠被阻断（含两条 assignment） | PASS | v1[from, from+2000) 与 v2[from+1000, ∞) 重叠 → EFFECTIVE_INTERVAL_OVERLAP（v1-wide + v2-overlap） |
| F08-2 | 跨版本相邻半开区间合法且不进入他人计划 | PASS | v1 与 v2 相邻半开区间 → 编译通过；plan.effectiveTimeline 仅含 v2 |
| F08-3 | 不同设备的时间线互不影响（含他设备内部重叠） | PASS | 编译 A 时 B 的重叠不影响；编译 B 时同设备跨版本重叠被检出 |
| AC-01 | 配置表达验收 AC-01 | PASS | 压力机两个逻辑信号（下压/到底） → phases=2 actions=1 cycles=1 |
| AC-02 | 配置表达验收 AC-02 | PASS | 压力机增加上死点信号（第三个角色） → phases=3 actions=1 cycles=1 |
| AC-03 | 配置表达验收 AC-03 | PASS | 对焊机仅焊弧信号 → phases=1 actions=1 cycles=1 |
| AC-04 | 配置表达验收 AC-04 | PASS | 对焊机增加门位/盖板信号 → phases=3 actions=1 cycles=1 |
| AC-05 | 配置表达验收 AC-05 | PASS | 第三类设备（清洗槽：启动/结束两点） → phases=1 actions=1 cycles=1 |
| AC-11 | 配置表达验收 AC-11 | PASS | 压力机更换 I/O 模块（逻辑身份不变） → phases=2 actions=1 cycles=1 |
| AC-12 | 错误配置编译失败并定位（不产出部分计划） | PASS | AC-12 阻断并定位：PROCESS_REFERENCE_MISSING@phases[0].startConditionId；CONDITION_ARGUMENT_INVALID@conditions[0].arguments.upper |

## 边界

- 本记录只证明**配置可编译**：结构、引用、DAG、时间线、确定性与设备无关性。
- **不证明**工艺可执行（无条件求值/状态机），也**不证明**现场工艺正确（L5 未达成）。
- 未运行任何在线派生、未写数据库、未修改既有 Golden Case 预期。
