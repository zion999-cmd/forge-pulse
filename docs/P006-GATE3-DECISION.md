# P006 Gate 3 — 架构复用决策记录

**状态：** **DECIDED — 架构侧正式决策（已收口）**
**决策人：** 架构侧（ChatGPT）/ 项目负责人批准
**审查基线：** `ad5bcbab5ce6a2100095c056255ab946eebb5f6c`（Gate 3 受控验证）
**证据来源：** `docs/architecture/p006-gate3-reuse-evidence.md`（含 CORR-01 更正）、`docs/architecture/p006-gate3-experiments/`
**冻结对照：** `docs/P006-GATE1-FREEZE.md`（v1，未修改）
**Pi 角色：** 仅登记与受控核对；**不重新选型、不改写决策**

> 本文件是 P006 Gate 3 的**决策台账**。Gate 1 四份冻结架构文件、原始实验记录均未修改。

---

## 1. 正式决策

| 候选 | 决策 | 范围 | 明确排除 |
| --- | --- | --- | --- |
| **A. Point85 OEE-Designer / OEE-Domain** | **ADAPT** | **仅参考**其 OEE 业务模型、时间损失分类（`TimeLoss` 10 类）、停机原因模型（`Reason` 层级）、班次模型（`Shift`/`ShiftInstance`/`WorkSchedule`/`Rotation`/`Team`） | **不引入** Java 运行时、Nashorn 脚本引擎、整套系统或任何 Java 依赖 |
| **B. json-logic-js** | **REJECT** | 不作为 ForgePulse **工艺规则执行内核** | Gate 1 冻结的**严格类型、三值逻辑、时序条件与证据链**，由**自有有限条件解释器**实现 |
| **C. ERPNext Manufacturing** | **INTEGRATE** | 作为**外部 MES/ERP 数据适配目标**（只读事实来源之一） | **不引入** ERPNext 源码；不复制其业务主数据模型 |

### 1.1 决策依据（对应已交付证据）

| 决策 | 关键证据（Gate 3 事实） |
| --- | --- |
| A = ADAPT | `TimeCategory` **10 档**（CORR-01）、`TimeLoss` 10 类、`Reason` 父子树 + `timeLoss`、`Shift/Rotation/Team/ExceptionPeriod` 完整；但 Nashorn 事件解析与 P006 §2.4「禁止客户脚本」方向冲突 → 只取**模型语义** |
| B = REJECT | 隔离实验：`!UNKNOWN → true`、`and(unknown,true) → null`、`held_for/within/sequence` 全部 `Unrecognized operation`、弱类型 `1=="1"`、`add_operation` 为全局注册表、无 `.d.ts` → 与 M1 的严格类型/三值/时序/证据链要求冲突 |
| C = INTEGRATE | Work Order(90 字段)/Job Card(90)/Time Log(8)/Downtime Entry(11)/Quality Inspection(30) 可作事实来源；REST `/api/resource` + whitelisted 方法（`work_order.py` 19 处、`job_card.py` 16 处）；`idealCycleMs` 无对应字段；**GPL-3.0** 已由架构侧作为集成（非源码引入）处理 |

### 1.2 由决策直接导出的实现约束（供 Gate 4 设计引用，不在本轮实施）

| 约束 | 含义 |
| --- | --- |
| 条件解释器必须自研（有限、确定性） | 三值 `TRUE/FALSE/UNKNOWN`、严格类型、`held-for/within/sequence/missing-after`、`reasonCodes`/`evidenceEventIds` 结果证据链；**不得**再引入第三方规则内核 |
| 不引入 Java 运行时 | Point85 只作概念对齐；`TimeCategory`/`TimeLoss`/`Reason`/`Shift` 语义需在 TS/PG 侧重新建模 |
| ERPNext 走适配层 | 需要**来源映射、去重、对账、业务时间归属**；不复制工单/质检事务；`idealCycleMs` 仍需其他来源或人工输入 |
| 许可边界 | ERPNext 为 GPL-3.0 → 仅通过外部 API 集成（不链接源码）；Point85 MIT 仅语义参考；json-logic-js 不引入 |

---

## 2. 事实更正登记（CORR-01）

| 项 | 内容 |
| --- | --- |
| 更正对象 | Gate 3 证据记录中 Point85 `TimeCategory` 的档位数 |
| 原文 | 「11 档」 |
| 更正为 | **10 档** |
| 核对方式 | 固定 SHA 取源：`https://raw.githubusercontent.com/Point85/OEE-Domain/a289935631ff4c073ce39847f9addd96e15f9ef7/src/main/java/org/point85/domain/oee/TimeCategory.java`；文件 49 行，sha256 `af206f17db9a1260ccbc3ca2bf070ce2d346a08087b8f7db8eb5cffdc79041f8` |
| 实测成员 | `TOTAL, REQUIRED_OPERATIONS, AVAILABLE, SCHEDULED_PRODUCTION, PRODUCTION, REPORTED_PRODUCTION, NET_PRODUCTION, EFFICIENT_NET_PRODUCTION, EFFECTIVE_NET_PRODUCTION, VALUE_ADDING` |
| 同批复核 | `TimeLoss` = 10、`OeeComponent` = 5、`OeeEventType` = 7（与初版一致） |
| 是否影响决策 | **否**。ADAPT 的理由是"模型语义可参考"，与档位计数无关 |
| 归档位置 | `p006-gate3-reuse-evidence.md` §1.2 顶部说明 + §7 更正记录表 |

---

## 3. 边界与后续

| 项 | 状态 |
| --- | --- |
| Gate 1 冻结四份文件 + SHA-256 | **未修改**（复核一致） |
| 原始实验记录（`p006-gate3-experiments/`） | **未修改** |
| `derive.ts` / P004 领域对象 / 数据库 / Golden Case / Replay / 生产依赖 | **未修改**（本阶段仅文档） |
| Gate 4（架构设计、模块接口、实施次序） | 由架构侧负责；**Pi 等待正式实施任务书**，不提前开工 |
| 复用决策变更 | 只能由架构侧出具新决策记录；Pi 不重新选型 |
