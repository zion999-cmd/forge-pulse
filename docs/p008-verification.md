# P008 验证记录（自动生成）

- 执行时间：2026-12-01T19:14:10.823Z
- 命令：`npm run verify:p008`
- 结果：**106/106 通过，0 失败**
- 分组：A(8) · B(18) · C(10) · D(10) · E(14) · F(10) · G(7) · F01(5) · F02(5) · F03(5) · F04(4) · F06(3) · F07(3) · F08(4)

| 分组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | A1 | NOT UNKNOWN 仍为 UNKNOWN | PASS | 无证据时依赖条件为 UNKNOWN（不以 FALSE 代替） |
| A | A2 | 无证据时 level 为 UNKNOWN（不是 FALSE） | PASS | level/edge 在无证据时保持 UNKNOWN/未激活 |
| A | A3 | AND(FALSE, UNKNOWN) = FALSE | PASS | AND 结果 FALSE（FALSE 支配 UNKNOWN） |
| A | A4 | UNKNOWN 不会被 !missing 变成 TRUE（负例 N1） | PASS | NOT UNKNOWN = UNKNOWN |
| A | A5 | onUnknown=block 阻止下游迁移 | PASS | block：UNKNOWN 不迁移状态，并有诊断 |
| A | A6 | onUnknown=diagnose 保留 UNKNOWN 并产出诊断 | PASS | diagnose：UNKNOWN 保留 + 诊断 |
| A | A7 | 严格类型：level.equals 只与布尔比较 | PASS | edge 条件在确认边沿后为 TRUE，其余为 FALSE（无隐式类型比较） |
| A | A8 | 条件求值携带证据 ID 与 evaluatedAt | PASS | 条件状态包含 lastTruth/evaluatedAt 等可追溯字段 |
| B | B1 | edge rising 在确认边沿处激活 | PASS | 边沿证据被消费（阶段在起始激活时创建） |
| B | B2 | snapshot 不激活 edge（负例 N2） | PASS | snapshot 建立基线但不激活 |
| B | B3 | edge falling 用于周期闭合条件 | PASS | c-bottom-fall 激活后周期闭合 |
| B | B4 | level 真值随确认电平变化 | PASS | level 条件真值 TRUE |
| B | B5 | threshold between 含边界 | PASS | between 下界包含（10 命中 [10,20]） |
| B | B6 | threshold 未标定 → UNKNOWN | PASS | 未标定数值阈值 → UNKNOWN |
| B | B7 | threshold NaN 不可用 → UNKNOWN | PASS | NaN 阈值 → UNKNOWN |
| B | B8 | not 条件取反三值 | PASS | NOT(level=false) → TRUE |
| B | B9 | held-for 未满足时长 → UNKNOWN/未激活 | PASS | held-for 窗口未满 → UNKNOWN |
| B | B10 | held-for 满足时长 → TRUE | PASS | held-for 700ms → TRUE |
| B | B11 | within 窗口内出现目标 | PASS | 窗口内观测到 target → TRUE |
| B | B12 | within 窗口逾期且证据完整 → FALSE | PASS | 窗口闭合且无目标 → FALSE |
| B | B13 | within 窗口与缺口相交 → UNKNOWN | PASS | 窗口被缺口覆盖 → UNKNOWN |
| B | B14 | sequence 按序匹配 → TRUE | PASS | start→end 顺序匹配 → TRUE |
| B | B15 | sequence 顺序颠倒不宣称成功 | PASS | 乱序 → UNKNOWN |
| B | B16 | missing-after 到期且证据完整 → TRUE | PASS | trigger 后到期未出现 target → TRUE（缺失被证明） |
| B | B17 | missing-after 未到期 → UNKNOWN | PASS | 截止前保持 UNKNOWN |
| B | B18 | missing-after 目标已出现 → FALSE | PASS | target 出现 → FALSE（缺失未成立） |
| C | C1 | snapshot 只建立基线 | PASS | 基线电平=1 且无逻辑边沿事件 |
| C | C2 | 回跳被去抖抑制（负例 N5 相关） | PASS | 轮询去抖抑制回跳，未产生伪周期 |
| C | C3 | 轮询等待确认期间为 provisional | PASS | 待确认期间不产生阶段实例 |
| C | C4 | 去抖确认后产生逻辑边沿 | PASS | 确认后启动 ph-pressing |
| C | C5 | 人工采样不产生可激活动作 | PASS | 人工采样仅记录，不激活 |
| C | C6 | bad 质量事件使逻辑值不可用 | PASS | bad → 逻辑值 null + 诊断 |
| C | C7 | 陈旧逻辑值 → UNKNOWN | PASS | 超过 staleAfterMs → UNKNOWN 诊断 |
| C | C8 | 非交替边沿被抑制（负例：不虚增动作） | PASS | 连续两次 rising 只产生一个事实 |
| C | C9 | 重复投递被去重（负例 N5） | PASS | 同 dedupeKey 重投 → 不产生新事实 |
| C | C10 | 重启恢复：snapshot 后不补造 transition | PASS | 恢复快照只重建基线 |
| D | D1 | 未闭合缺口保持不可判定 | PASS | 未闭合缺口 → 不判定完成 |
| D | D2 | 跨缺口周期不得按正常完成判定 | PASS | 跨缺口周期 lifecycle=incomplete gap=true |
| D | D3 | 缺口不确认 missing-after（负例 N3） | PASS | 缺口窗口 missing-after → UNKNOWN |
| D | D4 | watermark 前窗口未终结 → UNKNOWN | PASS | watermark 未过窗口 → UNKNOWN |
| D | D5 | watermark 过窗口后按证据完整判定 | PASS | watermark 过窗口且无缺口 → FALSE |
| D | D6 | 迟到超预算 → 标记需重算 | PASS | 越界迟到 → LATE_BEYOND_FINALIZATION |
| D | D7 | 迟到在预算内可重算 | PASS | 预算内迟到参与重算，无越界标记 |
| D | D8 | 未到 deadline 不宣称缺失 | PASS | deadline 前保持 UNKNOWN |
| D | D9 | 缺口区间不补造完成时长 | PASS | 周期 endAt=null completed=null |
| D | D10 | 缺口事实不产生电平变化 | PASS | 缺口只影响可判定性 |
| E | E1 | 完整动作生成阶段与周期 | PASS | phases=2 cycles=1 |
| E | E2 | 阶段生命周期与评价分离 | PASS | ph-pressing: lifecycle=complete evaluation=ok |
| E | E3 | 未闭合阶段 completedDurationMs=null（负例 N4） | PASS | active：endAt=null / completedDurationMs=null / elapsed>0 |
| E | E4 | 超时只标记 incomplete 不填终点 | PASS | 超时 → incomplete / endAt=null / completed=null |
| E | E5 | abort 条件关闭为 aborted | PASS | abort 条件 → aborted |
| E | E6 | 重叠启动关闭旧实例为 incomplete | PASS | 重叠 → 旧实例 incomplete |
| E | E7 | 动作独立身份与完成时长 | PASS | action:act-stroke:1000000 lifecycle=complete |
| E | E8 | 动作缺必需阶段 → incomplete 且诊断 | PASS | 缺阶段 → incomplete + 诊断 |
| E | E9 | 周期计数候选 | PASS | countingPolicy=candidate → countCandidate=2 |
| E | E10 | countingPolicy=none 不产生候选 | PASS | countCandidate=null |
| E | E11 | 周期缺必需动作 → incomplete + 异常 | PASS | 缺动作 → incomplete + PROCESS_CYCLE_MISSING_ACTION |
| E | E12 | 跨缺口周期产生异常且不算正常完成 | PASS | 缺口相交标记 + 生命周期降级 |
| E | E13 | 候选运行状态只在传感器条件驱动下产生 | PASS | 候选状态 + candidateOnly 标记 |
| E | E14 | 异常记录带 provisional 标记（真实超时异常） | PASS | PROCESS_PHASE_TIMEOUT provisional=true severity=warning |
| F | F1 | 设备 B 的证据被拒绝（不混算） | PASS | 设备隔离：他设备证据被拒 |
| F | F2 | 状态与计划设备不一致时拒绝推进 | PASS | 跨设备状态 → STATE_MISMATCH |
| F | F3 | 相邻版本计划各自独立（AC-08 基础） | PASS | v1/v2 摘要不同；跨版本状态被拒 |
| F | F4 | 分批推进与一次性推进结果等价 | PASS | 单批/分批闭环周期一致（1 个） |
| F | F5 | 乱序到达结果一致 | PASS | 乱序输入 → 结果一致 |
| F | F6 | 重复重投不额外生成周期（负例 N5） | PASS | 重投同一事实 → 周期数不变 |
| F | F7 | 同一输入两次运行完全一致 | PASS | 确定性：两次运行结果全等 |
| F | F8 | provenance 携带版本与摘要 | PASS | engine=process-engine-v1 policy=policy-test-v1 |
| F | F9 | 缺少点位策略 → 校验失败 | PASS | 缺策略 → POLICY_POINT_MISSING（不使用默认值） |
| F | F10 | finalize 关闭未完成实例且不填时长 | PASS | finalize 关闭 1 个阶段，未填完成时长 |
| G | G1 | AC-01 压力机两点产生阶段与周期 | PASS | AC-01：阶段与周期均生成 |
| G | G2 | AC-02 增加上死点后新增回程阶段 | PASS | AC-02：ph-returning complete end=1001200 duration=400 |
| G | G3 | AC-03 焊弧单点只产出焊弧段 | PASS | AC-03：仅焊弧段 |
| G | G4 | AC-05 第三类设备无需专用分支 | PASS | AC-05：通用配置可直接执行 |
| G | G5 | AC-06 抖动不虚增动作次数 | PASS | AC-06：抖动不产生周期 |
| G | G6 | AC-07 缺口 → 不可判定而非虚构时间 | PASS | AC-07：缺口 → 标记且不虚构完成时长 |
| G | G7 | AC-08 跨版本区间按起点计划归属 | PASS | AC-08：周期归属 profile-press-2pt-v1（起点版本完成）；切换到 v2 计划被拒绝（契约缺口已登记） |
| F01 | F01-1 | threshold 上界：20 命中、20.01 未命中 | PASS | between[10,20]: 20→TRUE / 20.01→FALSE |
| F01 | F01-2 | threshold 下界与越界（10 命中、9.99 未命中） | PASS | 10→TRUE / 9.99→FALSE |
| F01 | F01-3 | 未标定与 NaN 的数值阈值 → UNKNOWN | PASS | 未标定→UNKNOWN / NaN→UNKNOWN |
| F01 | F01-4 | 枚举 level 匹配：AUTO→TRUE、MANUAL→FALSE | PASS | AUTO→TRUE / MANUAL→FALSE |
| F01 | F01-5 | 数值观测不产生布尔边沿（不激活 edge/阶段） | PASS | 数值观测更新真值但不产生边沿 |
| F02 | F02-1 | snapshot 建立的基线可参与 level 判断 | PASS | snapshot 电平=1 → level(equals true)=TRUE |
| F02 | F02-2 | snapshot 不激活 edge（负例 N2 复验） | PASS | snapshot → 基线有效但不激活 |
| F02 | F02-3 | 跨批持久：第二批次无事件仍可判定 level | PASS | 跨批：level 状态与真值均保持 |
| F02 | F02-4 | held-for 跨批持续判真 | PASS | held-for 跨批 700ms ≥ 500ms → TRUE |
| F02 | F02-5 | 陈旧 snapshot 基线 → UNKNOWN | PASS | 陈旧基线不参与判定（UNKNOWN） |
| F03 | F03-1 | evaluationAt 过截止但 watermark 未过 → UNKNOWN | PASS | evaluationAt > deadline 但 watermark ≤ deadline → UNKNOWN |
| F03 | F03-2 | watermark 严格超过截止且证据完整 → 最终判定 | PASS | watermark 严格超过截止 → FALSE（证据完整） |
| F03 | F03-3 | 迟到 target 在 watermark 前到达 → 窗口命中 | PASS | target 在窗口内到达 → TRUE |
| F03 | F03-4 | missing-after：watermark 未过 deadline 不宣称缺失 | PASS | watermark ≤ deadline → UNKNOWN |
| F03 | F03-5 | 单次等待超时不推断事件时间完整 | PASS | 同一 evaluationAt 下，watermark 决定窗口是否终结 |
| F04 | F04-1 | incomplete Action 阻断 Cycle（不产生计数候选） | PASS | action=incomplete → cycle=incomplete, countCandidate=null |
| F04 | F04-2 | 动作落在周期窗口之外不可借用 | PASS | 动作实例存在但不在周期窗口内 → 周期 incomplete |
| F04 | F04-3 | 阶段不完整（缺口）阻断动作 | PASS | phase=incomplete gap=true completed=null |
| F04 | F04-4 | 缺口相交周期：无完成时长、无计数候选 | PASS | 缺口周期：completedDurationMs=null, countCandidate=null |
| F06 | F06-1 | AND(edge(A)@T, level(B)@T+500) 不得在 T 激活 | PASS | c-gate-and 最终 truth=FALSE，T 处无实例（未使用 T+500 的未来状态） |
| F06 | F06-2 | B 在 T 之前已为 TRUE 时 AND 可在 T 激活（对照） | PASS | B 早于 T 为 TRUE → ph-gate 在 T 启动 |
| F06 | F06-3 | 单批与分批在 F06 场景下结果一致 | PASS | 单批/分批：阶段集合与活动实例一致（均无 T 处激活） |
| F07 | F07-1 | raw-observed：执行时间取原始观测时刻 T | PASS | raw-observed：阶段起点=1000000，证据=2 条 |
| F07 | F07-2 | confirmation-time：执行时间取确认时刻 T+200 | PASS | confirmation-time：阶段起点=1000200（确认时刻） |
| F07 | F07-3 | 三时间字段：rawObservedAt=T、confirmedAt=T+200、effectiveAt 按策略选择；分批一致 | PASS | raw-observed: raw=1000000 confirmed=1000200 effective=1000000 · confirmation-time: raw=1000000 confirmed=1000200 effective=1000200 |
| F08 | F08-1 | snapshot → level 的证据可追溯到原始事件 | PASS | level 证据 = sig-p-signal.start-1000000-1（含 snapshot 原始 eventId） |
| F08 | F08-2 | 跨批 level 证据保持原始事件 ID | PASS | 跨批证据 = sig-p-signal.start-1000000-1 |
| F08 | F08-3 | 数值 threshold 证据可追溯到原始观测 | PASS | threshold 证据 = sig-p-signal.torque-1000000-15 |
| F08 | F08-4 | 无有效证据时保持 UNKNOWN 且不制造证据 ID | PASS | 无证据：level/threshold/enum 均为 UNKNOWN 且证据为空 |

## 边界

- 本记录只证明：给定配置与策略下，执行内核的三值求值、逻辑信号确认、实例状态机与确定性行为。
- **不证明**现场工艺正确（F-01…F-22 仍 OPEN），也未接入生产派生入口（P009 才裁决）。
