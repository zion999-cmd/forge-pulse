# P007 验证记录（自动生成）

- 执行时间：2026-11-30T11:38:36.777Z
- 命令：`npm run verify:p007`
- 结果：**34/34 通过，0 失败**
- 覆盖：H1 摘要适配器自检、V01–V26 断言矩阵、AC-01/02/03/04/05/11/12 配置表达验收

| 检查 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- |
| H1 | 摘要适配器为真实 SHA-256（已知向量） | PASS | SHA-256("abc") = ba7816bf8f01cfea… |
| V01 | 正常 Profile 编译成功并产出计划 | PASS | plan: phases=2 cycles=1 digest=41243e929dbf… |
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
| V20 | 相同输入两次编译摘要与计划完全一致 | PASS | digest=41243e929dbffb8f…（两次一致） |
| V21 | 仅对象键顺序不同不改变摘要 | PASS | profile 键顺序反转后摘要不变 |
| V22 | 有业务意义的顺序改变会改变摘要（sequence / and 集合语义） | PASS | sequence 顺序变化→摘要变化；and 操作数顺序变化→摘要不变 |
| V23 | AC-05 第三类设备零专用代码编译成功 | PASS | 第三类设备编译成功：phases=1 cycles=1；process 模块无 press/welder/derive 引用 |
| V24 | AC-11 更换物理点位不改变逻辑角色身份 | PASS | 角色身份不变（press.bottom,press.start），pointId 由 press01.di0x → press01.di1x，摘要随之变化 |
| V25 | 与旧引擎严格隔离（不引用 derive/RuleConfig，不产出运行时结果） | PASS | 计划仅含编译产物（无 phases/cycles 实例），模块无旧引擎导入 |
| V26 | 纯函数：输入不被修改、无隐藏状态、不触达外部系统 | PASS | 输入冻结且未被修改；两次编译一致；模块无 fs/crypto/fetch/env/Date.now/random |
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
