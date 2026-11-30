# P005.3.1 Gate 1 基线校验结果

> 本文件由 `npm run verify:p005.3.1:baseline` 生成。
> **该命令不执行任何生产算法**：只读取静态 Golden Case 并校验结构、自洽性与冻结摘要。

- 生成时间：2026-11-30T07:27:06.080Z
- 案例目录：`docs/validation/golden-cases/`
- 案例数量：**20**
- 结果：**18/18 通过**

| 检查 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- |
| B01 | 案例数量 ≥ 20（提案要求） | PASS | 实际 20 个 JSON 案例 |
| B02 | caseId 唯一且与文件名一致 | PASS | 20 个 caseId 全部唯一且匹配文件名 |
| B03 | 必需字段齐全 | PASS | 20 个字段全部存在 |
| B04 | 覆盖提案 B1（PRESS-01..12）与 B2（WELD-01..08）全部场景 | PASS | 20 个场景全部覆盖 |
| B05 | baselineDigest 与冻结内容一致（预期未被篡改） | PASS | 20 个案例摘要全部匹配 |
| B06 | caseVersion 为正整数且 evidenceSource 标明 L3 独立推导 | PASS | 全部案例 version≥1 且证据来源标注 L3 |
| B07 | Gate 1 无 L5：fieldVerified 必须全部为 false | PASS | 20 个案例全部 false（未现场验证） |
| B08 | 周期算术自洽（end-start=total，metric∈[0,total]） | PASS | 24 个预期周期算术一致 |
| B09 | 阶段自洽（起点有序、终点≥起点、不越窗口、pressing 与 metric 一致） | PASS | 阶段区间与主指标一致 |
| B10 | 状态与异常码语义一致（ok 无码 / anomaly 有码 / incomplete 有依据） | PASS | 全部周期状态与异常码自洽 |
| B11 | 异常码全部来自已发布契约（5 个） | PASS | PRESS_NO_BOTTOM, PRESS_STROKE_OUT_OF_RANGE, SIGNAL_FLICKER, WELD_ARC_OUT_OF_RANGE, CYCLE_SPANS_GAP |
| B12 | 独立性：校验器不引用生产算法，基线不含生产运行痕迹 | PASS | 未 import derive；基线无 reportDigest/derivedBy 等运行痕迹 |
| B13 | 每个案例含 ≥2 行推导链与 ≥1 条假设 | PASS | 推导链与假设齐全 |
| B14 | 每个案例声明不可判断项；不得出现无点位支撑的虚构阶段（门板/取放料） | PASS | 全部案例声明了不可判断项，且无门板/取放料阶段 |
| B15 | 可观测性矩阵统计由真实表格内容重算并一致（G1-F01） | PASS | 18 行 = 直接观测 7 + 推断 2 + 不可判断 9 |
| B16 | 输入事件为物理合法的电平变化流（无连续 rising、无边沿缺失，G1-F02） | PASS | 20 个案例逐点位电平连续（snapshot 行不计入） |
| B17 | 抖动案例标明事件层/采集层边界（G1-F03） | PASS | 含 SIGNAL_FLICKER 的案例均标注 layer=event-layer、派生层产生、原始边沿时刻、不主张采集层可见性 |
| B18 | 冻结记录覆盖全部案例且与当前版本/摘要一致，并声明摘要局限（G1-F05） | PASS | 20 个案例的版本/摘要/变更引用与 docs/validation/baseline-freeze-record.md 一致 |

## 通过项的含义（不得扩大）

- 通过只说明：基线**结构完整、预期自洽、摘要未被篡改、未使用生产算法**。
- 通过**不说明**：预期符合银翔钢圈厂真实工艺（那是 L5，未达成）。
- 预期是否真的独立于 `derive.ts`，需人工复核 `docs/validation/golden-cases/*.json`
  的 `derivation` 与 `docs/validation/business-truth-baseline.md` 的推导规则。

## 案例清单

| caseId | 版本 | 类型 | 场景 | 预期状态 |
| --- | --- | --- | --- | --- |
| PRESS-01 | v1 | press | 正常完整动作（单次下压 + 到底保持） | ok |
| PRESS-02 | v2 | press | 连续两个完整周期（含跨周期回位/待机混合区间） | ok / ok |
| PRESS-03 | v1 | press | 下压时长超过上限（2600ms > 2400ms） | anomaly |
| PRESS-04 | v1 | press | 下压时长低于下限（600ms < 800ms） | anomaly |
| PRESS-05 | v1 | press | 缺少终止信号（到底信号始终未到达） | incomplete |
| PRESS-06 | v1 | press | 相同信号重复输入（同一事实重复投递） | ok |
| PRESS-07 | v2 | press | 信号抖动（10ms/20ms 回跳，短于 50ms 去抖窗口） | ok |
| PRESS-08 | v1 | press | 通信缺口跨越周期（缺口 500–3000ms） | incomplete |
| PRESS-09 | v2 | press | 事件乱序（投递顺序打乱，事实集合不变） | ok / ok |
| PRESS-10 | v2 | press | 规则版本切换（GP1 → GP2，同一 2600ms 下压段判定不同） | ok / ok |
| PRESS-11 | v1 | press | 存疑及无效信号（存疑事件 + snapshot 电平） | ok |
| PRESS-12 | v1 | press | 无法观测取放料阶段（长待机窗口内无任何点位证据） | ok |
| WELD-01 | v1 | welder | 正常焊弧区间（1200ms ∈ [300, 2000]） | ok |
| WELD-02 | v1 | welder | 焊弧过短（150ms < 300ms） | anomaly |
| WELD-03 | v1 | welder | 焊弧过长（2600ms > 2000ms） | anomaly |
| WELD-04 | v1 | welder | 焊弧开始后未收到结束（窗口内无灭弧） | incomplete |
| WELD-05 | v2 | welder | 焊弧信号抖动（20ms/40ms 回跳，短于 50ms 去抖窗口） | ok |
| WELD-06 | v1 | welder | 通信中断跨焊弧（缺口 300–1500ms） | incomplete |
| WELD-07 | v1 | welder | 连续两个焊弧区间 | ok / ok |
| WELD-08 | v1 | welder | 缺少门位及人工动作证据（仅焊弧信号） | ok |
