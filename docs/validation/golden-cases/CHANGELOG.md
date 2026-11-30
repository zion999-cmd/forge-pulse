# Golden Case 变更记录（冻结机制）

**规则**：基线一旦冻结，`expected*` 不得因为"运行结果不符"而修改。
任何修正必须在此登记：**依据什么新证据、由谁确认、影响哪些案例**。

修改流程（Gate 1 之后）：

```text
发现差异
  ├─ 预期表述错误（推导笔误、算术错误） → 允许修正，登记 CHG-n，重算 baselineDigest
  ├─ 预期依据不足（工艺定义缺失/矛盾）   → 标记 expectationStatus=undetermined，Gate 2 报 INCONCLUSIVE
  ├─ 生产实现与独立预期不符             → 不得改预期；开缺陷记录 DEF-n，交由修复 Proposal
  └─ 现场确认推翻本模型假设（L5）        → 登记 CHG-n，同时更新 business-truth-baseline.md 版本号
```

摘要更新方式：修改 JSON → 重算 `baselineDigest`（sha256 of canonical JSON，排除自身）→
`npm run verify:p005.3.1:baseline` 必须 14/14 通过。

---

## 变更历史

| 编号 | 日期 | 类型 | 说明 | 影响案例 |
| --- | --- | --- | --- | --- |
| BASE-2 | 2026-11-29 | 复审修订冻结 | G1-F01（矩阵统计 18 = 7/2/9，机器校验 B15）、G1-F02（电平连续性 B16）、G1-F03（抖动分层 B17）、G1-F04（术语）、G1-F05（冻结记录 B18）；5 个案例升级 v2，其余保持 v1 | 全部（校验 18/18） |
| BASE-1 | 2026-11-29 | 初始冻结 | Gate 1 建立 `GP-BASE-1`，20 个案例（PRESS-01..12 / WELD-01..08） | 全部 |
| CHG-3 | 2026-11-29 | 文档同步（Gate 2 开工前，授权范围内） | 仅修正 `derivation` 中"6 条事件"为"7 条事件"（v2 已补复位边沿，输入实际 7 条）并去重说明行；**输入与预期（cycles/phases/anomalies/quality）未改**；摘要重新生成 | PRESS-09（仍为 v2） |
| CHG-2a | 2026-11-29 | 输入合法性（G1-F02 复审修订） | DI-01 连续两次 rising 之间补 `falling` 复位边沿（3200ms），使输入成为**物理合法的电平变化流**；**预期值一个都未改**（区间边界仍为 0–2400 / 0–3200 / 12000–15200） | PRESS-02, PRESS-09, PRESS-10（版本 → v2） |
| CHG-2b | 2026-11-29 | 证据说明（G1-F03 复审修订） | 新增 `flickerLayer` 标注：抖动案例只验证**事件层**（假设边沿已被采集端捕获）；`SIGNAL_FLICKER` 由派生层产生，采用原始边沿时刻，不主张采集层可见性；**预期值未改** | PRESS-07, WELD-05（版本 → v2） |
| CHG-1 | 2026-11-29 | 预期补全（Gate 1 内自检修正） | B14 校验要求每个案例声明不可判断项；为 PRESS-03/04/06 补充**已被推导链隐含、此前空置**的 `expectedUnknowns`（非改判，不改任何时间/状态值） | PRESS-03, PRESS-04, PRESS-06 |

> CHG-1 说明：这不是"为通过而改预期"。三个案例的 `expectedCycles/expectedPhases/
> expectedAnomalies` **一个字都没改**，只补了此前留空的"不可判断项"字段，
> 内容来自原 `assumptions` 与 `signal-observability-matrix.md` 已声明的边界。
