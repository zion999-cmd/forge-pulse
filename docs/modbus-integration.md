# 后续接入 Modbus TCP 采集服务 · 接口清单

本文件说明如何在**不修改五个页面**的前提下，把当前 `MockEquipmentProvider` 替换为真实采集服务。

## 1. 目标架构

```
现场设备 ──Modbus TCP──> 采集网关（轮询 / 边沿识别 / 去抖 / 断线重连）
                              │ ①事件写入 时序库 / 事件表
                              │ ②REST 查询  ③WebSocket 推送
                              ▼
                    采集服务 API（本文件定义的契约）
                              ▼
               Frontend: LiveEquipmentDataProvider
                    （实现 EquipmentDataProvider）
                              ▼
                     Dashboard 五个页面（不改动）
```

采集侧职责：Modbus 连接、轮询、寄存器解析、有效电平判定、边沿去抖、周期闭合、质量标记、断线状态机。
前端职责：展示、筛选、导出、演示配置（不参与判定）。

## 2. 前端 Provider 契约

`src/models/types.ts` 中的 `EquipmentDataProvider` 是唯一接入点：

```ts
export interface EquipmentDataProvider {
  readonly mode: 'mock' | 'live'
  start(): void
  stop(): void
  getSnapshot(): ProviderSnapshot
  subscribe(listener: () => void): () => void
  queryEvents(query: EventQuery): EquipmentEvent[]
  queryCycles(query: EventQuery): CycleRecord[]
}
```

替换位置（仅此一处）：`src/providers/index.ts` 的工厂函数。

```ts
// src/providers/index.ts
import { MockEquipmentProvider } from './MockEquipmentProvider'
import { LiveEquipmentProvider } from './LiveEquipmentProvider'   // ① 新增实现
import type { EquipmentDataProvider } from './EquipmentDataProvider'

export function createDataProvider(kind = DEFAULT_KIND): EquipmentDataProvider {
  switch (kind) {
    case 'live':
      return new LiveEquipmentProvider({          // ② 仅改这里
        baseUrl: import.meta.env.VITE_API_BASE,
        wsUrl: import.meta.env.VITE_WS_URL,
      })
    case 'mock':
    default:
      return new MockEquipmentProvider()
  }
}
```

通过 `VITE_DATA_SOURCE=mock|live` 选择（见 `.env.example`），演示环境仍可回退到 Mock；`src/app/store.ts` 与所有页面无需改动。

## 3. 需要采集服务提供的接口

| 用途 | 方法与路径 | 关键返回 |
| --- | --- | --- |
| 设备清单 + 点位 + 规则 | `GET /api/equipment` | `EquipmentConfig[]`（含 `modbus`、`points[]`、`rule`、`rule.version`） |
| 设备实时状态 | `GET /api/equipment/{id}/state` | `EquipmentState`（通信状态、DI 电平、当前 phase、quality） |
| 原始信号事件查询 | `GET /api/equipment/{id}/events?from=&to=&kind=&pointId=&quality=&limit=&cursor=` | `EquipmentEvent[]`（升序或游标分页） |
| 周期记录查询 | `GET /api/equipment/{id}/cycles?from=&to=&status=` | `CycleRecord[]` |
| 统计聚合（可选） | `GET /api/equipment/{id}/stats?from=&to=` | 事件的平均/最小/最大耗时、周期数、异常数 |
| 实时推送 | `WS /ws/signals?equipmentId=...` | 增量 `EquipmentEvent` + `EquipmentState` 快照 |
| 点位配置下发 | `PUT /api/equipment/{id}/points` | 需鉴权与审计；演示前端不调用 |
| 规则变更 | `PUT /api/equipment/{id}/rule` | 返回新 `rule.version` |
| 设备与健康检查 | `GET /api/health`、`GET /api/equipment/{id}/comm` | 连接状态、最近成功通信、往返耗时 |

### 3.1 实时推送消息示例

```json
{
  "type": "signal",
  "equipmentId": "press01",
  "event": {
    "id": "sig-01HXY...",
    "kind": "signal",
    "equipmentId": "press01",
    "ts": 1763545600123,
    "source": "live",
    "quality": "good",
    "pointId": "press01.di01",
    "channel": "DI-01",
    "level": 1,
    "edge": "rising"
  },
  "state": {
    "commStatus": "online",
    "phase": "pressing",
    "phaseSince": 1763545600123,
    "lastCommAt": 1763545600200,
    "latencyMs": 11,
    "quality": "good"
  }
}
```

```json
{
  "type": "comm",
  "equipmentId": "press01",
  "event": {
    "kind": "comm",
    "status": "offline",
    "detail": "连接超时：192.168.10.11:502 连续 3 次无响应",
    "ts": 1763545660000,
    "quality": "good"
  }
}
```

## 4. 字段语义约束（必须与前端一致）

| 字段 | 约束 |
| --- | --- |
| `ts` | **毫秒时间戳**，采集侧统一时钟（NTP），与前端浏览器时钟允许 ±2s 偏差；乱序事件需按 `ts` 排序 |
| `edge` | `rising` = 电平 0→1，`falling` = 1→0（**电气边沿**，不是“动作开始/结束”） |
| `level` | 原始电平 0/1，不做有效电平反转；有效电平由 `SignalPointConfig.activeLevel` 决定 |
| `quality` | `good` / `uncertain`（抖动、重传、超时恢复）/ `bad`（校验失败、通道异常） |
| `commStatus` | `online` / `degraded` / `offline`；`offline` 时前端会强制 `phase=unknown`，**禁止**用 `idle` 表示断线 |
| `cycle.metric.key` | 压力机固定 `press-action`，对焊机固定 `arc-duration`；不要合并两类指标 |
| `cycle.segments[]` | 仅包含已实际观测的阶段；不得写入加压/保压/抬升等未采集阶段 |
| `rule.version` | 规则变更必须升版本，历史记录保留原版本标识 |
| `source` | 真实采集写入 `live` |

### 周期闭合口径

- **压力机**：`start`（DI-01 周期起点边沿）→ `bottom`（DI-02 到底边沿）→ `released`（DI-02 回位边沿）→ `end`（DI-01 复位）。`metric.valueMs = bottom - start`，`totalMs = end - start`。
- **对焊机**：`start`（焊弧上升沿）→ `end`（焊弧下降沿），`metric.valueMs = totalMs = end - start`。
- 若未检测到到底信号：`status = incomplete` 并产生 `PRESS_NO_BOTTOM` 异常。
- 超出规则上下限：`status = anomaly`，异常码 `PRESS_STROKE_OUT_OF_RANGE` / `WELD_ARC_OUT_OF_RANGE`。

## 5. 断线与恢复的处理要求

1. 采集网关必须持续产生心跳（建议 3s），前端用 `lastCommAt + rule.staleSignalMs` 判定数据陈旧。
2. 断线期间：`commStatus=offline`、`phase=unknown`、`quality=bad`，并产生一条 `comm` 事件；**不得**产生周期或待机事件。
3. 恢复后：先补发 `comm online` 事件，再恢复信号事件；断线区间内未采集到的信号不得臆造（可标记 `quality=uncertain` 的区间记录）。
4. 跨断线的开放周期：建议采集侧直接丢弃并在恢复后重新开始计时，避免把断线时长计入动作时长。

## 6. 配置与点位扩展

- 点位配置（`SignalPointConfig`）是唯一扩展入口：新增 DI 只需在设备 `points[]` 中增加条目（`channel`、`address`、`activeLevel`、`triggerEdge`、`role`），前端点位表、DI 状态、导出会自动适配，Dashboard 不依赖固定 DI 数量。
- 角色 `role` 用于选中动作识别信号：`cycle-start` / `cycle-end` / `arc-detect`；`aux` 为辅助点位，不参与规则。
- 修改 `activeLevel` 或边沿后必须同步升 `rule.version`，并在界面标注“已现场核实”。
- 演示前端的新增点位**不会**调用 `PUT` 接口；正式配置应由采集服务后台完成并审计。

## 7. CSV 与查询

- 前端在本地对 `queryEvents / queryCycles` 结果做筛选与导出，采集服务只需保证 `from/to/kind/pointId/quality` 过滤语义正确。
- 若数据量大，建议提供游标分页（`cursor`），前端 `History` 页按 20 条/页渲染，但导出需要完整结果，可增加 `limit=0`（全量）或分区导出接口。

## 8. 联调验收清单

- [ ] 四台设备 `GET /api/equipment` 返回的 IP / 端口 / Unit ID / 轮询周期与现场一致。
- [ ] 手动触发设备动作，前端 1s 内看到 DI 变化、阶段变化与周期闭合。
- [ ] 拔掉网线：界面显示“通信中断 · 状态未知”，不显示“待机”，异常计数增加。
- [ ] 恢复网线：状态回到在线，事件继续追加，不出现跨断线的错误周期。
- [ ] 焊弧时长与现场秒表比对，误差 < 100ms（受轮询周期限制时需说明）。
- [ ] 历史查询时间范围与采集侧时区一致（统一使用毫秒时间戳可规避）。
- [ ] CSV 导出行数与界面筛选计数一致（断网/空闲时校验）。
- [ ] 新增一个辅助 DI 点位后，其他设备配置与统计不受影响。

## 9. 仍待现场确认

1. 两个压力机 DI 的有效电平（高有效 / 低有效）与触发边沿。
2. “到底/回位”是否为同一传感器的两个状态，还是两个独立限位。
3. 对焊机除焊弧检测外的通道数量、型号与用途。
4. Modbus 模块型号、寄存器映射（Discrete Input / Coil）、Unit ID 与轮询周期。
5. 现场网络时延与丢包情况，用于确定心跳与陈旧判定阈值。
