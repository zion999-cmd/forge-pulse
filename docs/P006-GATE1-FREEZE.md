# P006 GATE 1 冻结记录

**阶段：** P006 · Gate 1（架构与业务能力定义）
**冻结内容：** 四份 Gate 1 设计文档（**修订版**）
**状态：** **FROZEN — 项目负责人已批准契约裁决（C-01 / C-02 / C-03）**
**冻结时间：** 2026-11-30

> 本文件是 Gate 2 的唯一对照基线声明。冻结后**不得再修改设计内容**；
> 任何修订必须形成新的版本（新的内容摘要 + 新提交）并重新批准。

---

## 1. 冻结文件与内容摘要（SHA-256）

内容提交（content commit）：**`cf8eb5cedb7082280f1fef593f309531367b2450`**

| 文件 | SHA-256 |
| --- | --- |
| `docs/proposals/P006_Gate1_Architecture_Design_revised/product-capability-model.md` | `112bb07eb886d901725e51fa2388540164ee173d1c1c44ad28da51cfa72763ca` |
| `docs/proposals/P006_Gate1_Architecture_Design_revised/process-configuration-metamodel.md` | `32d681c7560e09d6c85eae00261bff15600ec5389555b2a7917864a49a0fa578` |
| `docs/proposals/P006_Gate1_Architecture_Design_revised/business-data-contracts.md` | `4975e46bddc551f4034f9b6fba36d31719204c5c578c00822161b0ff308bc295` |
| `docs/proposals/P006_Gate1_Architecture_Design_revised/architecture-decisions.md` | `1e5dae80cd710b3157f7d7458c66d27d30f508137f4ff89e91f8e36d2c5f6bfd` |
| `docs/proposals/P006_Gate1_Architecture_Design_revised/SHA256SUMS.txt` | 与上表逐字节一致（已用 `shasum -a 256` 实测核对） |

复核命令：

```bash
cd docs/proposals/P006_Gate1_Architecture_Design_revised && shasum -a 256 *.md
```

---

## 2. 批准状态

| 项 | 记录 |
| --- | --- |
| 架构设计与文档作者 | ChatGPT（P006 §14） |
| 契约裁决（C-01/C-02/C-03） | 架构侧已裁决，见 `architecture-decisions.md` §4 |
| 项目负责人批准 | **已批准**（2026-11-30，确认采用三项决定并要求以修订版冻结） |
| Pi 角色 | 仅入库、登记摘要与差距核查；**未参与设计、未修改任何设计内容** |

批准的三项裁决（原样登记，本文档不作解释性扩展）：

1. **C-01 开放角色**：`ProcessSignalRole.roleKey:string`，角色定义属于不可变工艺版本，优先复用已有 `SignalRoleBinding.role:string`。
2. **C-02 指标权威**：标准业务指标以 `domain/oee.ts` 的指标模型为扩展基础；`types.ts` 中带 `equipmentKind` 的同名指标定义仅作兼容对象（`COMPAT_ONLY`）。
3. **C-03 生命周期分离**：阶段、动作、周期实例统一分离 `lifecycleStatus` 五态与 `evaluationStatus` 三态。

---

## 3. 明确排除（不得作为冻结基线）

| 路径 | 说明 |
| --- | --- |
| `docs/proposals/P006_Gate1_Architecture_Design/`（四份未修订文件） | **未纳入冻结**，也未提交入库；已被修订版取代 |
| `docs/proposals/P006.md` | Proposal 原文，未修改；P006 状态仍为"架构 Proposal，待批准" |
| 任何 `src/`、`server/`、数据库、Golden Case | 本冻结不涉及任何生产代码或数据 |

---

## 4. 冻结范围（Gate 2 只能对照这些内容核查）

| 文档 | Gate 2 使用方式 |
| --- | --- |
| `product-capability-model.md` | 8 业务域 + 目标对象清单（逐对象核查标记）+ 最小字段规则 + 五类语义分隔 |
| `process-configuration-metamodel.md` | M1–M5 定义字段、条件类型表、三值语义、抖动/计时/版本语义、生命周期 7 态、AC 判据 |
| `business-data-contracts.md` | 8 个输入契约 + 8 个输出契约 + 五维可信度 + OEE 标准契约 + 就绪样例 |
| `architecture-decisions.md` | AD-01…AD-12、Q1–Q14 答复、**§3 的 17 行期望映射表**、U-01/U-02/U-03 边界 |

---

## 5. Gate 2 纪律（本冻结同时生效）

- 只提交**源码事实、数据表与测试证据、实现差距、迁移风险**。
- 不设计新模型；不修改 `derive.ts`、数据库、Golden Case 或其他业务代码。
- 标记词固定：`RETAIN` / `EXTEND` / `SPLIT` / `COMPAT_ONLY` / `MISSING`。
- 不得以"有数据表"代替"业务能力已实现"。
- 现场参数（U-01）与工程实现细节（U-02）只登记、不决策；开源候选（U-03）不在本 Gate 处理。

---

## 6. 变更纪律

冻结后如需修改设计内容：

1. 由架构侧出具新修订版（至少更新相应文件的 `SHA-256`）；
2. 重新取得项目负责人批准；
3. 形成新的内容提交，并在本文件追加"冻结版本历史"（不覆盖旧摘要）。

| 版本 | 内容提交 | 摘要变更 | 批准 |
| --- | --- | --- | --- |
| v1（当前） | `cf8eb5c` | 四份修订版首次冻结 | 已批准 |
