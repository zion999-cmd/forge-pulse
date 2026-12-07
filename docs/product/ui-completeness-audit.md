# P012 · UI 功能完整性对照（唯一正式产品）

基线 `14b1171`。本表依据：Git 历史早期 Demo 页面组件、既有截图、当前 HEAD 代码与运行证据。

| 页面 | 能力 | 状态 | 证据 |
| --- | --- | --- | --- |
| 设备总览 | 四设备状态 / 通信质量 / 实时信息 / 设备卡片 / 异常提示 | 保留 | `src/pages/Overview`、截图 `docs/screenshots/p012-02-overview.png` |
| 设备详情 | 七个采集点、信号状态、运行状态、周期、实时刷新、历史入口 | 保留 | `src/pages/Equipment`（统一设备视图 + 链接），截图 `formal-device-detail.png` |
| 历史分析 | 时间范围、设备选择、历史数据、空数据状态 | 保留 | `src/pages/History`（OeePanel 已改日期时间控件） |
| OEE 看板 | A/P/Q/OEE、真实评价窗口、readiness、缺失原因、设备对比 | 保留 | `/oee` 看板；三机 READY 22%/21%，焊机数据不足 |
| 采集诊断 | Collector 状态、通信质量、数据缺口、异常 | 保留 | `src/pages/Diagnostics` |
| 生产业务 | 设备选择 | **本轮恢复**（原为静默 `equipmentIds[0]`） | `src/pages/Production`：`production-device-select`，未选择时不执行任何操作 |
| 生产业务 | 日期时间控件替代毫秒输入 | **本轮恢复** | `OeePanel` 窗口改为 `datetime-local`，毫秒仅内部使用；实测 `type=datetime-local`、页面无「（ms）」 |
| 生产业务 | 结构化事实录入 / 独立确认 / 正式产量 | 保留（上一轮已结构化） | `ProductionPrepPanel`（`prep-*` 字段）、`CycleConfirmationPanel` |
| 生产业务 | 手工 Bearer Token 输入 | **本轮移除**（第二套身份来源） | `TokenInput` 未登录时只提示「请先使用平台账号登录」 |
| 配置管理 | 设备/点位结构化编辑、校验、草稿、审批、生效、回滚 | **未实现**（仍为 JSON + 高级区） | `src/pages/ConfigWorkbench` 仍有 `<textarea>` |
| AI Copilot | 能力发现 / 只读调用 / 授权反馈 | 保留（模板与只读工作台） | `src/pages/Copilot`；服务端模型接入未实现 |
| 全局 | Demo 模式分叉（`VITE_DEMO_MODE` 控制导航/文案） | **本轮收敛** | `AppShell` 恒为七工作区导航；演示栈不再注入 `VITE_DEMO_MODE` |
| 全局 | 免登录自动会话 | **本轮收敛** | 演示栈不再设置 `FORGEPULSE_DEMO_AUTO_SESSION`；改为标准只读账号 `acct:demo-viewer` + 密码登录 |

## 运行方式（唯一）

```bash
npm run demo   # 起模拟设备 + API + UI；用 .data/demo/viewer-password.txt 中的只读账号登录
```

- 前端只有一套 UI（七工作区），不再按 `VITE_DEMO_MODE` 隐藏产品功能。
- 数据来源恒为正式 HTTP API；`MockEquipmentProvider` 仅供开发/组件测试，API 报错不回退 Mock。
- 只读账号 `acct:demo-viewer` 仅有 `reader` 角色（授权设备范围），服务端拒绝一切写入。
