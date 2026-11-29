# 运维手册（ForgePulse）

> 覆盖：启动/停止、日志、指标、健康检查、Replay、故障排查与恢复。
> 设计细节见 [`architecture/observability.md`](architecture/observability.md)；数据库见 [`deployment-postgres.md`](deployment-postgres.md)。

---

## 1. 启动与停止

```bash
# 数据库（SQLite 开发 / PostgreSQL 正式）
DATABASE_URL=postgres://forgepulse:***@localhost:5433/forgepulse_dev \
PLANT_CONFIG=server/config/plant.multi.json \
INGEST_TOKEN=<token> \
PORT=8090 npm run server

# 采集端（独立进程）
INGEST_TOKEN=<token> npm run collector -- server/config/collector.example.json
```

**生命周期**：
- 启动：初始化日志 → 打开数据库 → 迁移 → 加载配置（失败即 `exit 1`）→ 监听 → `lifecycle.started`；
- 停止：`SIGTERM`/`SIGINT` → readiness 立即置 false（不再接收新业务）→ 关闭 HTTP → 关闭连接池 → `lifecycle.stopped` → `exit 0`。
- 不用固定 sleep 判断"处理完成"；HTTP 服务器关闭会等待在途请求。

---

## 2. 日志

- 格式：JSON Lines → stdout（pino）。由 Docker/systemd 收集与轮转。
- 级别：`LOG_LEVEL=debug|info|warn|error|silent`。
- 关键事件：

| event | 含义 |
| --- | --- |
| `lifecycle.started` / `lifecycle.shutdown_begin` / `lifecycle.stopped` | 生命周期 |
| `http.request` | 每个请求一行（含 requestId、状态码、耗时；不含敏感头） |
| `ingest.persisted` / `ingest.failed` | 批次结果（batchId、inserted/duplicates/rejected、耗时） |
| `collector.read_failed` / `collector.offline` / `collector.flush_retry` | 采集通信与投递 |
| `queue.corrupted` / `queue.persist_failed` / `queue.overflow` | 队列异常 |
| `migration.applied` / `migration.failed` | 迁移 |
| `replay.completed` / `replay.failed` / `replay.exception` | Replay |
| `config.rollback` / `config.audit_failed` | 配置 |

关联字段：`requestId`、`traceId`、`equipmentId`、`batchId`、`eventId`、`collectorId`、`replayId`。

**排障示例**

```bash
# 某个请求链路的全部日志
grep '"requestId":"rid-abc"' app.log
# 某台设备最近失败
grep '"equipmentId":"press01"' app.log | grep -E 'collector\.(offline|read_failed)'
# 批次是否落库
grep '"batchId":"batch-..."' app.log | grep ingest
```

---

## 3. 指标

```bash
curl -s localhost:8090/api/v1/metrics/runtime | jq
curl -s localhost:8090/metrics | head
```

重点：
- `forgepulse_collector_queue_unacked` 持续增长 → 服务端不可达或确认失败；
- `forgepulse_collector_queue_dropped_total` > 0 → 溢出丢弃（需扩容或排查长时间断网）；
- `forgepulse_ingest_failed_total` / `forgepulse_db_tx_failed_total` 上升 → 数据库问题；
- `forgepulse_db_pool_waiting` > 0 → 连接池不足；
- `forgepulse_replay_runs_total{status="failed"}` → Replay 失败，查 `replay_manifest.error_code`。

---

## 4. 健康检查

```bash
curl -s localhost:8090/api/v1/health | jq '.data.checks'
curl -s localhost:8090/api/v1/diagnostics/time | jq
curl -s localhost:8090/api/v1/diagnostics/delivery | jq '.data.states'
```

- `liveness`：进程活着；
- `readiness`：可服务（停机中为 false，用于负载均衡摘流）；
- `acquisition`：采集链路正常（断线设备会让它变 false，**即使 HTTP 仍 200**）；
  - `state=unknown` 表示设备**尚未上报采集健康**（Collector 未启动/刚启动），
    此时设备条目为 `commStatus:"unknown"`、`quality:"unknown"`、`healthSource:"none"`，
    **不会**被伪造成 online/good；
- `dataQuality`：数据可信（`state=unknown` 同上）。

---

## 5. Replay

```bash
# 验证：按历史规则重算并与线上周期比对
npm run replay -- --config server/config/plant.multi.json \
  --equipment press03 --from 1795000000000 --to 1795100000000 --mode verify --out /tmp/r.json

# A/B：两个规则版本对照
npm run replay -- --config server/config/plant.multi.json --equipment press03 \
  --from <ms> --to <ms> --mode compare \
  --baseline PRESS-RULE-v1 --candidate PRESS-RULE-v2 --out /tmp/ab.json
```

结果解读：
- `equipment[].incompleteCycles` / `quality.bad` > 0 → 存在缺口跨周期（属预期，不虚构）；
- `live.changed[]` 非空 → 线上派生与历史规则重算不一致（检查规则版本/计算版本）；
- `report.digest` 相同 → 同一输入重复 Replay 结果确定。

安全边界：Replay 只读（PG `READ ONLY` 事务），不写生产派生表、不发布 SSE、不激活配置。

**按既有 Manifest 重放（输入漂移检测）**

```bash
npm run replay -- --replay-id <replayId> --out /tmp/rerun.json
curl -X POST localhost:8090/api/v1/replays/<replayId>/rerun
```

- 输入事件数与摘要与 Manifest 一致 → 正常重算（新记录 `driftOf` 指回原记录）；
- 不一致（例如补录了历史事件）→ HTTP 409 / CLI 退出码 3，新记录 `errorCode=INPUT_DRIFT`；
- **原 Manifest 与报告不会被覆盖**。

**结果解读**：`manifest.status=completed` 只表示执行完成；是否与线上一致看
`report.verification.status`（`consistent` / `inconsistent`）。`inconsistent` 时报告里给出
`onlyInLive / onlyInReplay / changed` 明细。

---

## 6. 故障排查与恢复

| 现象 | 判定 | 处理 |
| --- | --- | --- |
| `acquisition=false`，设备 offline | 采集断线（非待机） | 检查网络/从站；恢复后事件继续，缺口由 `data_gap` 标记 |
| 队列 `unacked` 持续增长 | 服务端 5xx / 网络 | 查 `ingest.failed` 日志与 `db_tx_failed`；恢复后自动重投（幂等） |
| 队列 `dropped` > 0 | 长期断网 + 容量上限 | 扩容 `queue.maxEvents` 或排查网络；丢失事件不可恢复，只能标记缺口 |
| `queue.corrupted` | 队列文件损坏 | 已隔离为 `.corrupt-<ts>`；人工 `salvage()` + `restore()` 后重投 |
| 摄入 503 `storage_unavailable` | 数据库不可用 | 查 PG 连接；采集端保留队列自动重试 |
| `dataQuality=false` | 存疑/异常数据 | 查设备 `qualityReason` 与 `data_gap` |
| Replay `failed/REPLAY_INVALID_REQUEST` | 参数/快照不匹配 | 查 `replay_manifest.error_message`（如规则版本不在快照中） |
| Replay `failed/REPLAY_RANGE_TOO_LARGE` | 超范围 | 缩小时间窗（上限 7 天 / 20k 事件） |
| 配置生效报审计失败 | `CONFIG_AUDIT_FAILED` | 检查 `config_audit` 表权限/磁盘；生效已被回滚 |

**恢复原则**：不虚构事件；缺口只标记；重复投递依赖幂等键；Replay 只读验证后再决定是否修复（修复发布不在本阶段范围）。

---

## 7. 已知限制

1. Replay 是同步执行的（有界范围）；未实现断点续跑，失败后按同一参数重新执行（幂等）。
2. 无认证体系，审计 `actor` 为 `system:*`（不虚构个人身份）。
3. 日志只输出 stdout，无内置轮转（由外部服务管理器负责）。
4. 时间质量只提供接收滞后与观测时间，未做跨主机时钟偏差校准。
5. 指标为进程内、重启清零，未接 Prometheus 长期存储。
