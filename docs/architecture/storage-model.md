# 存储模型（P002）

- 目标库：**PostgreSQL**（`server/db/schema.postgres.sql`）
- 可执行验证库：**SQLite**（`server/db/schema.sqlite.sql`，Node 内置 `node:sqlite`）
- 一致性保证：两份 DDL 的表/列由自动化断言比对（验证用例 **S1**：11 张表 / 121 列一致）
- 迁移入口：`Repository.migrate()` / `openDatabase()`，全部 `CREATE TABLE IF NOT EXISTS`，可重复执行（验证 **S2**）

---

## 1. 为什么两种方言

| 关注点 | 决定 |
| --- | --- |
| 生产目标 | PostgreSQL（提案 §7） |
| 本机验证 | 无 PG 且 Docker daemon 未运行 → 用 `node:sqlite`（零依赖、可进 CI） |
| 可移植性 | 时间一律 `BIGINT` 毫秒；复杂结构存 JSON 文本；不使用 `jsonb`/`text[]` 特性；SQL 只使用两方言共有语法 |
| 差异处理 | PG 侧提供 `timestamptz` 视图（`v_signal_event` / `v_cycle_record`）供 BI 与人工查询，Repository 不依赖视图；SQLite 侧用 `INTEGER` 与 0/1 布尔 |
| 防漂移 | S1 断言两份 DDL 表名与列名完全一致；新增表/列必须同时改两份 |

> P004 引入 `pg` 驱动后，如需 `jsonb` / `text[]` 索引优化，应在 Repository 内做方言分支，并保持逻辑字段不变。

---

## 2. 表结构概览

| 表 | 角色 | 主键 | 关键约束/索引 |
| --- | --- | --- | --- |
| `equipment` | 设备主数据 | `equipment_id` | `code` 唯一 |
| `signal_point` | 点位与传感器映射 | `point_id` | `(equipment_id, channel)` 唯一；FK → equipment |
| `rule_definition` | 规则版本（含是否现场核实） | `rule_version` | 周期/阶段 FK 到此，保证规则可追溯 |
| `signal_event` | 原始信号事实（**不可变**） | `event_id` | **`dedupe_key` 唯一**；`(equipment_id, observed_at_ms DESC)`、`(equipment_id, point_id, observed_at_ms)`、`received_at_ms` 索引 |
| `system_event` | 通信/异常/系统消息事实 | `event_id` | `dedupe_key` 唯一；`(equipment_id, observed_at_ms DESC)` |
| `process_phase` | 派生阶段区间 | `phase_id` = `equipment\|phase\|enteredAt` | FK → rule_definition；`(equipment_id, entered_at_ms DESC)` |
| `cycle_record` | 派生周期 | `cycle_key` = `equipment\|startedAt\|ruleVersion` | `CHECK(ended_at >= started_at)`；`(equipment_id, started_at DESC)`、`(equipment_id, metric_key, started_at)` |
| `equipment_state` | 实时状态快照 | `equipment_id` | 可被重算覆盖 |
| `acquisition_health` | 采集健康 | `equipment_id` | 记录最后成功/最后信号/连续失败/缺口起点 |
| `data_gap` | 数据缺口 | `gap_id` = `equipment\|gap\|fromAt` | `CHECK(to_at IS NULL OR to_at >= from_at)`；`reason` 枚举 |
| `ingest_batch` | 摄入批次账本 | `batch_id` | 记录插入/重复/乱序条数，用于排障 |

---

## 3. 关键设计决策

### 3.1 事实不可变

- `signal_event` / `system_event` 只允许 INSERT，不提供 UPDATE/DELETE API。
- 修正错误信号的方式：追加一条带 `quality` 标记的新事件，并在缺口/异常中记录原因。
- 因此「历史重算」只影响派生表，不会篡改事实。

### 3.2 幂等

- 唯一约束落在 **`dedupe_key`**，而不是自增 ID：
  - 信号：`equipmentId|pointId|observedAt|edge|level`
  - 通信：`equipmentId|comm|observedAt|status`
  - 异常：`equipmentId|anomaly|observedAt|code`
- 写入使用 `ON CONFLICT(dedupe_key) DO NOTHING`，按 `changes` 计数插入/重复（验证 **I1**：重复 6 条 → 0 新增）。

### 3.3 稳定业务键

- `cycle_key = equipmentId|startedAt|ruleVersion`：跨进程重启、跨重算批次稳定（验证 **I4**）。
- `phase_id = equipmentId|phase|enteredAt`：同理。
- 不使用 `seq` 自增作为主键或关联键；`seq` 仅作为展示序号（重算可能变化）。

### 3.4 时间

- 全部以 **毫秒 Unix 时间戳** 存储（`observed_at_ms` / `received_at_ms` / `*_ms`），避免时区歧义与浮点秒精度问题。
- `observed_at` 与 `received_at` 分离，缺口判定与时延分析依赖二者差值。
- PG 视图把 `_ms` 转成 `timestamptz`，仅供查询便利。

### 3.5 派生结果的可重算性

- 派生表一律 **UPSERT**（`ON CONFLICT(...) DO UPDATE`），因此「同一事件序列重复计算」不产生重复行（验证 I3/I5）。
- `process_phase` / `cycle_record` 只保存**已闭合**对象；开放周期只体现在 `equipment_state.active_cycle_key`。
- 重算入口：`IngestionService.recompute(equipmentId, now)`；`now` 为求值时刻（as-of 语义）。

---

## 4. 事务边界

| 操作 | 边界 | 失败后果 |
| --- | --- | --- |
| 写入一批事实 | 一个事务（`BEGIN IMMEDIATE`…`COMMIT`），全成或全败 | 采集端保留缓冲并重投（幂等，安全） |
| 派生重算写入 | 独立事务，内部按设备粒度循环 | 可由重放重算修复；事实不受影响 |
| 缺口替换 | 与派生同一事务（先 `DELETE` 后 `INSERT`），避免读到半更新的缺口列表 | 回滚后仍为旧缺口集合 |

**刻意不让事实与派生同事务**：事实是源头，派生可重建；把两者绑定会放大数据库锁竞争，且无法从"重算失败"中恢复。

---

## 5. 缺口与质量

```sql
data_gap(gap_id, equipment_id, from_at_ms, to_at_ms, reason, quality, note)
```

- `comm-loss`：由 `comm=offline` → `comm=online` 事件对推出（`deriveDataGaps`），**当前实现已通过 C1 验证**。
- `ingest-failure`：采集端投递失败（P003 写入）。
- `db-unavailable`：服务端写库失败（P004 写入）。
- 缺口区间内不得存在派生周期（验证 C1 断言）。

---

## 6. 未完成的存储工作（P004）

1. **PostgreSQL 驱动与真实迁移**：`pg` + `migrate` 脚本，PG 侧跑同一套 S1–S3 与 C1 用例。
2. **`jsonb` / `text[]` 索引优化**：`segments`、`evidence_event_ids` 的查询模式确定后再升级。
3. **保留策略与分区**：`signal_event` 按月分区 + 冷数据归档。
4. **增量重算**：当前每次重算是设备全量扫描（60 分钟 6214 事件 ≈ 1.2s）；生产需按「最后闭合周期位置」增量推进。
5. **规则版本下发与历史口径报告**：`rule_definition` 已有表，缺下发流程与跨版本统计报表。
6. **备份与恢复**：`pg_dump` 策略、恢复演练（P007）。
