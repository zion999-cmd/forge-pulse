# P005.3.1 Gate 2 字段级差异报告

> 由 `npm run verify:p005.3.1` 生成（真实 IngestionService → PostgreSQL → derive.ts）。
> 本报告**只陈述差异**，不修改 Golden Case 预期、不裁决业务语义。

- 生成时间：2026-11-30T08:07:39.924Z
- 基线：GP-BASE-2（20 案例，仅读取）
- Git HEAD（执行时）：`ref: refs/heads/main`
- 裁决分布：PASS **5** / FAIL **14** / INCONCLUSIVE **0** / BLOCKED **1**
- Replay 可复现性：consistent **11** / inconsistent **0** / unknown **9** / error **0**

## 1. 字段级差异

| PRESS-01 | cycles[0].endOffsetMs | `2400` | `null` |  |
| PRESS-01 | cycles[0].totalMs | `2400` | `null` |  |
| PRESS-01 | cycles[0].status | `"ok"` | `"incomplete"` |  |
| PRESS-02 | cycles[0].endOffsetMs | `2400` | `3200` |  |
| PRESS-02 | cycles[0].totalMs | `2400` | `3200` |  |
| PRESS-02 | cycles[1].endOffsetMs | `8400` | `null` |  |
| PRESS-02 | cycles[1].totalMs | `2400` | `null` |  |
| PRESS-02 | cycles[1].status | `"ok"` | `"incomplete"` |  |
| PRESS-02 | phases[2].exitOffsetMs | `6000` | `3200` |  |
| PRESS-02 | phases[2].durationMs | `3600` | `800` |  |
| PRESS-03 | cycles[0].endOffsetMs | `3200` | `null` |  |
| PRESS-03 | cycles[0].totalMs | `3200` | `null` |  |
| PRESS-03 | cycles[0].status | `"anomaly"` | `"incomplete"` |  |
| PRESS-03 | cycles[0].anomalyCodes | `"PRESS_STROKE_OUT_OF_RANGE"` | `""` |  |
| PRESS-03 | anomalies.codes | `"PRESS_STROKE_OUT_OF_RANGE"` | `""` |  |
| PRESS-03 | anomalies.count | `1` | `0` | 异常条目数（含重复码） |
| PRESS-03 | anomalies.detail | `"PRESS_STROKE_OUT_OF_RANGE@2600:warning"` | `""` | 码@时刻:严重度 多重集 |
| PRESS-04 | cycles[0].endOffsetMs | `900` | `null` |  |
| PRESS-04 | cycles[0].totalMs | `900` | `null` |  |
| PRESS-04 | cycles[0].status | `"anomaly"` | `"incomplete"` |  |
| PRESS-04 | cycles[0].anomalyCodes | `"PRESS_STROKE_OUT_OF_RANGE"` | `""` |  |
| PRESS-04 | anomalies.codes | `"PRESS_STROKE_OUT_OF_RANGE"` | `""` |  |
| PRESS-04 | anomalies.count | `1` | `0` | 异常条目数（含重复码） |
| PRESS-04 | anomalies.detail | `"PRESS_STROKE_OUT_OF_RANGE@600:warning"` | `""` | 码@时刻:严重度 多重集 |
| PRESS-05 | cycles[0].metricValueMs | `null` | `9000` | golden metricKey=press-stroke |
| PRESS-05 | cycles[0].anomalyCodes | `"PRESS_NO_BOTTOM"` | `""` |  |
| PRESS-05 | anomalies.codes | `"PRESS_NO_BOTTOM"` | `""` |  |
| PRESS-05 | anomalies.count | `1` | `0` | 异常条目数（含重复码） |
| PRESS-05 | anomalies.detail | `"PRESS_NO_BOTTOM@9000:error"` | `""` | 码@时刻:严重度 多重集 |
| PRESS-06 | cycles[0].endOffsetMs | `2400` | `null` |  |
| PRESS-06 | cycles[0].totalMs | `2400` | `null` |  |
| PRESS-06 | cycles[0].status | `"ok"` | `"incomplete"` |  |
| PRESS-07 | cycles.count | `1` | `2` | 周期数量不一致 |
| PRESS-07 | cycles[0].endOffsetMs | `2420` | `10` |  |
| PRESS-07 | cycles[0].totalMs | `2420` | `10` |  |
| PRESS-07 | cycles[0].metricValueMs | `1820` | `10` | golden metricKey=press-stroke |
| PRESS-07 | cycles[0].status | `"ok"` | `"incomplete"` |  |
| PRESS-07 | cycles[0].anomalyCodes | `""` | `"PRESS_NO_BOTTOM,SIGNAL_FLICKER"` |  |
| PRESS-07 | cycles[1] | `null` | `{"startOffsetMs":20,"endOffsetMs":null,"totalMs":null,"metricKey":"press-action","metricValueMs":1800,"status":"incomplete","anomalyCodes":["SIGNAL_FLICKER"],"quality":"good","ruleVersion":null}` | 实际多出周期 |
| PRESS-07 | phases.count | `3` | `4` | 阶段数量不一致 |
| PRESS-07 | phases.sequence | `"pressing@0 → bottom@1820 → returning@2420"` | `"pressing@0 → pressing@20 → bottom@1820 → returning@2420"` | 阶段序列不一致 |
| PRESS-07 | phases[0].exitOffsetMs | `1820` | `10` |  |
| PRESS-07 | phases[0].durationMs | `1820` | `10` |  |
| PRESS-07 | phases[1].phase | `"bottom"` | `"pressing"` |  |
| PRESS-07 | phases[1].enterOffsetMs | `1820` | `20` |  |
| PRESS-07 | phases[1].exitOffsetMs | `2420` | `1820` |  |
| PRESS-07 | phases[1].durationMs | `600` | `1800` |  |
| PRESS-07 | phases[2].phase | `"returning"` | `"bottom"` |  |
| PRESS-07 | phases[2].enterOffsetMs | `2420` | `1820` |  |
| PRESS-07 | phases[2].exitOffsetMs | `null` | `2420` |  |
| PRESS-07 | phases[2].inferred | `true` | `false` |  |
| PRESS-07 | phases[2].durationMs | `null` | `600` |  |
| PRESS-07 | phases[3] | `null` | `{"phase":"returning","enterOffsetMs":2420,"exitOffsetMs":null,"inferred":true}` | 实际多出阶段 |
| PRESS-07 | anomalies.codes | `"SIGNAL_FLICKER"` | `"PRESS_NO_BOTTOM,SIGNAL_FLICKER"` |  |
| PRESS-07 | anomalies.count | `1` | `3` | 异常条目数（含重复码） |
| PRESS-07 | anomalies.detail | `"SIGNAL_FLICKER@10:warning"` | `"PRESS_NO_BOTTOM@10:error | SIGNAL_FLICKER@10:warning | SIGNAL_FLICKER@20:warning"` | 码@时刻:严重度 多重集 |
| PRESS-07 | quality.distribution | `"good×1"` | `"good×2"` | 质量分布 |
| PRESS-08 | cycles[0].endOffsetMs | `3700` | `null` |  |
| PRESS-08 | cycles[0].totalMs | `3700` | `null` |  |
| PRESS-08 | cycles[0].anomalyCodes | `"CYCLE_SPANS_GAP"` | `""` |  |
| PRESS-08 | anomalies.codes | `"CYCLE_SPANS_GAP"` | `""` |  |
| PRESS-08 | anomalies.count | `1` | `0` | 异常条目数（含重复码） |
| PRESS-08 | anomalies.detail | `"CYCLE_SPANS_GAP@500:error"` | `""` | 码@时刻:严重度 多重集 |
| PRESS-08 | cycles[0].quality | `"uncertain"` | `"good"` | 逐周期质量 |
| PRESS-08 | quality.distribution | `"uncertain×1"` | `"good×1"` | 质量分布 |
| PRESS-09 | cycles[0].endOffsetMs | `2400` | `3200` |  |
| PRESS-09 | cycles[0].totalMs | `2400` | `3200` |  |
| PRESS-09 | cycles[1].endOffsetMs | `8400` | `null` |  |
| PRESS-09 | cycles[1].totalMs | `2400` | `null` |  |
| PRESS-09 | cycles[1].status | `"ok"` | `"incomplete"` |  |
| PRESS-09 | phases[2].exitOffsetMs | `6000` | `3200` |  |
| PRESS-09 | phases[2].durationMs | `3600` | `800` |  |
| PRESS-10 | cycles[0].endOffsetMs | `2400` | `3200` |  |
| PRESS-10 | cycles[0].totalMs | `2400` | `3200` |  |
| PRESS-10 | cycles[1].endOffsetMs | `15200` | `null` |  |
| PRESS-10 | cycles[1].totalMs | `3200` | `null` |  |
| PRESS-10 | cycles[1].status | `"ok"` | `"incomplete"` |  |
| PRESS-10 | cycles[1].ruleVersion | `"GOLDEN-PRESS-GP2"` | `null` | 期望版本缺失也计为差异 |
| PRESS-10 | phases[2].exitOffsetMs | `12000` | `3200` |  |
| PRESS-10 | phases[2].durationMs | `9600` | `800` |  |
| PRESS-11 | cycles[0].endOffsetMs | `2400` | `null` |  |
| PRESS-11 | cycles[0].totalMs | `2400` | `null` |  |
| PRESS-11 | cycles[0].status | `"ok"` | `"incomplete"` |  |
| PRESS-11 | phases.sequence | `"pressing@0 → bottom@1800 → returning@2400"` | `"pressing@0 → bottom@1800 → pressing@2400"` | 阶段序列不一致 |
| PRESS-11 | phases[2].phase | `"returning"` | `"pressing"` |  |
| PRESS-11 | phases[2].inferred | `true` | `false` |  |
| PRESS-11 | cycles[0].quality | `"uncertain"` | `"good"` | 逐周期质量 |
| PRESS-11 | quality.distribution | `"uncertain×1"` | `"good×1"` | 质量分布 |
| PRESS-12 | cycles[0].endOffsetMs | `2400` | `null` |  |
| PRESS-12 | cycles[0].totalMs | `2400` | `null` |  |
| PRESS-12 | cycles[0].status | `"ok"` | `"incomplete"` |  |
| PRESS-12 | phases.sequence | `"pressing@0 → bottom@1800 → returning@2400"` | `"pressing@0 → bottom@1800 → pressing@2400"` | 阶段序列不一致 |
| PRESS-12 | phases[2].phase | `"returning"` | `"pressing"` |  |
| PRESS-12 | phases[2].inferred | `true` | `false` |  |
| WELD-04 | cycles[0].metricValueMs | `null` | `5000` | golden metricKey=welder-arc |
| WELD-05 | cycles.count | `1` | `2` | 周期数量不一致 |
| WELD-05 | cycles[0].endOffsetMs | `1240` | `20` |  |
| WELD-05 | cycles[0].totalMs | `1240` | `20` |  |
| WELD-05 | cycles[0].metricValueMs | `1240` | `20` | golden metricKey=welder-arc |
| WELD-05 | cycles[0].status | `"ok"` | `"anomaly"` |  |
| WELD-05 | cycles[0].anomalyCodes | `""` | `"SIGNAL_FLICKER,WELD_ARC_OUT_OF_RANGE"` |  |
| WELD-05 | cycles[1] | `null` | `{"startOffsetMs":40,"endOffsetMs":1240,"totalMs":1200,"metricKey":"arc-duration","metricValueMs":1200,"status":"ok","anomalyCodes":["SIGNAL_FLICKER"],"quality":"good","ruleVersion":"GOLDEN-WELD-GW1"}` | 实际多出周期 |
| WELD-05 | phases.count | `1` | `2` | 阶段数量不一致 |
| WELD-05 | phases.sequence | `"arc-active@0"` | `"arc-active@0 → arc-active@40"` | 阶段序列不一致 |
| WELD-05 | phases[0].exitOffsetMs | `1240` | `20` |  |
| WELD-05 | phases[0].durationMs | `1240` | `20` |  |
| WELD-05 | phases[1] | `null` | `{"phase":"arc-active","enterOffsetMs":40,"exitOffsetMs":1240,"inferred":false}` | 实际多出阶段 |
| WELD-05 | anomalies.codes | `"SIGNAL_FLICKER"` | `"SIGNAL_FLICKER,WELD_ARC_OUT_OF_RANGE"` |  |
| WELD-05 | anomalies.count | `1` | `3` | 异常条目数（含重复码） |
| WELD-05 | anomalies.detail | `"SIGNAL_FLICKER@20:warning"` | `"SIGNAL_FLICKER@20:warning | SIGNAL_FLICKER@40:warning | WELD_ARC_OUT_OF_RANGE@20:warning"` | 码@时刻:严重度 多重集 |
| WELD-05 | quality.distribution | `"good×1"` | `"good×2"` | 质量分布 |
| WELD-06 | anomalies.detail | `"CYCLE_SPANS_GAP@300:error"` | `"CYCLE_SPANS_GAP@1600:error"` | 码@时刻:严重度 多重集 |
| WELD-06 | cycles[0].quality | `"uncertain"` | `"bad"` | 逐周期质量 |
| WELD-06 | quality.distribution | `"uncertain×1"` | `"bad×1"` | 质量分布 |

## 2. 案例裁决与依据

| caseId | 版本 | 场景 | 裁决 | 差异数 | Replay 一致性 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| PRESS-01 | v1 | 正常完整动作（单次下压 + 到底保持） | **FAIL** | 3 | unknown |  |
| PRESS-02 | v2 | 连续两个完整周期（含跨周期回位/待机混合区间） | **FAIL** | 7 | consistent |  |
| PRESS-03 | v1 | 下压时长超过上限（2600ms > 2400ms） | **FAIL** | 7 | unknown |  |
| PRESS-04 | v1 | 下压时长低于下限（600ms < 800ms） | **FAIL** | 7 | unknown |  |
| PRESS-05 | v1 | 缺少终止信号（到底信号始终未到达） | **FAIL** | 5 | unknown |  |
| PRESS-06 | v1 | 相同信号重复输入（同一事实重复投递） | **FAIL** | 3 | unknown | 库中事件 3 条，输入 7 条 + comm 0 条 |
| PRESS-07 | v2 | 信号抖动（10ms/20ms 回跳，短于 50ms 去抖窗口） | **FAIL** | 25 | consistent |  |
| PRESS-08 | v1 | 通信缺口跨越周期（缺口 500–3000ms） | **FAIL** | 8 | unknown |  |
| PRESS-09 | v2 | 事件乱序（投递顺序打乱，事实集合不变） | **FAIL** | 7 | consistent |  |
| PRESS-10 | v2 | 规则版本切换（GP1 → GP2，同一 2600ms 下压段判定不同） | **BLOCKED** | 8 | consistent | 正式实时派生路径（deriveEquipment）按设备当前单一规则判定，不支持区间内规则版本切换；Replay 可按 ruleTimeline 分段。该案例的业务预期无法在单一实时规则下验证 → BLOCKED。 |
| PRESS-11 | v1 | 存疑及无效信号（存疑事件 + snapshot 电平） | **FAIL** | 8 | unknown |  |
| PRESS-12 | v1 | 无法观测取放料阶段（长待机窗口内无任何点位证据） | **FAIL** | 6 | unknown |  |
| WELD-01 | v1 | 正常焊弧区间（1200ms ∈ [300, 2000]） | **PASS** | 0 | consistent |  |
| WELD-02 | v1 | 焊弧过短（150ms < 300ms） | **PASS** | 0 | consistent |  |
| WELD-03 | v1 | 焊弧过长（2600ms > 2000ms） | **PASS** | 0 | consistent |  |
| WELD-04 | v1 | 焊弧开始后未收到结束（窗口内无灭弧） | **FAIL** | 1 | unknown |  |
| WELD-05 | v2 | 焊弧信号抖动（20ms/40ms 回跳，短于 50ms 去抖窗口） | **FAIL** | 16 | consistent |  |
| WELD-06 | v1 | 通信中断跨焊弧（缺口 300–1500ms） | **FAIL** | 3 | consistent |  |
| WELD-07 | v1 | 连续两个焊弧区间 | **PASS** | 0 | consistent |  |
| WELD-08 | v1 | 缺少门位及人工动作证据（仅焊弧信号） | **PASS** | 0 | consistent |  |

## 3. 指标口径（必须分开阅读）

| 指标 | 含义 | 本报告位置 |
| --- | --- | --- |
| **业务语义一致性** | 正式派生结果 vs Gate 1 独立预期 | §1、§2 的 PASS/FAIL |
| **计算可复现性** | Replay 结果 vs 线上派生结果 | §2 的 Replay 一致性列 |

两者**不得**合并为一个结论：Replay consistent 不代表业务预期正确；业务 PASS 也不代表 Replay 可复现。
