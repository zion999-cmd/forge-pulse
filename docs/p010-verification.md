# P010 验证记录（W1–W4，进行中）

- 执行时间：2026-12-04T10:27:12.970Z
- 命令：`npm run verify:p010`
- 结果：**89/89 通过，0 失败**
- 范围：W1 契约 + W2 状态/停机/班次 + W3 上下文/计数/修订链 + W4 OEE readiness/指标计算/输入快照/周期候选确认契约（纯 TS 负例）；W5–W6 尚未实施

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
| W3 | W3-1 | 生产上下文：按设备×工单×产品解析，不同工单不混淆 | PASS | 半开区间切换正确；设备隔离生效 |
| W3 | W3-2 | 上下文缺失/冲突未裁决 → null（不填默认产品） | PASS | 缺上下文 / 冲突 → null + 原因 |
| W3 | W3-3 | 标准节拍独立于上下文，需批准来源，版本冲突显式 | PASS | 标准节拍独立；来源字符串不授权，需绑定 + 业务批准；按产品隔离 |
| W3 | W3-4 | 标准节拍版本冲突：未裁决不可用，策略裁决后生效 | PASS | 未裁决 → null；批准策略 → MES 节拍生效（含绑定证据） |
| W3 | W3-5 | 正式产量：仅确认事实、按 slot 汇总、矛盾显式 | PASS | 按 slot 汇总 22；槽内矛盾 → null；混单位 → null |
| W3 | W3-6 | 周期候选永不转为正式产量（含已批准映射也仅待确认） | PASS | 4 个周期（3 个有候选）→ 正式产量恒 null；批准映射 → 待确认 6 件 |
| W3 | W3-7 | 质量计数：缺字段保持 null、不一致显式报告 | PASS | 一致通过；缺 total → null；超总量 → 不一致 |
| W3 | W3-8 | 并发修订：expectedRevision 不符 → REVISION_CONFLICT | PASS | expectedRevision 一致才可修订；陈旧写入被拒绝 |
| W3 | W3-9 | 修订链保留历史且当前版本可确定性取得 | PASS | 历史 2 条（v1 原始内容保留 + supersededByRevision / v2 当前） |
| W3 | W3-10 | 幂等键：同内容幂等复用、异内容冲突 | PASS | 同键同内容幂等；同键异内容 → IDEMPOTENCY_CONFLICT |
| W3 | W3-11 | 职责分离与测试主体限制 | PASS | 自我确认 / 生产主体 / 越权设备 三类均拒绝 |
| W3 | W3-12 | 重复投递不双记：同幂等键返回同一事实 | PASS | 重复投递返回同一事实，产量不双记 |
| W3 | W3-13 | F01 修订不改变旧版本原始内容；幂等重投仍返回 v1 | PASS | 历史摘要重算一致且冻结；重投返回 v1（f01-1@r1）而非 v2；异内容仍冲突 |
| W3 | W3-14 | F02 同产品不同工单同时有效 → null（不得静默选最新） | PASS | 同产品不同工单互斥 → null + 双方证据；策略不越权；同工单/修订后唯一解析 |
| W3 | W3-15 | F03 质量按槽/修订链/幂等去重，冲突不重复累计 | PASS | 修订链/同槽去重后 9；同槽冲突 → 全 null；无冲突时正常汇总 |
| W3 | W3-16 | F03 同槽等值但单位不同 → 产量不可相加 | PASS | 同槽等值异单位 → total=null + 单位冲突；同值同单位只计一次且保留单位 |
| W3 | W3-17 | F03 幂等身份：同键同内容去重、同键异内容冲突且不累计 | PASS | 同键同内容 5（只计一次）；同键异内容冲突且总量 null |
| W3 | W3-18 | F03 修订链三版只计最新；同 revision 分叉 → 冲突 | PASS | 三版链只计 r3（r1/r2 留痕）；同 revision 分叉 → 冲突不累计 |
| W3 | W3-19 | F02 同产品多模具同时有效 → null（不静默取最新） | PASS | 同产品多模具互斥 → null + 双方证据；单模具正常 |
| W3 | W3-20 | 决策 4：W1–W4 纯 TS 不触达数据库；P010 迁移严格由 W5-B 落地 012/013 | PASS | 9 个纯 TS 模块无 DB 依赖；P010 表仅由 012/013 迁移引入 |
| W3 | W3-21 | F04 产量修订链：只计有效 revision（同槽/三版链） | PASS | 10→12 只计 12；10→12→11 只计 11；质量侧同语义（8→9 只计 9） |
| W3 | W3-22 | F04 修订换槽：不得把 v1/v2 双计（顺序无关） | PASS | 换槽只计 v2=12（正/反序一致）；无修订关系的不同槽仍相加 22 |
| W3 | W3-23 | F04 修订链并发分叉 → 冲突（不得选更高 revision 或最后一条） | PASS | 分叉 → total=null + 双方证据 + 零贡献；同内容分叉去重=12；质量侧同语义 |
| W3 | W3-24 | F04 保留既有规则：槽相加/幂等/DRAFT，冲突不出部分和 | PASS | 同键同内容=7；同键异内容冲突；DRAFT 不覆盖 v1；冲突不出部分和；跨槽仍相加 |
| W4 | W4-1 | 四态 readiness：完整输入 → A/P/Q/OEE 均 READY | PASS | A/P/Q/OEE 四态均 READY，公式版本与摘要齐备 |
| W4 | W4-2 | A/P/Q/OEE 正常值（含 measures 与分段证据） | PASS | A=0.8333 P=0.9 Q=0.9630 OEE=0.7222；分段带产品/工单/节拍批准 |
| W4 | W4-3 | 缺班次 → Availability/Performance INSUFFICIENT_DATA，Quality 独立可用 | PASS | 缺班次 → A/P/OEE 不可用；Q 独立 READY（因子 readiness 分离） |
| W4 | W4-4 | 缺标准节拍 → Performance INSUFFICIENT_DATA（不默认节拍） | PASS | 缺节拍 → Performance 不可用（无默认节拍）；A 保持 READY |
| W4 | W4-5 | 缺正式产量 → Performance INSUFFICIENT_DATA（不用周期数补） | PASS | 缺产量 → Performance 不可用（周期候选不能顶替正式产量） |
| W4 | W4-6 | 缺质量 → Quality INSUFFICIENT_DATA，A 仍 READY，OEE 不可用 | PASS | 缺质量 → Q/OEE 不可用，A 单独 READY（V05） |
| W4 | W4-7 | UNKNOWN 运行状态 → Run Time 不可验证（不假定正常运行） | PASS | UNKNOWN 区间 → Run Time 不可验证（600s），不假定运行 |
| W4 | W4-8 | 采集缺口 → 不可验证 + DATA_GAP_PRESENT | PASS | 缺口 300s → 不可验证 + 显式缺口原因 |
| W4 | W4-9 | 停机冲突 → Run Time 不得自行择一（保留双方证据） | PASS | 已确认停机 ∩ RUNNING → 冲突留证，Run Time 不可用 |
| W4 | W4-10 | 班次重叠 → computable=false 不得当 0ms 分母 | PASS | 班次重叠 → computable=false，分母不可用（非 0ms） |
| W4 | W4-11 | 零分母（班次被计划停机完全占用）→ INVALID | PASS | 零计划生产时间 → INVALID（不补 0/100%，无 NaN/Infinity） |
| W4 | W4-12 | 多产品分段：按产品分别取节拍，跨上下文事实不得混算 | PASS | 多产品分段加权 0.5556；单事实跨两产品 → 不可归段 |
| W4 | W4-13 | 多工单分段：同产品不同工单分段，不混算 | PASS | 同产品两工单 → 2 段，性能按段加权 0.3333 |
| W4 | W4-14 | 标准节拍版本切换：分段使用当期版本，未授权节拍不可用 | PASS | 节拍 v1→v2 分段加权 0.6944；未批准绑定 → 不可用 |
| W4 | W4-15 | 部分窗口数据不得冒充完整统计（产量/质量覆盖校验） | PASS | 半窗产量/质量 → A 保持不变，P/Q 不可用（局部不得代表整段） |
| W4 | W4-16 | 历史修订后确定性重算（产量 v1→v2 只计有效版本） | PASS | v1→v2 后 Performance 0.9→0.8，摘要随输入变化且重算一致 |
| W4 | W4-17 | 相同事实集合顺序无关（摘要与结果稳定） | PASS | 正序/逆序/轮转 → 四个指标摘要与快照摘要完全一致 |
| W4 | W4-18 | 输入事实变化 / 指标口径变化 → 摘要相应变化 | PASS | 事实变化只影响相关指标；口径版本变化 → 输入/结果/快照摘要全变 |
| W4 | W4-19 | 输入摘要对应实际采纳事实集合（DRAFT 不入摘要） | PASS | excluded 记录 DRAFT；事实分量与有效输入身份均可由快照独立复算一致 |
| W4 | W4-20 | ESTIMATED：必须显式已批准策略，且不假定缺口正常运行 | PASS | 无/DRAFT/超上限 → INSUFFICIENT；批准后 A/P/OEE=ESTIMATED（不确定度 1/6） |
| W4 | W4-21 | OEE 组合规则：任一因子不可用不得生成正式数值 | PASS | READY / INSUFFICIENT_DATA / INVALID 三种组合均按因子聚合，value 随之为 null |
| W4 | W4-22 | 越界不 clamp：Performance>1 与 OEE>1 只标记不修正 | PASS | Performance=1.2 / OEE=1.08 原样输出并标记；零质量分母 → INVALID(null) |
| W4 | W4-23 | 周期候选与正式产量分离 + 确认契约冻结 | PASS | 候选恒不转产量；确认需已批准映射 + 非批准人确认；产物 4 件 r1 CONFIRMED，幂等键稳定 |
| W4 | W4-24 | F01 同产品同工单不同内容的上下文：不得按 factId 择一 | PASS | 同身份异内容 → CONTEXT_CONFLICT + 双方证据；批准策略后 MES 生效；同内容重复不误报 |
| W4 | W4-25 | F02 仅更换状态/批准策略版本 → 对应指标输入身份变化 | PASS | 状态策略 v1→v2 只改 A/P 身份；批准策略 v1→v2 只改 P 身份；数值与事实分量不变 |
| W4 | W4-26 | F02 仅修改班次依据 → 输入身份变化（事实不变） | PASS | 班次 3600s→3540s：A/P/Q 输入身份与快照依据均变化，事实分量不变 |
| W4 | W4-27 | F02 相同输入重算一致；未采纳事实不影响指标输入身份 | PASS | 重算全一致；DRAFT 只进审计快照，不影响任何指标输入/结果身份 |
| W4 | W4-28 | F03 确认幂等：候选集合 + 映射内容 + 确认窗口 | PASS | 同输入同键同 factId；映射内容或窗口变化即换键；重复 instanceId 去重/异内容拒绝 |
