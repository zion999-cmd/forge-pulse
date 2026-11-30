# Golden Case 索引（P005.3.1 · Gate 1 基线）

**基线版本：** `GP-BASE-2`（见 `docs/validation/business-truth-baseline.md` 与 `docs/validation/baseline-freeze-record.md`）
**案例数量：** 20（PRESS ×12，WELD ×8）
**冻结校验：** `npm run verify:p005.3.1:baseline` → 结果见 `docs/validation/gate1-baseline-check.md`
**证据等级：** L3（独立工艺定义）；`fieldVerified = false`（无 L5）

---

## 1. 使用方式

- **Gate 1（当前）**：只需人工复核。每个 JSON 自带 `derivation`（逐行推导链）、
  `assumptions`、`expectedUnknowns`，配合基线文档 §2/§3 的时间线规则即可独立重算。
- **Gate 2（待批准）**：执行器**只读**本目录，把 `inputEvents` 物化为真实事件写入 PostgreSQL，
  经 IngestionService → `derive.ts` → 与 `expected*` 逐字段比对；
  **不得在运行时改写 expected**，也不得用生产输出回填基线。

## 2. 字段约定

| 字段 | 含义 |
| --- | --- |
| `offsetMs` / `windowEndOffsetMs` | 相对案例起点的毫秒偏移（绝对时间由执行器物化） |
| `origin` | `transition`（真实电平变化）/ `snapshot`（基线快照，不得开合周期） |
| `quality` | `good` / `uncertain` / `bad` |
| `gaps` | 已声明的数据缺口（通信中断等） |
| `expectationStatus` | `defined`（已可推导）；未来可含 `undetermined`（证据不足→Gate 2 必须 INCONCLUSIVE） |
| `expectedCycles[].anomalyCodes` | 归属于该周期的规则级异常 |
| `expectedAnomalies[].source` | `cycle-rule` / `signal-rule` |
| `expectedUnknowns` | 本模型明确**不可判断**的事项（Gate 2 出现相关阶段即为虚构） |
| `baselineDigest` | sha256(规范化 JSON，去掉该字段本身) |
| `flickerLayer` | 仅抖动案例：标明 `layer=event-layer`、`producedBy=derive-signal-rule`、`timestampPolicy=raw-edge-times`、`acquisitionVisibility=not-asserted` |

## 2.1 输入必须是物理合法的电平变化流（G1-F02）

`inputEvents` 是**完整电平变化流**，不是投影后的业务事件：

- 同一点位 `rising` 之前该点位电平必须为 `0`（不允许连续两次 rising 缺 falling）；
- `falling` 之前必须为 `1`；
- 初始电平假定 `0`；完全重复的事实允许（去重后仍须合法）；
- `origin=snapshot` 的行是电平基线，**不是边沿**，不参与连续性校验。

校验器检查项 B16 强制该规则。v2 修订中 PRESS-02 / PRESS-09 / PRESS-10
补了 3200ms 的 `DI-01 falling` 复位边沿（**不改变任何预期值**）。

## 2.2 抖动案例的层边界（G1-F03）

PRESS-07 / WELD-05 的 10–20ms 回跳**不可能**由 100ms 轮询可靠捕获。
这两个案例验证的是**事件层**语义（给定已捕获的抖动边沿，派生层如何判定），
**不主张**采集层可见性；`SIGNAL_FLICKER` 由派生层信号规则产生，采用原始边沿时刻。

## 3. 案例清单

### 压力机（12）

| caseId | 场景 | 输入要点 | 独立预期 |
| --- | --- | --- | --- |
| PRESS-01 | 正常完整动作 | 0↑ / 1800↑ / 2400↓ | 1 周期 `ok`，下压段 1800ms |
| PRESS-02 | 连续两个完整周期 | 两个 1800ms 下压段 + 3200ms DI-01 复位 | 2 周期 `ok`，回位混合区间 3600ms（v2） |
| PRESS-03 | 下压超上限 | 下压段 2600ms > 2400 | `anomaly` + `PRESS_STROKE_OUT_OF_RANGE` |
| PRESS-04 | 下压低于下限 | 下压段 600ms < 800 | `anomaly` + `PRESS_STROKE_OUT_OF_RANGE` |
| PRESS-05 | 缺少终止信号 | 仅 0ms 起点 | `incomplete` + `PRESS_NO_BOTTOM`，无时长结论 |
| PRESS-06 | 相同信号重复输入 | 每条事实重复 2–3 次 | 去重后与 PRESS-01 等价（1 周期） |
| PRESS-07 | 信号抖动（事件层） | 10↓ / 20↑（<50ms） | `ok` + `SIGNAL_FLICKER`，边界不变（v2，含 `flickerLayer`） |
| PRESS-08 | 通信缺口跨周期 | 缺口 500–3000ms | `incomplete` + `CYCLE_SPANS_GAP`，**不判**时长超限 |
| PRESS-09 | 事件乱序 | 7 条乱序投递 | 与 PRESS-02 完全一致（v2） |
| PRESS-10 | 规则版本切换 | GP1(2400) → GP2(3000) | 同一 2600ms：GP1=anomaly，GP2=ok（v2） |
| PRESS-11 | 存疑 + 快照信号 | 到底事件 `uncertain`；5000ms `snapshot` | 1 周期 `ok`，`quality=uncertain`，快照不开周期 |
| PRESS-12 | 无法观测取放料 | 2400–9000ms 静止 | 1 周期 `ok`；取放料/装料/卸料**不得出现** |

### 对焊机（8）

| caseId | 场景 | 输入要点 | 独立预期 |
| --- | --- | --- | --- |
| WELD-01 | 正常焊弧 | 0↑ / 1200↓ | 1 周期 `ok`，1200ms |
| WELD-02 | 焊弧过短 | 150ms < 300 | `anomaly` + `WELD_ARC_OUT_OF_RANGE` |
| WELD-03 | 焊弧过长 | 2600ms > 2000 | `anomaly` + `WELD_ARC_OUT_OF_RANGE` |
| WELD-04 | 起弧后无灭弧 | 仅 0ms 起点 | `incomplete`，**不虚构**时长异常 |
| WELD-05 | 焊弧抖动（事件层） | 20↓ / 40↑（<50ms） | `ok` + `SIGNAL_FLICKER`（v2，含 `flickerLayer`） |
| WELD-06 | 通信中断跨焊弧 | 缺口 300–1500ms | `incomplete` + `CYCLE_SPANS_GAP` |
| WELD-07 | 连续两个焊弧 | 1200ms + 1400ms | 2 周期 `ok` |
| WELD-08 | 缺门位/人工动作 | 仅焊弧点位 | 1 周期 `ok`；门板/取放料**不得出现** |

## 4. 覆盖矩阵（案例 × 关注点）

| 关注点 | 覆盖案例 |
| --- | --- |
| 正常路径 | PRESS-01/02, WELD-01/07 |
| 规则阈值上限 / 下限 | PRESS-03 / PRESS-04, WELD-03 / WELD-02 |
| 缺失终止信号 | PRESS-05, WELD-04 |
| 去重（重复投递） | PRESS-06 |
| 抖动 / 去抖（**仅事件层**） | PRESS-07, WELD-05 |
| 数据缺口 | PRESS-08, WELD-06 |
| 乱序 | PRESS-09 |
| 规则版本切换 | PRESS-10 |
| 数据质量（存疑/快照） | PRESS-11 |
| 不可观测（业务边界） | PRESS-12, WELD-08 |

## 5. 待审问题（请复审方重点确认）

1. 周期终点口径 = "离开到底位置（`bottom` falling）"，是否会与工厂"回到上死点才计一件"的口径冲突？
2. `returning` 作为**混合区间**（回位+取放料+待机）且 `inferred: true` 是否正确？
3. 缺口优先原则（跨缺口不判时长异常）是否为业务上可接受的保守处理？
4. 抖动"只记异常、不改边界"是否与现场传感器行为一致？
5. 20 个案例的 `derivation` 是否可**不用看代码**逐行复核？
