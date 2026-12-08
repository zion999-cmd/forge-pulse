# P011 W3 验证记录（Dashboard 正式业务化）

- 执行时间：2026-12-08T08:05:01.063Z
- 命令：`npm run verify:p011.w3`
- 结果：**9/9 通过，0 失败**
- 运行指纹：`bf9b19dc2ea2e65e`（由本次运行结果计算）
- 环境：真实 API 进程（端口 18410、临时 SQLite）+ 真 Modbus TCP 模拟从站（18431–18432–18433–18434）+ 正式 Collector
- 性质：W3 交付（LiveEquipmentProvider + 五页面正式接线 + 业务面板）；未开发 W4 外部集成

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | W3-1 | Provider 契约：默认 live、不回退 Mock；五个页面不依赖 Mock 数据源 | PASS | 工厂默认 live 且无 Mock 回退；五页面只消费 useSnapshot；Provider 使用 equipment/state/events/cycles/stream 正式端点且具备离线语义 |
| A | W3-5 | 来源/验证/readiness 语义分离：模拟数据 · 真实协议 · 未现场验证 · 事件来源 UNKNOWN | PASS | 面板显式区分：模拟数据 / 真实 Modbus TCP 协议 / 未经现场验证 / 事件实际来源 UNKNOWN / OEE INSUFFICIENT_DATA；前端无 OEE 公式 |
| B | W3-2 | 真链路：模拟 Modbus TCP → Collector → Ingest → API 的四台设备数据一致 | PASS | 真链路：API 设备 4 台、事件 11 条（4 设备）、后端周期 1 条（含规则版本），Collector 投递真实 TCP 采集数据 |
| B | W3-3 | LiveEquipmentProvider 以正式 API 构建快照（设备/状态/事件/周期） | PASS | Provider：live 快照 4 台设备、press01 通信 online、周期来自后端（welder01:1）且 cycleKey 与后端一致、事件来自 /events + /stream；事件实际来源保持 UNKNOWN（不推断） |
| B | W3-9 | 周期/阶段与正式 API 一致（页面读取同一后端派生结果） | PASS | 周期 1 条（含分段）与 welder01 阶段 1 条来自后端；Provider 周期 cycleKey 与后端一致 |
| B | W3-6 | 业务事实：DRAFT → 独立确认；权限与职责分离负例；页面只调用业务 API | PASS | 业务事实：reader 403、recorder DRAFT 201、同主体确认被拒（403）、独立 confirmer 确认 200、查询可见；页面仅调用业务 API（无直接写库） |
| B | W3-7 | OEE：缺事实时返回四态 readiness + reasonCodes（前端不计算） | PASS | OEE：未认证评价被拒（401）；页面展示后端 readiness/reasonCodes 并使用 INSUFFICIENT_DATA，前端无 A/P/Q 计算 |
| B | W3-8 | 配置发布状态：版本/摘要/区间/待执行计划/失败诊断/Collector 状态分别展示 | PASS | 运行态含 10 个字段（source/version/digest/区间/pendingPlan/failure/collector=NOT_APPLICABLE）；页面分别展示待执行计划、失败诊断与 Collector 重载状态，不合并为"已全部生效" |
| B | W3-4 | 正式后端不可用：离线状态 + 真实错误，不显示 Mock 数据 | PASS | 离线：status=offline、lastError=无法连接正式后端：fetch failed（后端 http://127.0.0.…、模式仍 live、快照设备 0（未用 Mock 填充）；页面展示离线横幅 |

## 数据血缘

```
模拟 Modbus TCP 从站 → 正式 Collector → POST /api/v1/ingest → 事件账本（signal_event）
  → 工艺/业务派生（后端）→ /api/v1/{equipment,state,events,cycles,phases}
  → 业务层（P010 B2–B7 / 能力网关）→ /api/v1/business/*
  → LiveEquipmentProvider + BusinessPanels → Dashboard 五页面
```

## 未实施（边界）

- W4 外部 MES/ERP/QMS 集成；
- 事件级来源持久化（`signal_event.source_mode/simulated`）仍缺 → 事件实际来源显示 UNKNOWN，不由当前配置反推；
- Collector 自动热更新（仍为受控重载 + RELOAD_REQUIRED 展示）。
