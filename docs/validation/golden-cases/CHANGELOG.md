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
| BASE-1 | 2026-11-29 | 初始冻结 | Gate 1 建立 `GP-BASE-1`，20 个案例（PRESS-01..12 / WELD-01..08） | 全部 |
| CHG-1 | 2026-11-29 | 预期补全（Gate 1 内自检修正） | B14 校验要求每个案例声明不可判断项；为 PRESS-03/04/06 补充**已被推导链隐含、此前空置**的 `expectedUnknowns`（非改判，不改任何时间/状态值） | PRESS-03, PRESS-04, PRESS-06 |

> CHG-1 说明：这不是"为通过而改预期"。三个案例的 `expectedCycles/expectedPhases/
> expectedAnomalies` **一个字都没改**，只补了此前留空的"不可判断项"字段，
> 内容来自原 `assumptions` 与 `signal-observability-matrix.md` 已声明的边界。
