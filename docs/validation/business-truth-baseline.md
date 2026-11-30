# ForgePulse 业务真值基线（P005.3.1 · Gate 1）

**状态：** Gate 1 修订版（`GP-BASE-2`）
**基线版本：** `GP-BASE-2`
**修订：** G1-F02（电平连续性）、G1-F03（抖动分层）、G1-F04（术语）、G1-F05（冻结证据）
**实施基线 SHA：** `5b5d7db6cf732e41ca432e1257042322df173811`
**Golden Case 目录：** `docs/validation/golden-cases/`
**证据等级：** L3（独立工艺定义 → 业务预期）；**不代表 L5（现场验证）**

---

## 0. 本文档的定位与独立性声明

本文档是 Golden Case 的**唯一预期来源**。所有 `expectedCycles` / `expectedPhases` /
`expectedAnomalies` / `expectedQuality` 均由本文档的工艺定义与时间线规则**手工推导**得出。

独立性边界（必须如实声明，不得扩大）：

| 项目 | 来源 | 是否可作为预期依据 |
| --- | --- | --- |
| 事件字段结构（`offsetMs/pointId/level/edge/origin/quality`） | 已发布事件契约（P002） | 是（结构词汇） |
| 阶段 id 集合（`pressing/bottom/returning/arc-active`） | 已发布领域契约（P004） | 是（**仅词汇**，不含判定逻辑） |
| 异常码集合（`PRESS_NO_BOTTOM` 等 5 个） | 已发布领域契约（P004） | 是（**仅词汇**） |
| 周期字段（`status/metric/segments`） | 已发布领域契约（P004） | 是（**仅词汇**） |
| 阶段/周期/异常的**判定逻辑与时间取值** | 本文档 §2/§3 独立定义 | **是（预期唯一依据）** |
| `src/models/derive.ts` 的输出 | — | **否，Gate 1 全程未使用** |
| 生产运行结果、Replay 结果 | — | **否** |

Gate 1 的 Golden Case **没有运行过任何生产计算**：目录内 JSON 全部为静态数据，
`baselineDigest` 由「输入 + 预期 + 规则参数」的规范化 JSON 计算得出，用于冻结校验。

---

## 1. 为什么需要独立定义

生产规则是**实现**，不是**工艺事实**。若用生产算法生成 expected，测试只能证明
"算法重复得到同一结果"，无法证明结果符合工艺。因此本阶段把
「工艺定义（本文档）」与「工艺实现（`derive.ts`）」彻底分开：

- 本文档描述：给定一组电平事件，**在业务上应当**得到什么周期、什么阶段、什么异常。
- 生产实现描述：实际怎么算。
- Gate 2 的工作就是让两者对撞，**差异必须暴露，不允许修改预期去迁就实现**。

---

## 2. 压力机独立工艺模型（`PRESS-MODEL-1`）

### 2.1 可用信号（POC 现状：2 个数字量输入）

| 逻辑点位 | 通道 | 物理含义 | 有效电平 | 边沿语义 | 现场核实 |
| --- | --- | --- | --- | --- | --- |
| `press.start` | DI-01 | 下压开始（滑块开始下行） | `1` | rising = 开始下压 | `FIELD_UNVERIFIED` |
| `press.bottom` | DI-02 | 到底 / 目标位置 | `1` | rising = 到达到底位置；falling = 离开到底位置 | `FIELD_UNVERIFIED` |

**本文档明确拒绝的推断**：仅凭上述两点**不能**观测
回程终点（上死点）、取件、放件、送料、人工干预、模具更换、设备停机原因。

### 2.2 阶段定义（本文档独立定义）

| 阶段 | 起 | 止 | 性质 |
| --- | --- | --- | --- |
| `pressing`（下压段） | `press.start` rising | `press.bottom` rising | 直接观测 |
| `bottom`（到底保持） | `press.bottom` rising | `press.bottom` falling | 直接观测 |
| `returning`（回位 / 待机混合区间） | `press.bottom` falling | 下一次 `press.start` rising（或窗口结束） | **推断**，且**无法**把回位、取放料、待机分开 |

> `returning` 在本模型中是一个**混合区间**，`inferred: true`。
> 任何"回位耗时"、"待机时间"的独立指标都**不得**基于此区间单独计算（見 §6 与工作包 F）。

### 2.3 术语约束（G1-F04）

| 术语 | 本基线中的严格含义 | **禁止**表述为 |
| --- | --- | --- |
| `press.bottom` falling | **可观测动作区间终点**（observable motion end） | 完整生产周期结束、产品完成、计件完成 |
| `expectedCycles` 中的一项 | 一个**可观测动作区间** | 一件产品、一个合格件 |
| `returning` | **推断的混合区间**（回位 + 取放料 + 待机无法分离） | 独立"回位耗时"、设备运行时间、OEE 运行时间 |
| 焊弧区间 | 焊弧有效段 | 完整焊接工序、合格焊点 |

> 原因：仅凭 2 个（压力机）/ 1 个（对焊机）信号，**无法**证明"一件产品已完成"。
> 产品完成属于 L5 业务事实，需现场口径（`field-confirmation-checklist.md` F-03、F-13）。

#### 与正式软件字段的兼容映射（不改变语义，只做对照）

| 本基线字段 | 正式软件字段（已发布契约） | 语义说明 |
| --- | --- | --- |
| `expectedCycles[].startOffsetMs` | `CycleRecord.startAt` | 起点事件观测时刻 |
| `expectedCycles[].endOffsetMs` | `CycleRecord.endAt` | **可观测动作区间终点**（`bottom` falling） |
| `expectedCycles[].totalMs` | `CycleRecord.totalMs` | `endAt - startAt`，非产品周期时长 |
| `expectedCycles[].metricValueMs` | `CycleRecord.metric.valueMs` | `pressing` 段或焊弧段时长 |
| `expectedCycles[].status` | `CycleRecord.status`（`ok/anomaly/incomplete`） | 仅反映规则判定结果 |
| `expectedPhases[]` | `ProcessPhaseRecord{phase, enteredAt, exitedAt, inferred}` | `returning` 恒为 `inferred: true` |
| `expectedAnomalies[].code` | `DerivedAnomaly.code` / 事件 `code` | 来自已发布 5 个码 |
| `expectedQuality` | `CycleRecord.quality` | 取参与事件最差质量 |

### 2.4 周期（可观测动作区间）定义

一个**可观测动作区间** = `press.start` rising → `press.bottom` falling。
（回程终点不可观测，故区间终点取"离开到底位置/回程开始"这一可直接观测的时刻；
**这不是产品完成时刻**，见 §2.3 术语约束。）

- `startOffsetMs` / `endOffsetMs`：上述两个事件时刻。
- `totalMs = endOffsetMs - startOffsetMs`（可直接核对）。
- 主工艺指标 `metricKey = press-stroke`，`metricValueMs = press.bottom.rising - press.start.rising`
  （即下压段耗时，**不是**整周期耗时）。

### 2.5 状态判定（本模型独立定义）

| 条件 | `status` | 异常码 |
| --- | --- | --- |
| `minStrokeMs ≤ metricValueMs ≤ maxStrokeMs` | `ok` | 无 |
| `metricValueMs < minStrokeMs` 或 `> maxStrokeMs` | `anomaly` | `PRESS_STROKE_OUT_OF_RANGE` |
| `press.start` 之后窗口内**没有** `press.bottom` rising | `incomplete` | `PRESS_NO_BOTTOM` |
| 周期区间与已声明的通信缺口相交 | `incomplete` | `CYCLE_SPANS_GAP` |

**缺口优先原则**：周期一旦 `CYCLE_SPANS_GAP`，**不再**据其时长判定
`PRESS_STROKE_OUT_OF_RANGE`——缺口期间的真实时长不可知，任何时长结论都是虚构。

### 2.6 质量、抖动与分层

- 周期 `quality` = 参与该周期事件中**最差**的质量（`good < uncertain < bad`）。
- `SIGNAL_FLICKER`：同一点位在 `debounceMs` 内出现"变化 → 回跳"。
  抖动**不改变**周期的时间边界（电平最终回到原状态），只记录信号级异常；
  抖动是否污染时间精度由工作包 E 的精度模型单独评估。

### 2.6.1 抖动分层（G1-F03）

抖动在两个层上有完全不同的含义，**不得混用**：

| 层 | 机制 | 结论 |
| --- | --- | --- |
| 采集层 | 轮询周期 `pollIntervalMs=100` + 通信往返 + 采集端去抖窗口 | 10–20ms 回跳在 100ms 轮询下**通常不会被捕获**；可见性取决于轮询调度、通信延迟与采集端去抖 |
| 事件层 | 已捕获的边沿序列（`origin=transition`） | Golden Case 的输入是**已捕获**的边沿，属事件层 |
| 派生层 | 规则实现（`derive.ts`） | `SIGNAL_FLICKER` **由派生层产生**（信号级规则异常），采集端不产生该异常码 |

由此确定：

1. PRESS-07 / WELD-05 是**事件层**案例（假设抖动已被采集端捕获），
   其结论**不能**外推为"现场 100ms 轮询一定能发现抖动"。
2. 抖动被记录时采用**原始边沿时刻**，不做"确认后有效边沿"回填；周期边界不变。
3. 真实可见性与所需采样能力（边沿中断/高速 DIO）属工作包 E，Gate 2+ 现场标定，
   本阶段不新增硬件与采集驱动。

### 2.7 非周期语义

| 事件 | 本模型的处理 | 理由 |
| --- | --- | --- |
| `origin = snapshot` 的电平 | **不得**开启或闭合周期 | 快照只建立电平基线，不代表期间发生过动作；其 `edge` 字段仅结构占位，**不构成边沿**，电平连续性校验排除该行 |
| 相同（点位 + 时刻 + 电平 + 边沿）重复投递 | 合并为同一事实 | 去重，不产生第二段动作 |
| `press.bottom` rising 但无前置 `press.start` | 不产生周期，记入待确认项 | 两信号模型无法归属孤儿到底信号 |

### 2.8 输入事件必须是物理上合法的电平变化流（G1-F02）

Golden Case 的 `inputEvents` 表达的是**完整电平变化流**，不是"投影后的业务事件"。
因此必须满足：

| 规则 | 说明 |
| --- | --- |
| 同一点位 `rising` 前该点位电平必须为 `0` | 不允许出现"连续两次 rising 之间缺少 falling" |
| 同一点位 `falling` 前该点位电平必须为 `1` | 不允许凭空下降 |
| 初始电平假定为 `0` | 案例开始时点位未激活 |
| 重复投递（完全相同的事实）允许 | 去重后仍须满足上述规则 |
| `origin=snapshot` 行不参与连续性 | 快照不是边沿 |

校验器检查项 **B16** 强制该规则；违反即 FAIL（不允许用"业务上等价"解释绕过）。

---

## 3. 对焊机独立工艺模型（`WELD-MODEL-1`）

### 3.1 可用信号（POC 现状：1 个焊弧信号）

| 逻辑点位 | 通道 | 物理含义 | 有效电平 | 边沿语义 | 现场核实 |
| --- | --- | --- | --- | --- | --- |
| `welder.arc` | DI-01 | 焊弧有效 | `1` | rising = 起弧；falling = 灭弧 | `FIELD_UNVERIFIED` |

**明确不可观测**：门板开闭、盖板动作、装料、卸料、人工取放、夹具到位、焊接程序号。

### 3.2 阶段与周期

- 唯一阶段 `arc-active`：`welder.arc` rising → falling（直接观测）。
- 一个"焊弧区间"即一个周期：`startOffsetMs/endOffsetMs` = 起弧/灭弧时刻。
- 主指标 `metricKey = welder-arc`，`metricValueMs = 灭弧 - 起弧`。
- **不得**把焊弧区间称为"完整焊接工序"：工序还包含装夹与取放，本模型无法观测。

### 3.3 状态判定

| 条件 | `status` | 异常码 |
| --- | --- | --- |
| `minArcMs ≤ metricValueMs ≤ maxArcMs` | `ok` | 无 |
| 超下限 / 超上限 | `anomaly` | `WELD_ARC_OUT_OF_RANGE` |
| 起弧后窗口内**没有**灭弧 | `incomplete` | 无（本模型不虚构时长异常） |
| 焊弧区间与通信缺口相交 | `incomplete` | `CYCLE_SPANS_GAP` |

---

## 4. 时间语义（本文档的精度声明）

- 事件时刻 = **采集侧观测时刻**，不是物理动作发生时刻。
- 本文档所有预期均以"事件时刻"为单位，**不主张**毫秒级物理精度：
  轮询周期、调度抖动、通信延迟、去抖窗口、时钟偏差都会引入误差（详见工作包 E，Gate 2+）。
- 因此 Golden Case 的预期**只断言**"在给定事件时刻下应当得到的边界与状态"，
  不断言"真实机械动作确实发生在该毫秒"。

---

## 5. 手工推导方法（可复核）

每个案例在 JSON 的 `derivation` 字段中逐行给出推导链：

```text
0ms    DI-01↑  开始下压
1800ms DI-02↑  到达到底位置      → 下压段 = 1800ms
2400ms DI-02↓  离开到底位置      → 周期终点 2400ms，总时长 2400ms
独立预期：status = ok（1800 ∈ [800, 2400]）
```

复核者可以**只看 JSON 与本文档**，不看任何代码，逐行重算并核对 `expected*`。

---

## 6. 测试规则参数 ≠ 工厂工艺事实

Golden Case 使用的规则参数是**测试规则**，用于验证"给定阈值下判定是否正确"：

| Golden 规则 | 参数 | 对应生产配置字段（Gate 2 映射） |
| --- | --- | --- |
| `GOLDEN-PRESS-GP1` | `minStrokeMs=800`, `maxStrokeMs=2400`, `debounceMs=50` | `minActionMs`, `maxActionMs`, `debounceMs` |
| `GOLDEN-PRESS-GP2` | `minStrokeMs=800`, `maxStrokeMs=3000`, `debounceMs=50` | 同上（放宽上限，用于版本切换案例） |
| `GOLDEN-WELD-GW1` | `minArcMs=300`, `maxArcMs=2000`, `debounceMs=50` | `minArcMs`, `maxArcMs`, `debounceMs` |

**银翔钢圈厂的真实合理下压时长、焊弧时长均未确认（`FIELD_UNVERIFIED`）。**
案例 PASS 只能说明"在给定测试规则下判定符合本模型"，不能说明阈值符合工厂工艺。

---

## 7. 冻结机制（B4）

```text
Golden Case JSON
├── 输入（inputEvents / gaps / rule / ruleVersionAt）   ← 冻结
├── 预期（expectedCycles / expectedPhases / ...）      ← 冻结
└── baselineDigest = sha256(canonicalJson(输入 + 预期 + 元数据))
```

- 执行器（Gate 2）**只读**基线，运行时不得写回 expected。
- `npm run verify:p005.3.1:baseline` 校验：结构、算术自洽、状态/异常码一致、
  **digest 未被篡改**、案例齐备（≥20）与独立性（无生产算法引用）。
- 修正预期必须另立变更记录（`docs/validation/golden-cases/CHANGELOG.md`），
  写明"依据什么新证据修改",不得因为结果不符而改预期。

### 7.1 摘要能证明什么、不能证明什么（G1-F05）

| 证据 | 能证明 | **不能**证明 |
| --- | --- | --- |
| `baselineDigest`（SHA-256） | 文件内容与登记的摘要一致（可发现"内容被改而未更新摘要"） | **不能**单独证明未被人为修改：任何人改完内容都能重算摘要 |
| `caseVersion` | 哪一版基线 | 变更是否合理 |
| Git 提交 SHA + `git diff` | 变更发生在哪个提交、改了什么 | 提交者动机 |
| `CHANGELOG.md` 条目 | 变更理由与被影响的案例 | 理由是否成立 |
| `docs/validation/baseline-freeze-record.md` + 审查确认 | 冻结时刻的完整案卷与人工签署 | 工艺事实本身（仍需 L5） |

**结论：冻结是"内容指纹 + 版本 + 提交历史 + 变更记录 + 人工确认"的组合证据，
摘要只是其中一环，单独使用不具备防篡改能力。**

---

## 8. 案例清单（20 个）

| 案例 | 场景 | 预期状态 |
| --- | --- | --- |
| PRESS-01 | 正常完整动作 | 1 周期 `ok` |
| PRESS-02 | 连续两个完整周期 | 2 周期 `ok` |
| PRESS-03 | 下压超过上限（2600 > 2400） | 1 周期 `anomaly` + `PRESS_STROKE_OUT_OF_RANGE` |
| PRESS-04 | 下压低于下限（600 < 800） | 1 周期 `anomaly` + `PRESS_STROKE_OUT_OF_RANGE` |
| PRESS-05 | 缺少终止信号 | 1 周期 `incomplete` + `PRESS_NO_BOTTOM` |
| PRESS-06 | 相同信号重复输入 | 1 周期 `ok`（去重后与 PRESS-01 等价） |
| PRESS-07 | 信号抖动（< 50ms 回跳） | 1 周期 `ok` + `SIGNAL_FLICKER` |
| PRESS-08 | 通信缺口跨越周期 | 1 周期 `incomplete` + `CYCLE_SPANS_GAP`（不判时长异常） |
| PRESS-09 | 事件乱序（输入乱序，事实不变） | 与 PRESS-02 完全一致 |
| PRESS-10 | 规则版本切换（GP1 → GP2） | 2 周期，2600ms 在 GP2 下为 `ok` |
| PRESS-11 | 存疑信号 + 快照电平 | 1 周期 `ok`，`quality=uncertain`，快照不开周期 |
| PRESS-12 | 无法观测取放料阶段 | 1 周期 `ok`，取放料列入不可判断项 |
| WELD-01 | 正常焊弧区间 | 1 周期 `ok` |
| WELD-02 | 焊弧过短（150 < 300） | `anomaly` + `WELD_ARC_OUT_OF_RANGE` |
| WELD-03 | 焊弧过长（2600 > 2000） | `anomaly` + `WELD_ARC_OUT_OF_RANGE` |
| WELD-04 | 起弧后未收到灭弧 | `incomplete`，不虚构时长异常 |
| WELD-05 | 焊弧信号抖动 | `ok` + `SIGNAL_FLICKER` |
| WELD-06 | 通信中断跨焊弧 | `incomplete` + `CYCLE_SPANS_GAP` |
| WELD-07 | 连续两个焊弧区间 | 2 周期 `ok` |
| WELD-08 | 缺少门位及人工动作证据 | 1 周期 `ok`，门板/取放料列入不可判断项 |

---

## 9. 待审事项（Gate 1 提交审查的重点）

1. 周期终点取"回程开始（`bottom` falling）"是否与银翔钢圈厂的实际计数口径一致？
   （若工厂以"回到上死点"计数，则周期终点口径需要现场信号支持，见现场确认清单 F-03。）
2. `returning` 被建模为**混合区间**且 `inferred: true`，是否同意？
3. 缺口优先原则（`CYCLE_SPANS_GAP` 时不判时长异常）是否符合业务预期？
4. 抖动只记异常、不改边界，是否符合？
5. 上述 20 个案例的预期推导链是否逐行可复核、且未使用生产算法？
