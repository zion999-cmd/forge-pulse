# 可观测性与 Replay（P005.3）

- 代码：`server/src/observability/`、`server/src/replay/`
- 验收：`npm run verify:p005.3`（14 项，真实 PG + 真实进程）→ `docs/p005-3-verification.md`
- 规范：`AGENTS.md`（新增模块准入清单）

---

## 1. 分层：事实 / 日志 / 指标

| 层 | 载体 | 用途 | 约束 |
| --- | --- | --- | --- |
| 业务事实 | Event Ledger（`signal_event` / `system_event` / `ingest_batch` / `data_gap`） | 采集与派生 | 不可变、幂等、可重算 |
| 应用日志 | pino → stdout JSON Lines | 程序行为、错误、诊断上下文 | 不承载唯一副本；含关联 ID；脱敏 |
| 运行指标 | 进程内注册表 → `/api/v1/metrics/runtime`、`/metrics` | 趋势与告警 | 不长期存储；Collector 为独立进程 |

日志不替代事实，指标不替代日志；三者可通过 `requestId/traceId/batchId/eventId/equipmentId` 互相定位。

---

## 2. 结构化日志

实现：`server/src/observability/logger.ts`（pino 10）。

**基础字段**：`time`、`level`、`service`、`component`、`event`、`msg`、`errorCode`、`requestId`、`traceId`、`durationMs`。

**业务关联字段**（按需）：`factoryId`、`lineId`、`equipmentId`、`pointId`、`collectorId`、`endpointId`、`batchId`、`eventId`、`ruleVersionId`、`configVersionId`、`replayId`。

**关联传递**：`runWithContext({requestId, traceId, …}, fn)` 基于 `AsyncLocalStorage`，请求内所有日志自动带上，无需层层传参。

**错误分类**（`observability/errors.ts`）：每个 `errorCode` 声明
`domain`（acquisition.comm / acquisition.data / queue / database / rule / config / replay / lifecycle / api）
与 `retryable` / `affectsData` / `needsHuman`。

**脱敏**：pino `redact` 覆盖 `authorization`、`cookie`、`password`、`token`、`apiKey`、`connectionString`、`DATABASE_URL`、`INGEST_TOKEN` 等；输出前再做一次行级兜底（保持 JSON 合法）。

**输出策略**：默认 stdout（Docker/systemd 负责轮转）；高频轮询成功不打 info，只用指标；Collector 另提供有界本地诊断 sink（与事件队列文件分离，`createBoundedFileSink`）。

---

## 3. 运行指标

注册表：`counter / gauge / histogram`（`observability/metrics.ts`），命名常量集中在 `METRIC`。

| 域 | 指标 |
| --- | --- |
| Collector | `poll_total`、`poll_failed_total`、`poll_duration_ms`、`queue_size`、`queue_capacity`、`queue_dropped_total`、`queue_retry_total`、`queue_acked_total`、`queue_unacked`、`uptime_seconds` |
| Ingestion/API | `ingest_requests_total`、`ingest_inserted_total`、`ingest_duplicates_total`、`ingest_rejected_total`、`ingest_failed_total`、`ingest_batch_duration_ms`、`recompute_duration_ms`、`http_5xx_total`、`db_tx_failed_total` |
| PostgreSQL | `db_pool_total`、`db_pool_idle`、`db_pool_waiting`、`db_query_failed_total` |
| Replay | `replay_runs_total{status,mode}`、`replay_duration_ms` |

暴露：
- `GET /api/v1/metrics/runtime` → JSON（含 PG 连接池数据）
- `GET /metrics` → Prometheus 文本

---

## 4. 健康检查分层

`GET /api/v1/health` 在原有 `counts/equipment` 基础上增加 `checks`：

| 检查 | 含义 | 判据 |
| --- | --- | --- |
| `liveness` | 进程是否活着 | HTTP 能响应 |
| `readiness` | 是否能提供服务 | 未处于停机状态（SIGTERM 后立即 false） |
| `acquisition` | 采集链路是否正常 | 所有设备 `commStatus === online` |
| `dataQuality` | 数据是否可信 | 所有设备 `quality === good` |

> **不能**用 HTTP 存活判断采集正常：`liveness=true` 时 `acquisition` 仍可能为 false。

时间质量：`GET /api/v1/diagnostics/time` 返回每台设备的 `maxReceiveLagMs`（接收−观测）、最后观测时间与 `trusted` 标记；`observedAt` 是轮询观测时刻，不是物理动作精确时间。

---

## 5. Replay

### 5.1 Manifest（`replay_manifest` 表）

字段：`replayId`、`createdAt`、`source`、`mode`(`verify`/`compare`)、`equipmentIds`、`rangeFrom/To`、`eventCount`、`eventDigest`、`configVersionId`、`configSnapshot`（**编译结果 JSON 快照**，不是文件路径）、`ruleVersions`、`calculatorVersion`(`derive-v1`)、`orderingVersion`、`evaluationAt`、`status`、`startedAt/finishedAt/durationMs`、`errorCode/errorMessage`、`report`、`reportDigest`、`actor`。

时间语义严格区分：`observedAt`（采集观测）/ `receivedAt`（服务端接收）/ `evaluationAt`（Replay 求值）/ `startedAt..finishedAt`（Replay 执行）。

### 5.2 引擎（`replay/engine.ts`）

- **唯一计算实现**：调用 `computeWithRuleTimeline` → `derive.ts`；无第二套算法；
- **只读隔离**：`db.readOnly()`（PG `BEGIN TRANSACTION READ ONLY`、SQLite `PRAGMA query_only`）包住全部读取；写操作会被数据库拒绝；
- **确定性**：事件先 `sortEventsDeterministic` 规范化，再 `canonicalJson` + SHA-256 得到 `eventDigest`；报告同样规范化后摘要；不读取系统时钟参与计算；
- **不写生产派生表**：只写 `replay_manifest`；
- **有界**：事件上限 20,000，范围上限 7 天，超限返回失败并落库。

### 5.3 模式

| 模式 | 行为 |
| --- | --- |
| `verify` | 按历史规则版本重算，与线上周期逐键比较（matched / onlyInLive / onlyInReplay / changed 字段级差异） |
| `compare` | 同一事件集下两个规则版本 A/B 对照（按"与版本无关"的动作起点匹配），输出字段级差异 |

### 5.4 报告

JSON（权威）：`input`、`equipment[]`（周期数、完整/不完整、异常、质量分布、规则版本汇总、周期指纹）、`live`（对比结果）、`compare`、`timeQuality`、`errors`、`digest`。可附 Markdown 摘要。

### 5.5 用法

```bash
# CLI
npm run replay -- --config server/config/plant.multi.json \
  --equipment press03 --from <ms> --to <ms> --mode verify --out /tmp/replay.json

# A/B
npm run replay -- --config server/config/plant.multi.json --equipment press03 \
  --from <ms> --to <ms> --mode compare \
  --baseline PRESS-RULE-v1 --candidate PRESS-RULE-v2

# API
POST /api/v1/replays   { mode, equipmentIds, from, to, evaluationAt, compare? }
GET  /api/v1/replays             （列表）
GET  /api/v1/replays/{id}        （含 report）
```

---

## 6. 投递与恢复证据

`GET /api/v1/diagnostics/delivery`：

- `batches[]`：每次投递的 `inserted / duplicates / outOfOrder`（来自 `ingest_batch`）；
- `gaps[]`：`data_gap`（断线区间，不可恢复的事实缺口）；
- `states`：已持久化 / 重复 / 明确拒绝 / 未确认（Collector 队列）/ 不可恢复缺口 的口径说明。

Collector 侧：`collector.stats()` 提供 `queue{size,capacity,acked,discarded,dropped,persistFailures,corrupted}`、`rejectedEvents`、`retries`、`lastError`。

---

## 7. 配置审计

`config_audit` 表：`audit_id`、`at_ms`、`operation`（draft/validate/activate/rollback/rule.version_switch/binding.change）、`target_kind/id`、`from_version/to_version`、`actor`（无认证体系时为 `system:*`，不虚构个人身份）、`result`、`error_code`、`detail`、`request_id/trace_id`。

- `config.activate` 的审计写入与状态变更**同一事务**：审计失败 → 生效回滚；
- 草稿审记失败只记日志（不阻断草稿）。
- 查询：`GET /api/v1/config/audit?targetKind=plant&limit=50`。
