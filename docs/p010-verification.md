# P010 验证记录（W1 契约层，进行中）

- 执行时间：2026-11-30T18:25:34.189Z
- 命令：`npm run verify:p010`
- 结果：**15/15 通过，0 失败**
- 范围：仅 W1 业务事实与身份契约（纯 TS 负例）；W2–W6 尚未实施

| 分组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| W1 | W1-1 | 合法事实通过校验 | PASS | 合法 CONFIRMED 事实通过 |
| W1 | W1-2 | 缺失必填字段 / 未知枚举被拒绝 | PASS | 必填 4 项 + kind/source/status 三类枚举均被拒绝 |
| W1 | W1-3 | 半开区间非法（to <= from）被拒绝 | PASS | to==from / to<from 拒绝；null 开区间允许 |
| W1 | W1-4 | recordedAt 与 effectiveFrom 分离（不按录入时间归属） | PASS | recordedAt 晚于 effectiveFrom 仍合法（业务归属按 effective 区间） |
| W1 | W1-5 | CONFIRMED 缺少确认人/时间被拒绝 | PASS | CONFIRMED 必须有 confirmedBy + confirmedAt |
| W1 | W1-6 | system 不得冒充人工录入或确认 | PASS | 人工/system 混用被拒；RULE_DERIVED 允许 system |
| W1 | W1-7 | 修订必须声明取代关系（不就地覆盖） | PASS | revision>1 无 replaces / 自我取代 / revision=1 取代 三类均拒绝 |
| W1 | W1-8 | nextRevision 追加新 revision 且指向旧事实 | PASS | revision=2 指向 fact-1，原事实保持 10 件不变 |
| W1 | W1-9 | 幂等键相同视为同一事实（不双记） | PASS | 同 idempotencyKey 第二条事实被拒绝 |
| W1 | W1-10 | 产量/质量计数不变量（负数与良品>总量） | PASS | 负产量拒绝；good+scrap+rework>total 拒绝；一致数据通过 |
| W1 | W1-11 | 运行状态枚举与"派生标记"来源约束 | PASS | 非标准状态拒绝；MANUAL+derived 拒绝；UNKNOWN 允许 |
| W1 | W1-12 | 同优先级重叠事实暴露冲突（不静默择一） | PASS | 同优先级重叠 → 冲突；显式优先级 → 已裁决 |
| W1 | W1-13 | 权限作用域：越权设备/事实类型被拒绝 | PASS | 设备作用域 + 事实类型作用域均生效 |
| W1 | W1-14 | 事实摘要稳定：同内容同摘要、内容变化摘要改变 | PASS | 同内容一致；载荷/区间变化均改变摘要 |
| W1 | W1-15 | 证据引用缺失不阻断契约但保留空集合 | PASS | 空证据允许；非数组拒绝 |
