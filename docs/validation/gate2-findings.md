# P005.3.1 Gate 2 — 差异归因与发现（工作包 G）

**状态：** 待审（Gate 2，不放行 Gate 3/4）
**实施基线：** `3289860aad1df8ba9952e1b7ad6d6d9702d92174`（GP-BASE-2，未修改）
**执行命令：** `npm run verify:p005.3.1`（真实 PostgreSQL 16 · `forgepulse_test`）
**原始证据：** `docs/validation/gate2-evidence/<caseId>.json`、`docs/validation/gate2-diff-report.md`

> **本文档只做归因与陈述，不修改预期、不修改业务规则、不裁决工艺对错。**
> 所有结论均可回溯到 `gate2-evidence/` 中对应案例的字段级差异。

---

## 1. 结果总览

| 裁决 | 数量 | 案例 |
| --- | --- | --- |
| PASS | **5** | WELD-01、WELD-02、WELD-03、WELD-07、WELD-08 |
| FAIL | **14** | PRESS-01…09、PRESS-11、PRESS-12、WELD-04、WELD-05、WELD-06 |
| INCONCLUSIVE | **0** | — |
| BLOCKED | **1** | PRESS-10 |

| Replay 可复现性（**独立指标**） | 数量 |
| --- | --- |
| consistent | 11 |
| inconsistent | 0 |
| unknown（线上无已闭合周期可比，**不是通过**） | 9 |
| error | 0 |

字段级差异条目合计 **114** 条（Gate 3 比对器补强后；补强前 82 条，详见 §6）。

**重要**：Replay `consistent 11 / inconsistent 0` **不代表**业务正确——
业务 FAIL 14 个案例中有 4 个同时是 Replay `consistent`
（说明"算法能稳定重算同一个结果"，与"结果是否符合业务定义"是两件事）。

---

## 2. 根因分类（按实现语义，不按案例）

### 类别 A — 压力机周期闭合口径不一致（9 个 FAIL + 1 BLOCKED）

**独立基线定义**：一个可观测动作区间 = `press.start` rising → `press.bottom` falling
（"离开到底位置"即可观测区间终点）。

**实现行为**（`derive.ts` 压力机分支）：周期在下述两种情况之一闭合——

1. 下一次 `press.start` rising（新动作开始），或
2. `press.start` falling（下压信号复位，"回位完成"）。

`press.bottom` falling 只切换阶段到 `returning`，**不闭合周期**。

**后果**：

| 现象 | 案例 | 证据字段 |
| --- | --- | --- |
| 窗口结束时周期仍未闭合 → `endOffsetMs=null`、`status=incomplete` | PRESS-01/03/04/06/08/11/12 | `cycles[0].endOffsetMs` |
| 有复位边沿的案例在复位时刻闭合（3200ms），而非离开到底时刻（2400ms） | PRESS-02/09/10 | `cycles[0].endOffsetMs` = 3200 vs 2400 |
| `returning` 阶段在复位时刻就结束（3200），基线认为持续到下次 `start` rising（6000） | PRESS-02/09/10 | `phases[2].exitOffsetMs` |
| 仅当存在 `start` rising 时，`returning` 前的阶段才闭合为 `idle` | PRESS-11/12 | `phases[2].phase` = `pressing`（复位后立即进入 idle 又立刻开始新 pressing） |

**业务影响（供复审方判断，不由本阶段裁决）**：

- 若工厂以"离开到底位置"或"回到上死点"计件，当前实现的**计件时刻**会推迟到信号复位；
- 未闭合周期在窗口边界处不计入已闭合周期 → 班次/班末的最后一件可能漏计。

### 类别 B — 未闭合周期不参与规则评估（5 个 FAIL）

**实现行为**：时长规则（`PRESS_STROKE_OUT_OF_RANGE` / `WELD_ARC_OUT_OF_RANGE`）、
缺失终止码（`PRESS_NO_BOTTOM`）、缺口判定（`CYCLE_SPANS_GAP`）
都在**周期闭合时**才评估。

**后果**：

| 现象 | 案例 | 证据字段 |
| --- | --- | --- |
| 下压超上限（2600 > 2400）但周期未闭合 → 无异常码 | PRESS-03 | `cycles[0].anomalyCodes` = 空 |
| 下压低于下限（600 < 800）但周期未闭合 → 无异常码 | PRESS-04 | 同上 |
| 缺终止信号 → 无 `PRESS_NO_BOTTOM` | PRESS-05 | `anomalies.codes` = 空 |
| 跨缺口 → 无 `CYCLE_SPANS_GAP` | PRESS-08 | `anomalies.codes` = 空 |
| 未闭合周期 `metric.valueMs` = **至今历时**（非下压段时长） | PRESS-05（9000ms）、WELD-04（5000ms） | `cycles[0].metricValueMs` |

> ⚠️ 最后一个现象风险最高：未闭合周期的 `metric` 与"下压段耗时/焊弧时长"同名字段，
> 但语义是"距开始已过多久"。若被 OEE/稼动率直接采用，会把"仍在进行"误读为"超长动作"。

### 类别 C — 抖动会切分周期（2 个 FAIL）

**独立基线定义**：抖动（< `debounceMs` 的回跳）只记 `SIGNAL_FLICKER`，**不改变区间边界**。

**实现行为**：`press.start` falling 立即闭合当前周期，`welder.arc` falling 立即闭合弧区间，
随后 rising 重新开启新周期 → **一次抖动产生两个周期**，并为伪短周期附加异常码。

| 案例 | 基线预期 | 实现结果 |
| --- | --- | --- |
| PRESS-07 | 1 个 `ok` 周期（1820ms）+ `SIGNAL_FLICKER` | **2 个周期**：10ms `incomplete`（`PRESS_NO_BOTTOM` + `SIGNAL_FLICKER`）+ 从 20ms 起的未闭合周期 |
| WELD-05 | 1 个 `ok` 周期（1240ms）+ `SIGNAL_FLICKER` | **2 个周期**：20ms `anomaly`（`WELD_ARC_OUT_OF_RANGE` + `SIGNAL_FLICKER`）+ 1200ms `ok` |

**业务影响**：抖动会同时抬高"动作次数"与"异常次数"（虚增计件与虚增报警），属可量化的统计偏差。

### 类别 D — 质量传播规则不一致（3 个 FAIL）

| 案例 | 基线预期 | 实现结果 | 含义 |
| --- | --- | --- | --- |
| PRESS-11 | 周期 `quality=uncertain`（参与事件取最差） | `good` | 存疑的"到底"事件未拉低周期质量 |
| PRESS-08 | `uncertain`（跨缺口时长不可信） | `good`（周期未闭合，缺口码也未产生） | 跨缺口周期质量未降级 |
| WELD-06 | `uncertain` | `bad` | 缺口把整段判为 `bad`（比基线更严格） |

注意 PRESS-08 与 WELD-06 方向相反：前者"未降级"，后者"过度降级"，
说明质量传播目前与缺口/存疑事件的关系尚未形成统一口径。

### 类别 E — 区间内规则版本切换能力缺失（1 个 BLOCKED）

PRESS-10 要求：同一设备在时间轴上前半段用 GP1（上限 2400）、后半段用 GP2（上限 3000）。

- **正式实时派生路径**（`deriveEquipment`）按设备**当前单一规则**判定，没有区间内版本切换的入口；
- Replay 路径可以按 `ruleTimeline` 分段（本案例 Replay 结果为 `consistent`，但那是"Replay 与线上派生一致"，不是"符合基线预期"）；
- 因此该案例的业务预期**无法在当前实时路径上验证** → **BLOCKED**，原因已写入证据 `blockers`。

### 通过的 5 个案例说明了什么

WELD-01/02/03/07/08 全部 PASS：对焊机以"焊弧有效区间"为唯一定义，
`arc-active` 区间语义与基线的"可观测动作区间"完全重合，
说明**当业务定义与实现共用同一可观测边界时，逐字段一致性成立**（含 24/24 周期、阶段、异常码、质量）。
这反证了 A/B/C 类差异来自"压力机闭合口径"与"抖动处理"，而非执行器映射错误。

---

## 3. 执行器自身的映射选择（透明声明）

为免被误读为"实现差异"，列出执行器的**归一化决定**（不改变业务结论）：

| 决定 | 理由 |
| --- | --- |
| 逻辑点位 `press.start/press.bottom/welder.arc` 映射到真实点位 `gc-<case>.start/bottom/arc`（DI-01/DI-02） | 基线使用逻辑点位；映射只在执行器内发生 |
| 缺口物化为 `comm offline → comm online`（真实采集语义），由 `deriveDataGaps` 推导 | 不直接写 `data_gap` 表，避免绕过采集链路 |
| 阶段比对范围限定为 `pressing/bottom/returning/arc-active`；`idle/unknown` 记录在 `phasesAll` 但不参与比对 | 基线只建模"动作阶段"，`idle` 不属于动作 |
| 未闭合周期按"未闭合"归一（`endOffsetMs=null`、`status=incomplete`），但保留实现算出的 `metricValueMs` | 避免把 `now` 当终点；同时如实暴露 metric 语义问题（类别 B） |
| 规则版本切换案例额外登记规则版本行（满足 `process_phase.rule_version` 外键） | 仅解决外键约束，不改变派生规则 |

**执行器未做**：没有为通过而放宽比较；没有用 Replay 结果替代业务比较；
没有读取 `derive.ts` 输出来生成预期（预期全部来自 Gate 1 冻结 JSON）。

---

## 4. 建议的下一步（**不由本阶段执行**）

以下仅为记录，需另立 Proposal 或由复审方裁决：

1. **明确周期计数口径**（类别 A）：是"离开到底位置"、"回到上死点"还是"信号复位"？
   这直接决定 `cycle_record.endAt` 语义与班次计件边界，属业务定义问题，**必须现场确认**（F-03）。
2. **未闭合周期的规则评估**（类别 B）：是否应在窗口边界对进行中的周期做"暂定评估"？
   若采用，需区分"已闭合周期异常"与"进行中暂定异常"，避免把 `metric`（至今历时）当动作时长。
3. **抖动与周期切分**（类别 C）：是否让去抖先于周期闭合生效（同一 `debounceMs` 内不切分）？
   这会改变动作次数统计，属业务口径变更。
4. **质量传播统一口径**（类别 D）：缺口 → `bad` 还是 `uncertain`；存疑事件是否拉低周期质量。
5. **规则版本切换**（类别 E）：实时路径是否支持按时间线切换规则版本？

以上任何修改都必须**先提独立修复 Proposal**，不得在验证过程中直接改实现或改预期。

---

## 6. Gate 3 补强后重报（比对字段 7 → 11 类）

按 Gate 3 测试有效性审计（`test-validity-audit.md` §2），比对器新增 5 类维度：
`metricKey`、**逐周期**质量 + 质量分布、异常**次数/时刻/严重度**、
阶段数量 + `enterOffsetMs` + `durationMs`、`ruleVersion` 缺失即差异。

| 指标 | 补强前 | 补强后 |
| --- | --- | --- |
| 差异条目 | 82 | **114** |
| PASS / FAIL / INCONCLUSIVE / BLOCKED | 5 / 14 / 0 / 1 | **5 / 14 / 0 / 1（不变）** |
| Replay consistent / inconsistent / unknown | 11 / 0 / 9 | **11 / 0 / 9（不变）** |

**新增 32 条差异全部落在已 FAIL 的案例上；5 个 PASS 案例在强化比较下仍为 0 差异。**
因此：原 PASS **不是**弱比较造成的假 PASS；强化后未出现新的业务根因类别（A–E 不变），
只是把每类的证据精度提高到"次数/时刻/严重度/逐周期质量/阶段时长"级别。

示例（新增维度的实际价值）：

| 案例 | 新增差异 | 说明 |
| --- | --- | --- |
| PRESS-03 | `anomalies.detail`、`phases[i].durationMs` | 期望"下压 2600ms 超限"在 2600ms 处；实现未产生异常（周期未闭合），且阶段时长随之缺失 |
| PRESS-11 | `quality.distribution`（`good×1` vs 期望 `uncertain×1`） | 逐周期质量证明存疑事件未传播 |
| WELD-05 | `phases.count`（2 vs 1）、`anomalies.count`（3 vs 1） | 抖动切分导致阶段与异常条目双双增加 |
| PRESS-02 | `phases[2].enterOffsetMs`、`durationMs` | `returning` 起点一致但终点/时长不同 |

## 5. 证据边界（不得扩大）

- 本 Gate 只证明：**在给定测试规则（GP1/GP2/GW1）下，正式派生结果与 Gate 1 独立预期的逐字段差异。**
- **不证明**：银翔钢圈厂真实工艺（`fieldVerified` 全为 `false`，L5 未达成）。
- **不证明**：实现有缺陷或预期有缺陷——差异根因需由复审方结合现场口径判定。
- 测试规则阈值（2400/3000/800/300/2000ms）均为测试值，非工厂工艺事实。
