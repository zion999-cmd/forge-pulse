# P005.3.1 验证记录（阶段级 · Gate 1–4）

**阶段：** P005.3.1 Independent Business Validation & Evidence
**实施基线链：** `5b5d7db` → `3289860`（Gate 1 冻结）→ `fc6bae5`（Gate 2）→ `09c88cc`（Gate 3）→ Gate 4 提交
**Proposal：** `docs/proposals/P005.3.1.md`（未修改）
**执行环境：** macOS 14.7.6 x86_64 · Node v22.23.2 · PostgreSQL 16.16（Docker，`localhost:5433`）

> 本文件是**阶段级**验证记录。各 Gate 的原始证据：
> `docs/validation/gate1-baseline-check.md`、`gate2-diff-report.md`、`gate2-evidence/`、
> `gate2-execution-record.md`、`test-validity-audit.md`。

---

## 1. Gate 一览

| Gate | 内容 | 结果 | 审查状态 |
| --- | --- | --- | --- |
| Gate 1 | 独立工艺定义 + 可观测性矩阵 + 20 个冻结 Golden Case | 基线校验 **18/18**；矩阵 18 项 = 直接观测 7 / 推断 2 / 不可判断 9 | ✅ 已通过（含 G1-F01…F05 修订） |
| Gate 2 | 真实链路执行器（IngestionService → PostgreSQL → `derive.ts`）+ 逐字段比对 | **PASS 5 / FAIL 14 / INCONCLUSIVE 0 / BLOCKED 1**；Replay consistent 11 / inconsistent 0 / unknown 9 | ✅ 已批准收口 |
| Gate 3 | 测试有效性审计 + 比对器定点补强 | 审计 8 项发现（F-01…F-08）；补强 5 类比较维度 → 差异 **82 → 114**，裁决分布不变 | ✅ 已通过 |
| Gate 4 | 工作包 E（数据可信度）/ F（OEE 可计算性）/ H（产品方向输入）+ 收口 | 三份文档 + 工程债登记 + 本记录 | 待审 |

---

## 2. 命令与可复现性

```bash
npm run verify:p005.3.1:baseline   # Gate 1：基线完整性（不执行生产算法）
npm run verify:p005.3.1            # Gate 2/3：真实 PG 链路比对 + Replay 可复现性
```

- **必须串行执行**：各套件共用 `forgepulse_test` 并逐场景 TRUNCATE，
  并发会被 `verify/support/testdb-lock.ts` 拒绝（审计发现 F-07）。
- Gate 2 使用**固定基准时刻** `2026-01-05T06:00:00Z`，证据可逐字节复现
  （20 份证据合并哈希 `3b734612059db6d3cb49b08f8648417c`，审计发现 F-08）。

---

## 3. 回归总表（本次收口实测，串行）

| 套件 | 结果 |
| --- | --- |
| P002 | 25/25 |
| P003 | 12/12 |
| P003.1 | 15/15 |
| P004 | 12/12 |
| P004.1 | 9/9 |
| P005 | 10/10 |
| P005.1 | 13/13 |
| P005.2 | 9/9 |
| P005.3 | 26/26 |
| **P005.3.1 Gate 1 基线** | **18/18** |
| **P005.3.1 Gate 2/3（允许 FAIL）** | **5 PASS / 14 FAIL / 0 INCONCLUSIVE / 1 BLOCKED**（114 条字段级差异） |
| Acceptance | 77/77 |
| `lint` / `typecheck:server` / `build` | 通过 |

> Gate 2 的 FAIL/BLOCKED **不是回归失败**：本阶段的目标是暴露差异，
> 114 条差异与 1 个 BLOCKED 全部保留（`gate2-findings.md`、`gate2-evidence/`）。

---

## 4. 证据分层（Proposal §2.2）

| 等级 | 本阶段达到情况 |
| --- | --- |
| L1 静态/单元 | ✅ 基线结构校验、DDL 一致性 |
| L2 服务+DB+接口集成 | ✅ 真实 IngestionService → PG → 派生链路 |
| L3 独立工艺预期 | ✅ Gate 2 逐字段比对（20 案例，114 条差异） |
| L4 故障/恢复/不完整数据 | ✅ 缺口、未闭合、抖动、乱序、存疑、Replay 漂移/不可复现 |
| **L5 现场设备** | ❌ **未达成**（22 项 `OPEN`，`fieldVerified=false`） |

L1–L4 **不得**升级为 L5：本阶段没有接触真实 PLC/传感器/人工工艺记录。

---

## 5. 交付物清单

| 文件 | 内容 |
| --- | --- |
| `docs/validation/business-truth-baseline.md` | 独立工艺定义 `GP-BASE-2`（周期/阶段/状态/缺口优先/抖动分层/术语） |
| `docs/validation/signal-observability-matrix.md` | 可观测性矩阵（18 项 → 7/2/9）+ 采集层/事件层分层 |
| `docs/validation/golden-cases/` | 20 个冻结案例（含 derivation、assumptions、unknowns、digest）+ CHANGELOG |
| `docs/validation/baseline-freeze-record.md` | 冻结案卷（版本/摘要/变更引用/审查确认 + 摘要局限） |
| `docs/validation/gate1-baseline-check.md` | Gate 1 机器校验（18/18） |
| `docs/validation/gate2-execution-record.md` | Gate 2 执行记录（自动生成，勿手改） |
| `docs/validation/gate2-diff-report.md` | 字段级差异（114 条）+ 双指标分列 |
| `docs/validation/gate2-evidence/*.json` | 20 份案例证据（实际结果/差异/Replay/阻塞原因） |
| `docs/validation/gate2-findings.md` | 5 类根因归因（A–E）+ 补强后重报 |
| `docs/validation/test-validity-audit.md` | 测试有效性审计（F-01…F-08 + G-①…⑤） |
| `docs/validation/data-trust-boundaries.md` | 工作包 E：时间精度模型与数据可信度分级 |
| `docs/validation/oee-metric-feasibility.md` | 工作包 F：OEE 指标可计算性矩阵（A–F 级） |
| `docs/validation/product-direction-input.md` | 工作包 H：能力/不足/候选复用/候选只读 AI 能力 |
| `docs/validation/field-confirmation-checklist.md` | 现场待确认 22 项（全部 `OPEN`） |
| `docs/engineering-debt.md` | 工程债登记（DEBT-01 测试库锁原子性与覆盖范围等） |
| `server/src/verify/p005-3-1/{baseline,run}.ts` | 基线校验器 + 真实链路比对执行器 |
| `server/src/verify/support/testdb-lock.ts` | 测试库串行闸门 |

---

## 6. 结论边界（不得扩大）

1. 本阶段证明：**在给定测试规则下，正式派生结果与独立工艺预期的一致/差异情况**，
   以及这些差异的可追溯证据。
2. 本阶段**未**证明：银翔钢圈厂的真实工艺、真实阈值、真实计件口径（L5 未达成）。
3. 本阶段**未**修改 `derive.ts`、业务规则、Golden Case 预期、领域模型或 Proposal。
4. OEE / Availability / Performance / Quality 当前**不可计算**
   （`oee-metric-feasibility.md` §2），任何数值展示都属虚构。
5. 5 类业务口径争议（A–E）**只报告不裁决**，等待审查方与现场确认。
