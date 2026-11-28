# API 契约（/api/v1）

- 阶段：P002（已实现并通过自动化验证 A1–A9）
- 实现：`server/src/api/{server,dto}.ts`；启动：`npm run server`（默认 `http://127.0.0.1:8090`）
- 版本：路径前缀 `v1` + 响应 `meta.contractVersion`
- 时区：全部 UTC；时间字段为 `{ epochMs, iso }`

---

## 1. 通用约定

### 1.1 响应信封

成功：

```json
{
  "data": {},
  "meta": { "contractVersion": 1, "generatedAt": "2026-11-28T03:20:00.000Z", "count": 4, "nextCursor": null }
}
```

失败：

```json
{
  "error": { "code": "invalid_argument", "message": "cursor 无法解析" },
  "meta": { "contractVersion": 1, "generatedAt": "..." }
}
```

### 1.2 错误码

| code | HTTP | 语义 |
| --- | --- | --- |
| `invalid_argument` | 400 | 参数格式错误（游标、数值、枚举） |
| `range_too_large` | 400 | 时间范围超过 7 天（`details.maxRangeMs`） |
| `unsupported_query` | 400 | 不支持的过滤条件（如未知 `kind`） |
| `not_found` | 404 | 设备/资源不存在 |
| `internal` | 500 | 服务内部错误 |

### 1.3 分页

- 事件接口使用**游标**：`meta.nextCursor` → 下次请求 `?cursor=...`；游标编码 `observedAt|eventId`，游标非法返回 400。
- 其余集合接口使用 `limit`（默认 200，上限 1000）+ `from`/`to`。
- `limit` 超过上限自动收敛到 1000，不报错。

### 1.4 时间参数

`from` / `to` / `at` 均为 **毫秒时间戳**（数值）。返回值统一为 `{ epochMs, iso }`。

---

## 2. 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/equipment` | 设备、点位映射、Modbus 参数、规则版本 |
| GET | `/api/v1/equipment/{id}/signals` | 原始信号事件（支持 `pointId`、`from`、`to`、`limit`） |
| GET | `/api/v1/equipment/{id}/state` | 当前/指定时刻状态（`?at=` as-of 查询） |
| GET | `/api/v1/equipment/{id}/cycles` | 该设备周期 |
| GET | `/api/v1/equipment/{id}/phases` | 该设备阶段区间 |
| GET | `/api/v1/equipment/{id}/health` | 该设备采集健康 + 缺口 |
| GET | `/api/v1/events` | 全设备事件（`equipmentId`、`kind`、`from`、`to`、`cursor`、`limit`） |
| GET | `/api/v1/cycles` | 全设备周期（`equipmentId`、`status`、`from`、`to`、`limit`） |
| GET | `/api/v1/phases` | 全设备阶段 |
| GET | `/api/v1/metrics` | 指标定义（key/label/公式/版本/适用设备类型） |
| GET | `/api/v1/health` | 服务健康 + 各设备健康 + 表行数 |
| GET | `/api/v1/export/events` | CSV 导出（UTF-8 BOM，`observed_at` 为 ISO） |
| POST | `/api/v1/ingest` | 采集端写入（Bearer Token，逐条校验 + 幂等） |
| GET | `/api/v1/stream` | SSE：`hello` + 实时 `event` + `heartbeat`，支持 `Last-Event-ID` 补齐 |

---

## 3. 主要数据结构

### 3.1 `GET /api/v1/equipment`（元素）

```json
{
  "equipmentId": "press01",
  "kind": "press",
  "code": "PRS-01",
  "name": "压力机 01",
  "line": "冲压线 A",
  "modbus": { "host": "192.168.10.11", "port": 502, "unitId": 1, "pollIntervalMs": 200, "timeoutMs": 1000 },
  "ruleVersion": "PRESS-RULE-v0.1-demo",
  "ruleVerified": false,
  "points": [
    { "pointId": "press01.di01", "channel": "DI-01", "name": "开始下压", "sensorName": "下压到位接近开关 A",
      "registerType": "discrete-input", "address": 0, "activeLevel": 1, "triggerEdge": "rising",
      "role": "cycle-start", "verified": false, "simulated": false }
  ]
}
```

### 3.2 `GET /api/v1/equipment/{id}/state`

```json
{
  "equipmentId": "press01",
  "commStatus": "online",
  "phase": "pressing",
  "phaseLabel": "下压中",
  "phaseSince": { "epochMs": 1764000000000, "iso": "2025-11-24T05:20:00.000Z" },
  "phaseInferred": false,
  "points": [{ "pointId": "press01.di01", "channel": "DI-01", "name": "开始下压", "level": 1, "active": true, "quality": "good" }],
  "quality": "good",
  "qualityReason": null,
  "lastCommAt": { "epochMs": 1764000000120, "iso": "2025-11-24T05:20:00.120Z" },
  "evaluatedAt": { "epochMs": 1764000000500, "iso": "2025-11-24T05:20:00.500Z" },
  "activeCycle": { "cycleKey": "press01|1764000000000|PRESS-RULE-v0.1-demo",
                   "startedAt": { "epochMs": 1764000000000, "iso": "..." }, "elapsedMs": 500 }
}
```

`commStatus=offline` 时 `phase` 必为 `unknown`、`quality=bad`，**不得**返回 `idle`。

### 3.3 `GET /api/v1/cycles`（元素）

```json
{
  "cycleKey": "press01|1764000000000|PRESS-RULE-v0.1-demo",
  "equipmentId": "press01",
  "kind": "press",
  "metric": { "key": "press-action", "label": "下压段耗时", "valueMs": 1200, "unit": "ms", "definitionVersion": "press-action@1" },
  "startedAt": { "epochMs": 1764000000000, "iso": "..." },
  "endedAt": { "epochMs": 1764000002300, "iso": "..." },
  "totalMs": 2300,
  "segments": [{ "key": "pressing", "label": "下压段", "startAt": {...}, "endAt": {...}, "durationMs": 1200 }],
  "status": "ok",
  "statusNote": null,
  "quality": "good",
  "ruleVersion": "PRESS-RULE-v0.1-demo",
  "evidenceEventIds": ["sig-press01-DI-01-1764000000000", "sig-press01-DI-02-1764000001200"]
}
```

- `metric.key` 按设备类型固定：压力机 `press-action`、对焊机 `arc-duration`；**禁止跨类型合并统计**。
- `evidenceEventIds` 必须非空（可回溯）。

### 3.4 `GET /api/v1/metrics`

```json
[
  { "key": "press-action", "label": "下压段耗时", "equipmentKind": "press", "unit": "ms",
    "formula": "DI-02 到底边沿时间 − DI-01 起点边沿时间", "version": "press-action@1" },
  { "key": "arc-duration", "label": "焊弧持续时间", "equipmentKind": "welder", "unit": "ms",
    "formula": "焊弧检测下降沿时间 − 上升沿时间", "version": "arc-duration@1" }
]
```

### 3.5 `GET /api/v1/health`

```json
{
  "data": {
    "status": "ok",
    "counts": { "equipment": 4, "signal_event": 6228, "cycle_record": 1754, "data_gap": 1 },
    "equipment": [
      { "equipmentId": "press01", "commStatus": "online", "lastSuccessAt": 1764000120000,
        "lastSignalAt": 1764000119800, "latencyMs": 12, "consecutiveFailures": 0,
        "quality": "good", "gapStartedAt": null, "updatedAt": 1764000120000,
        "updatedAtIso": "2026-11-28T03:20:00.000Z", "gap": null }
    ]
  },
  "meta": { "contractVersion": 1, "generatedAt": "..." }
}
```

### 3.6 `POST /api/v1/ingest`（P003 已实现）

请求头：`Authorization: Bearer <INGEST_TOKEN>`（服务端未配置 Token 时接口返回 503，不开放匿名写入）。

```json
{
  "collectorId": "collector-01",
  "batchId": "batch-collector-01-1764-1",
  "events": [ { "id": "sig-press01-DI-01-1764000000000", "kind": "signal", "equipmentId": "press01",
                "pointId": "press01.di01", "channel": "DI-01", "level": 1, "edge": "rising",
                "observedAt": 1764000000000, "quality": "good" } ]
}
```

响应（逐条校验，允许部分接受）：

```json
{
  "data": { "batchId": "…", "status": "persisted_with_rejections", "accepted": 3,
            "inserted": 3, "duplicates": 0, "rejected": [],
            "results": [
              { "index": 0, "eventId": "sig-…", "dedupeKey": "press01|press01.di01|1764…|rising|1", "outcome": "persisted" },
              { "index": 1, "eventId": "sig-…", "dedupeKey": "…", "outcome": "duplicate" },
              { "index": 2, "eventId": "bad-1", "dedupeKey": "", "outcome": "rejected",
                "code": "invalid_level", "message": "level 必须为 0 或 1" }
            ] },
  "meta": { "contractVersion": 1, "generatedAt": "…", "persistedAt": "…", "retryable": false }
}
```

`results[]` 与请求 `events[]` **逐条对应**（按 `index` 排序），客户端必须据此按 `dedupeKey`（缺省 `eventId`）
出队；**不得**用 `inserted/duplicates` 汇总计数删除队列元素（P003.1 F01）。

| 结果 | HTTP | status / code | 采集端动作 |
| --- | --- | --- | --- |
| 全部持久化 | 200 | `persisted` | 出队 |
| 部分持久化 | 200 | `persisted_with_rejections` | 出队（拒绝条目计入 `rejected`） |
| 整批拒绝 | 422 | `rejected` | 出队并记录原因（毒丸事件） |
| 存储不可用 | 503 | `storage_unavailable` + `retryable: true` | **保留队列**，退避重试 |
| 未授权 | 401 | `unauthorized` | 停止投递并告警 |
| 写入未启用 | 503 | `ingest_disabled` | 停止投递并告警 |

校验规则（摘要）：设备/点位必须存在；`level` ∈ {0,1}；`edge` 与 `level` 必须一致；`quality` 枚举；
`observedAt` 不得超前 60s、不得早于 7 天；`cycle`/`phase` 等派生事件一律拒绝（`derived_event_rejected`）。
`receivedAt` 由服务端赋值。

### 3.7 SSE `/api/v1/stream`

```
id: <base64url(observedAt|eventId)>
event: event
data: { …事件 DTO… }

event: hello
data: {"contractVersion":1,"startedAt":1764000000000,"resumedFrom":"…","replayed":2}

event: heartbeat
data: {"at":1764000005000,"counts":{"signal_event":6228}}
```

- 断线重连：请求头 `Last-Event-ID: <id>`（或 `?cursor=`）→ 服务**先订阅**再补齐（消除窗口），
  补齐游标**包含**同一时间戳事件（仅跳过游标自身 id），实时帧按 `eventId` 去重。
- 因此客户端可能收到少量重复（同一毫秒边界），**允许按 `id` 幂等去重**，但服务端不得静默遗漏已持久化事件。
- SSE 仅作加速通道：事件先落库后推送，丢失的帧可用 `/api/v1/events?cursor=` 补齐。

---

## 4. 查询语义（与前端一致）

| 参数 | 语义 |
| --- | --- |
| `equipmentId` | 精确匹配；省略为全部设备 |
| `from` / `to` | `observed_at_ms BETWEEN`，闭区间；`from>to` 返回空集 |
| `kind` | `signal` / `comm` / `anomaly` / `info`（仅 `/events`）；未知值 → `unsupported_query` |
| `pointId` | 仅信号事件；给定后不返回系统事件 |
| `status` | 仅 `/cycles`；`ok` / `anomaly` / `incomplete` |
| `at` | 仅 `/state`；as-of 求值时刻，缺省 `Date.now()` |

---

## 5. MES / 第三方读取边界

- 允许第三方只读：`/equipment`、`/events`、`/cycles`、`/phases`、`/metrics`、`/health`、`/export/events`。
- 提供的能力：设备清单、原始事实、派生周期/阶段、指标定义、健康与缺口。
- **不提供**：工单、排程、报工、质量管理、写入控制（本期及可预见范围均不做）。
- 指标口径：只暴露"已采集数据可支撑"的指标；`press-action` 与 `arc-duration` 分列，不合成综合 OEE。

---

## 6. 认证与版本演进

| 项 | 现状 | 计划 |
| --- | --- | --- |
| 认证 | 无（仅监听 `127.0.0.1`，演示/内网） | P005：`Authorization: Bearer <token>`，采集端与服务间用独立凭据；P007 接入网关 |
| 授权 | 全量只读 | MES 只读角色 / 运维角色分离 |
| 版本 | `/api/v1` + `meta.contractVersion` | 破坏性变更升 `/api/v2`；契约字段只增不改 |
| 限流 | 无 | P007：按 token 限流 + 时间范围上限（已实现 7 天上限） |
| CORS | 仅 OPTIONS 预检放行 | P005 按部署域名收紧 |
