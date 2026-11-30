# Gate 2 执行记录（自动生成，勿手改）

**阶段：** P005.3.1 · Gate 2（工作包 D + G）
**实施基线：** `3289860aad1df8ba9952e1b7ad6d6d9702d92174`
**命令：** `npm run verify:p005.3.1`（真实 PostgreSQL 16 · `forgepulse_test`）
**执行环境：** Node v22.23.2 · forge-pulse 0.1.0
**执行时间：** 2026-11-30T08:24:02.798Z

---

## 1. 业务路径（唯一判定业务语义的路径）

```text
Golden Case inputEvents（只读基线）
   → IngestionService.ingest()      真实写入 + 去重 + ACK
   → PostgreSQL signal_event        真实事实表
   → Repository.loadEvents()        从库读回
   → deriveEquipment()（derive.ts） 正式派生（单一真源，未修改）
   → 与冻结 expected 逐字段比较
```

Gap 类案例的缺口以真实采集语义物化：`comm offline` → `comm online`，
由 `deriveDataGaps` 推导缺口，不直接写 `data_gap` 表。

## 2. 结果

| 裁决 | 数量 |
| --- | --- |
| PASS | 5 |
| FAIL | 14 |
| INCONCLUSIVE | 0 |
| BLOCKED | 1 |
| 合计 | 20 |

| Replay 可复现性 | 数量 |
| --- | --- |
| consistent（Replay 与线上派生一致） | 11 |
| inconsistent（不一致） | 0 |
| unknown（无线上已闭合周期可比，**不是通过**） | 9 |
| error（Replay 执行异常） | 0 |

> 业务语义一致性（PASS/FAIL）与计算可复现性（Replay consistent/inconsistent）
> **分别报告**，不得互相替代。

## 3. 证据文件

- 每案例完整证据：`docs/validation/gate2-evidence/<caseId>.json`
  （含实际周期/阶段/异常/质量、逐字段差异、Replay 结果、阻塞原因）
- 字段级差异汇总：`docs/validation/gate2-diff-report.md`

## 4. 结论边界

- 本 Gate 只证明：**在给定测试规则下，正式派生结果与 Gate 1 独立预期的一致/差异情况**。
- **不证明**：银翔钢圈厂真实工艺（L5 未达成，`fieldVerified` 全为 false）。
- 出现 FAIL/BLOCKED 属允许结果；本报告不修改预期、不修复业务语义。
