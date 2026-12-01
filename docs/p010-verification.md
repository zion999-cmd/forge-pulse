# P010 验证记录（W1 契约层，进行中）

- 执行时间：2026-12-01T06:45:46.996Z
- 命令：`npm run verify:p010`
- 结果：**37/37 通过，0 失败**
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
| W1 | W1-12 | R03 冲突分类：计数可并存、状态冲突、配置按业务身份 | PASS | 产量并存 / 状态冲突 / 上下文不可比较 三类判定正确 |
| W1 | W1-13 | R01 未批准的优先级不得决定权威；批准策略才可裁决 | PASS | 事实自带 priority 被拒；DRAFT 策略不裁决；批准策略裁决并留证据；作用域外不生效 |
| W1 | W1-14 | R03 DRAFT 不得覆盖已确认事实 | PASS | DRAFT 与 CONFIRMED 冲突 → 已确认胜出（规则留痕） |
| W1 | W1-15 | R02 单事实内容摘要：纳入/排除字段规则与反例 | PASS | 同内容一致；recordedAt/recordedBy 不纳入；sourceRef/证据/载荷/区间/状态/确认/修订均纳入 |
| W1 | W1-16 | R02 指标输入集合摘要：与单事实摘要分离且顺序无关 | PASS | 输入集合摘要：顺序无关、版本/集合敏感、与单事实摘要分离 |
| W1 | W1-17 | 权限作用域：越权设备/事实类型被拒绝（W1 最小基础） | PASS | 设备作用域 + 事实类型作用域均生效 |
| W1 | W1-18 | R04 策略授权闭环：批准信息不完整/非法策略不得裁决 | PASS | 合法策略裁决；6 类非法/不完整策略均不得裁决 |
| W1 | W1-19 | R05 业务身份：不同工单同产品不可比较；身份缺失不裁决 | PASS | 不同工单同产品 → 不可比较；身份缺失 → 不可比较；同工单同产品 → 可裁决；不同产品节拍 → 不可比较 |
| W2 | W2-1 | 单源已确认状态 → RUNNING 完整区间 | PASS | RUNNING / complete / ok，携带来源事实 |
| W2 | W2-2 | 无运行状态事实 → UNKNOWN（不复用工艺阶段） | PASS | 无状态事实 → UNKNOWN；派生函数不接触工艺阶段 |
| W2 | W2-3 | 多来源冲突未裁决 → UNKNOWN/UNRESOLVED（不猜） | PASS | RUNNING/STOPPED 未裁决 → UNKNOWN + unresolved 证据 |
| W2 | W2-4 | 经批准策略裁决 → 采用胜出来源 | PASS | 批准策略裁决 → PLC STOPPED 生效 |
| W2 | W2-5 | 仅 DRAFT 状态事实 → UNKNOWN（未确认不得当状态） | PASS | DRAFT → UNKNOWN（不得视为运行） |
| W2 | W2-6 | 缺口相交 / 陈旧 → UNKNOWN（不虚构完整区间） | PASS | 缺口 → incomplete/UNKNOWN；陈旧 → STALE/UNKNOWN |
| W2 | W2-7 | 状态派生停机候选：confirmed 恒为 false | PASS | 候选 confirmed=false；低于阈值不产生候选 |
| W2 | W2-8 | 候选不自动升级；无确认事实时 confirmed 为空 | PASS | 长时候选也不会自动确认 |
| W2 | W2-9 | 确认停机缺原因 → reasonRef=null / lossCategory=UNKNOWN（不自动故障） | PASS | 无原因 → null + UNKNOWN（不猜测故障） |
| W2 | W2-10 | 已确认停机与 RUNNING 冲突 → 保留双方证据 | PASS | 停机 vs RUNNING → 冲突证据保留（不静默择一） |
| W2 | W2-11 | 两条停机重叠且原因不同 → 未裁决 / 策略裁决 | PASS | 重叠停机：未裁决 → 空；批准策略 → MES 胜出 |
| W2 | W2-12 | 班次半开区间与跨午夜（+24h） | PASS | 白班 43200000ms；夜班跨午夜 43200000ms |
| W2 | W2-13 | 计划生产时间 = 班次 − 休息 − 已确认计划停机 | PASS | 扣休息 41400000ms；扣停工 37800000ms；未确认不扣 |
| W2 | W2-14 | 班次/计划停机重叠必须暴露（不静默合并） | PASS | 班次重叠与计划停机重叠均被显式报告 |
| W2 | W2-15 | 窗口裁剪：部分覆盖与零计划时间告警 | PASS | 部分覆盖正确裁剪；零计划时间产生告警 |
| W2 | W2-16 | F01 跨午夜夜班的休息归属次日凌晨 | PASS | 夜宵休息 2026-01-05T17:00:00.000Z（次日）→ 计划 41400000ms / 2 段 |
| W2 | W2-17 | F01 不在班次内的非法休息：报告且不扣除 | PASS | 非法休息：列入 invalidBreaks + 诊断，不扣除 |
| W2 | W2-18 | F02 重叠班次不得重复累计（12h 窗口不得返回 24h） | PASS | 完全重叠的两条班次 → computable=false / 0ms；单班次正常 |
