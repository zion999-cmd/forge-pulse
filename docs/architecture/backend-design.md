# 后端架构设计（P002 定型）

- 阶段：P002 · 事件契约、持久化模型与后端架构
- 状态：**架构定型 + 最小可运行验证通过**（25/25，见 `docs/p002-verification.md`）
- 前置：P001 Dashboard（77/77，功能冻结）
- 决策依据：对现有仓库的代码审查（§2），不基于交付报告

---

## 1. 结论摘要

| 议题 | 结论 |
| --- | --- |
| 路线选择 | **A′：TypeScript 端到端**（采集客户端 + 业务服务同语言），保留 A 的"Python 采集 + TS 业务"作为现场约束下的备选 |
| 规则引擎归属 | `src/models/derive.ts` 为**唯一权威**，前端与后端共用同一模块，不重写第二套算法 |
| 存储 | PostgreSQL（目标）· SQLite（本机可执行验证）；表/列 1:1 一致，Repository SQL 可移植 |
| 接口 | `/api/v1` REST + SSE；事件/周期/阶段/健康/指标/导出 |
| 最小验证 | 已知事件序列 → 契约 → 规则计算 → 持久化 → 查询，25 项自动化断言全部通过 |
| 回退风险 | Dashboard 77 项验收无回退；P001 页面未改动行为 |

---

## 2. 代码审查结论（提案 §4 要求）

审查对象（当前 HEAD）：`src/providers/EquipmentDataProvider.ts`、`src/providers/MockEquipmentProvider.ts`、`src/models/{types,rules,derive,query}.ts`、`src/mock/{equipmentConfig,simulators}.ts`、`scripts/acceptance.mjs`。

| 审查项 | 实测结论 | 影响 |
| --- | --- | --- |
| Provider 接口 | `EquipmentDataProvider`：`mode/start/stop/getSnapshot/subscribe/queryEvents/queryCycles`，纯数据契约，无 UI 依赖 | 后端可提供同构实现，前端零改动切换 |
| Mock Provider 行为 | 内部维护事件日志 + 内存通信状态；`tick()` 推进模拟器；场景切换仅生成事件 | 逻辑可迁移：事件生成属采集侧，状态派生属计算侧 |
| `derive.ts` 纯函数性 | 仅 import `./rules` 与 `../services/format`；**无** `Date.now()`/随机/`fetch`/`window`/`document`；时间由 `now` 注入 | 可直接在 Node 运行；同输入同输出（验证 I3/I4） |
| `rules.ts` 结构 | 纯类型 + 纯判定函数（`evaluatePressPhase` / `evaluateWelderPhase` / `describeRule`） | 可被采集端与业务端同时引用 |
| 事件 ID 与排序 | Mock ID 含 `Date.now()` 与自增，**不具备幂等语义** | 已在契约层新增 `dedupe_key`（稳定）+ 稳定排序函数 |
| 设备状态 vs 通信状态 | 已分离：`commStatus` 与 `phase` 独立；断线强制 `phase=unknown` | 满足"掉线≠待机"；后端沿用 |
| 周期生成与闭合 | 事件驱动闭合；分段由边沿推导；`seq` 为自增（跨重算不稳定） | 新增 `cycle_key`（设备+起点+规则版本）作为稳定主键 |
| 数据质量与异常 | `DataQuality` 三态 + 异常码；无"缺口"对象 | 新增 `DataGap` / `AcquisitionHealth` |
| 测试覆盖 | 仅 Playwright E2E（77 项）+ 生产冒烟；**无单元测试** | 新增 25 项服务端契约/持久化验证（`verify:p002`）；P004 建议引入 vitest |
| 可后端复用性 | ✅ 可（无框架依赖） | 路由 A′ 成立 |

### 2.1 路线 A / B / A′ 对比

| 维度 | A：Python 采集 + TS 业务 | B：Python 全栈 | **A′（选定）** |
| --- | --- | --- | --- |
| 规则实现份数 | 1（TS） | 2（需重写并做等价性测试） | **1（TS）** |
| 已验证代码复用 | 高 | 低（重写 derive/rules） | **最高** |
| 单一计算口径 | 满足（但跨语言边界需契约） | 难保证 | **满足（同模块调用）** |
| 部署复杂度 | 2 运行时（Python + Node） | 1 运行时 | **1 运行时（Node）** |
| 故障定位 | 跨语言排障 | 单语言 | **单语言** |
| 现场生态（Modbus 库） | pymodbus 成熟 | pymodbus 成熟 | `modbus-serial` 可用，能力足够（4 设备 × 200ms 轮询） |

**决策：A′**。理由：唯一权威规则实现、零重写、单运行时、故障面最小。
若客户现场强制要求 Python 采集（例如运维栈统一），退回 A：Python 只做"读寄存器 → 发事件"，规则仍在 TS 服务中计算——事件契约不变，服务端代码不变。

**禁止事项**（对应 §4/§15）：不引入微服务、消息队列、第二套阶段算法；不重写 Dashboard。

---

## 3. 组件与数据流

```
┌────────────────────────────── 现场层 ──────────────────────────────┐
│  压力机 01–03（各 2 DI）      对焊机 01（焊弧 DI）   Modbus TCP      │
└───────────────────────────────┬───────────────────────────────────┘
                                │ 轮询（P003 实现）
                    ┌───────────▼───────────┐
                    │ Collector（TS, P003） │  读寄存器 → 边沿识别 → 规范化事件
                    └───────────┬───────────┘
                                │ POST /api/v1/ingest（P003）
                    ┌───────────▼───────────────────────────────────┐
                    │ IngestionService（P002 已实现）               │
                    │  规范化 → 幂等写入事实 → 触发重算 → 落库派生   │
                    └───────────┬───────────────────────────────────┘
                                │ 调用（非复制）
                    ┌───────────▼───────────┐
                    │ RuleEngine = derive.ts │  唯一权威（前端同用）
                    └───────────┬───────────┘
                                │
        ┌───────────────────────┼────────────────────────┐
        ▼                       ▼                        ▼
  PostgreSQL / SQLite     REST + SSE API            Dashboard（现有 5 页）
  (事实 + 派生)            /api/v1/*                  Mock / Live Provider
```

关键点：**采集、计算、存储、展示四层解耦**；采集端不计算阶段，展示层不计算周期。

---

## 4. 可靠性矩阵（提案 §9 逐条）

| # | 故障 | 处理策略 | 可自动恢复 | 验证 |
| --- | --- | --- | --- | --- |
| 1 | Modbus 读取失败 | 重连 + 连续失败计数；首次失败发 `comm=degraded`，达阈值转 `offline` | ✅ | P003 T6/T7 |
| 2 | 通信中断/恢复 | offline→online 之间记 `data_gap`；状态 `unknown`、质量 `bad`；恢复后继续采集 | ✅ | C1 / C2 |
| 3 | 输入状态不确定 | 质量标 `uncertain`，不推断动作 | ✅（标记） | P003 T7（断线恢复 resync） |
| 4 | 重复事件 | `dedupe_key` 唯一约束 + 逐条确认 `results[]` 后才出队 | ✅ | I1 / F01-* |
| 5 | 事件乱序 | 摄入时稳定排序 + 记录 `out_of_order_count` | ✅ | I2 |
| 13 | 采集端队列损坏/写盘失败 | 隔离损坏文件、禁止覆盖、打捞恢复、`persistFailures` 可观测 | ✅（人工介入） | F02-* |
| 14 | 首次/恢复快照伪造动作 | `origin=snapshot` 不参与周期识别 | ✅ | F03-* |
| 15 | 跨缺口周期 | 区间相交即降级 `incomplete/bad` + `CYCLE_SPANS_GAP` | ✅ | F04-* |
| 16 | SSE 补齐竞态 | 先订阅、再补齐、再回放缓冲，按 eventId 去重 | ✅ | F05-* |
| 6 | 状态机中途重启 | 事实持久化 + 纯函数重算 | ✅ | I4 |
| 7 | 数据库暂时不可用 | 采集端有界落盘队列保留事件；服务返回 503 `storage_unavailable` + `retryable` | ✅（受容量约束） | P003 T8 |
| 8 | 部分事件持久化失败 | 单批事务全成/全败；失败批次保留缓冲重投（幂等） | ✅ | P003 T8 |
| 9 | 未完成周期恢复 | 开放周期不落库（仅 `equipment_state.active_cycle_key`）；重启后由事件重算 | ✅ | I4 |
| 10 | 规则变更后的历史查询 | `cycle_record.rule_version` 固定历史口径；查询按版本分组，不静默合并 | ✅（口径隔离） | 契约 §6.4 |
| 11 | 采集端/服务端分别重启 | 队列落盘 + 事实幂等；重启后继续投递并重算 | ✅ | P003 T9 |
| 12 | 多设备互相影响 | 每设备独立轮询器与健康状态 | ✅ | P003 T11 |

**红线**：缺口期间不得虚构事件；超时只作故障保护与诊断信号，不作为动作完成判据。

---

## 5. 实现落点

| 能力 | 文件 |
| --- | --- |
| 契约与纯函数（幂等键/排序/缺口/健康/指标） | `src/models/contract.ts` |
| 规则与派生（唯一权威） | `src/models/rules.ts`、`src/models/derive.ts` |
| 计算入口封装 | `server/src/domain/engine.ts` |
| 设备主数据 | `server/src/domain/equipment.ts`（复用 `src/mock/equipmentConfig.ts`） |
| 摄入服务 | `server/src/ingest/service.ts` |
| 持久化 | `server/src/db/{database,repository}.ts` + `server/db/schema.*.sql` |
| API | `server/src/api/{server,dto}.ts`、`server/src/api/index.ts`（入口） |
| 验证 | `server/src/verify/run.ts`（P002 25 项）、`server/src/verify/p003/run.ts`（P003 12 项）、`server/src/verify/p003-1/run.ts`（P003.1 15 项） |

### 5.4 事务边界

- 每批事件写入 = 一个事务（`BEGIN IMMEDIATE` … `COMMIT`），失败整体回滚；
- 派生重算写入（cycles/phases/state/health/gaps）= 独立事务，可重入（UPSERT）；
- 事实与派生**不在同一事务**：事实先落地，重算失败可由重放修复（幂等）。

---

> P003 已实现"采集端 + 模拟从站 + ingest + SSE"，本表 P003 行状态更新为**已完成**。

## 6. 后续阶段计划（提案 §11 落地版）

| 阶段 | 范围 | 入口条件 | 产出 |
| --- | --- | --- | --- |
| **P003** ✅ | Modbus TCP 采集服务 + 协议模拟器 + ingest + SSE | 已完成 | `docs/handoffs/P003.md`、`docs/p003-verification.md` |
| **P004** | 事件持久化与后台计算：PostgreSQL 驱动、迁移脚本、规则版本下发、历史重算与对账 | 现场点位核实（电平/边沿/语义） | `pg` Repository、迁移与重算工具、对账报告 |
| **P005** | 正式数据接入：`LiveEquipmentProvider`（REST + SSE），保留 Mock，五页面组件复用 | P004 稳定运行 | 前端切换开关 + 双源一致性比对 |
| **P006** | 基础 OEE/KPI 与外部接口：仅使用已采集数据可支撑的指标（活动时长占比等），MES 只读取数与统计 | P005 上线 | 指标定义文档 + 只读 API |
| **P007** | 工业可靠性与交付验收：故障演练、备份恢复、部署、自动化验收 | P006 | 验收报告 + 运维手册 |

不跳过验证；每阶段完成需更新 `docs/status.md` 与 `docs/handoffs/P00x.md`。

---

## 7. 已知限制与风险

1. **PostgreSQL 未实测**：本机无 PG、Docker daemon 未运行；PG DDL 已就绪，实际验证在 SQLite 完成（表/列一致性有自动化断言 S1），`pg` 驱动属 P004。
2. **无真实采集**：`POST /api/v1/ingest` 端点尚未实现（P003 随采集端一起做），当前摄入通过进程内 `IngestionService` 调用完成验证。
3. **SSE 仅心跳**：实时推送事件流需与 P003 采集端联调后补齐。
4. **规则引擎为实时事件驱动**：跨缺口的开放周期按"丢弃并在恢复后重新计时"处理，尚未做长时间跨断线的回放压测（P004）。
5. **无认证**：API 当前面向内网/本机；认证边界见 `api-contract.md` §6，P005/P007 落地。
6. **性能**：60 分钟 × 4 设备（6214 事件）全量重算约 1.2s（单线程 SQLite）；生产规模需要增量重算（P004）。
