# 运行链路一致性核对与联合验证（模拟从站 → Collector → API → PostgreSQL → 规则 → UI）

基线 `46933a2`。本文件只记录**实际核对与实测**结果，不含设计提案。

## 1. 链路与配置核对表

| 环节 | 配置值 | 实际值 | 是否一致 |
| --- | --- | --- | --- |
| 模拟从站 | `server/config/simulator.example.json`：press01-03 / welder01 → `127.0.0.1:15021-15024`，unitId 1/2/3/21 | 4 个端口全部可连（`--with-sim` 启动就绪判据为端口可连） | ✅ |
| Collector 设备身份 | 由 `scripts/gen-collector-local.mjs` **从正式配置包派生**：equipmentId、unitId、点位通道、寄存器地址、去抖、轮询/超时 | `.run/collector.local.json`：`press01:unit1@127.0.0.1:15021` … `welder01:unit21@127.0.0.1:15024`，点位 2/2/2/1 | ✅（仅 host/port 指向模拟从站） |
| Collector 投递地址 | `INGEST_URL`（`start.sh` 按实际 API 端口注入） | `http://127.0.0.1:8104/api/v1/ingest`，flush 日志 `persisted/duplicate=…` | ✅ |
| API | `PORT=8104` | `http://127.0.0.1:8104/api/v1/health` = 200 | ✅ |
| 数据库 | `DATABASE_URL`（本次为隔离克隆库） | 启动日志 `db=ok name=…`，`npm run status` 显示 `source PostgreSQL …` | ✅ |
| 正式配置包端点 | `plant.poc.json`：`192.168.10.11-13/.21:502`，unitId 1/2/3/21 | 现场地址，本机联调不连接；unitId/点位/寄存器与 Collector 派生值一致 | ✅（host/port 差异为预期） |
| 规则/派生 | `PRESS-RULE-*` / `WELDER-RULE-*` | 周期由 API 侧规则引擎派生，事件与周期归属设备正确 | ✅ |

**已修复的真实缺陷**

| 缺陷 | 修复 |
| --- | --- |
| Collector 默认 `ingestUrl` 固定 `127.0.0.1:8090`，与实际 API（8104）不一致 | `server/src/collector/index.ts` 支持 `INGEST_URL`（优先于配置文件）；`start.sh --with-sim` 按实际端口注入；示例配置改为 8104 |
| `npm run start` 只起 API/UI，模拟器与 Collector 需手工分别启动 | `start.sh --with-sim` 一次启动 模拟从站 + Collector + API + UI；`stop.sh` / `status.sh` 支持 `sim` / `collector` |
| Collector 配置与正式配置各写一套（易漂移） | 新增 `scripts/gen-collector-local.mjs`：设备/unitId/点位/寄存器**全部取自正式配置包**，只有 host/port 指向模拟从站 |
| 「在线 4/4」用的是持久化历史状态（`lastSignalAt` 早于 4 小时仍显示 online） | `healthToDto` / `stateToDto` 增加 `stale` / `ageMs`（阈值 `FORGEPULSE_COMM_STALE_MS`，默认 120s）；设备卡显示「通信中断 · 数据过期」，顶部「在线」只统计**未过期**设备 |
| 顶部「观测窗口事件 / 周期」与数据库累计混用同一文案 | 顶部改为「数据库累计事件 / 累计周期」（来自 `/api/v1/health counts`），KPI 标注口径（含历史 vs 缓冲/观测窗口） |

## 2. 联合验证证据（隔离克隆库 `forgepulse_p012_chain_<ts>`）

1. **模拟从站**：`[start] 模拟从站就绪：15021,15022,15023,15024`（就绪判据=端口可连，非固定 sleep）。
2. **Collector 轮询/去抖/投递**：`[collector] … latency=2ms fails=0`，flush 日志 `persisted/duplicate=… rejected=0`。
3. **Ingest 与数据库增长**：`signal_event` 1372 → 1406（15s +34），`cycle_record` 342 → 352。
4. **设备 ID 不串号**：
   ```
   press01 events=905 cycles=220 | press02 events=206 cycles=46
   press03 events=206 cycles=46  | welder01 events=89 cycles=42
   ```
5. **UI 与 API 口径**：顶部「数据库累计事件 1,226」== `/api/v1/health counts.signal_event=1226`；
   「累计周期 306」与 API `cycle_record=308` 的差异仅因两次读取相隔约 1s（同一来源，非两套统计）。
   趋势图为真实 5 分钟分桶（有数据时两张 canvas 均渲染；无数据时显示空态文案）。
6. **通信中断与恢复**
   - 单设备：把 `welder01` 指向未监听端口并只重启 Collector → `welder01:offline fails=100 ECONNREFUSED`，其余 3 台仍 `online`；改回端口重启 → 4/4 恢复 `online`。
   - 全链路：停止模拟从站（API 与 SSE 仍在）→ 4 台全部 `degraded(stale)`，UI 顶部 `在线 0/4`、四张设备卡「通信中断」，同时页面仍显示「正式 API / 实时通道已连接」——
     即 **API/SSE 连通不会冒充设备通信正常**。恢复模拟从站后 4/4 回到 `online`。
7. **业务口径不被采集数据改写**：同一克隆库在周期从 190 增至 352 的过程中，
   `business_fact=11`、`production.count=1`、`metric_evaluation=8` **保持不变**（无人工确认不产生正式产量，也不改写既有 OEE 评价）。

截图：`docs/screenshots/chain-overview.png`（正常联调）、`docs/screenshots/chain-comm-lost.png`（通信中断时 API/SSE 仍连接）。

## 3. 启动 / 停止 / 状态检查

```bash
npm run start -- --with-sim      # 模拟从站 + Collector + API + UI（本地联调；正式环境不要加此参数）
npm run status                   # api / ui / sim / collector 四行状态 + 数据源
npm run stop                     # 全停（collector → sim → api → ui）
npm run stop -- sim              # 只停某组件（api|ui|sim|collector）
```

- 模拟从站与 Collector 的 pid/日志在 `.run/`（`sim.pid`、`collector.pid`、`logs/{sim,collector}.log`）。
- Collector 投递地址可用 `INGEST_URL` 覆盖；配置文件里的 `ingestUrl` 只是默认值。
- **正式生产不自动启动模拟器**：不加 `--with-sim` 时只启动 API/UI，且 `npm run sim` 需显式执行。

## 4. 残余风险

1. 现场 PLC（`192.168.10.x:502`）未联调，端点为配置声明值。
2. `stale` 阈值默认 120s：采集停止 2 分钟后才判为过期（可用 `FORGEPULSE_COMM_STALE_MS` 调整）。
3. 周期/产量口径未变：模拟周期增长不会产生正式产量，需按生产业务流程人工确认。
