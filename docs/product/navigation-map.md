# 当前 Dashboard 功能导航图（实际存在的页面、入口与业务路径）

> 依据：`src/app/App.tsx` 路由 + `src/components/AppShell.tsx` 导航 + 各页面内的面板组件（本次真实点击验证）。
> 只画**实际存在**的入口，不画"计划中"的页面。虚线 = 需要手工粘贴 Bearer Token 才能使用（受权限保护）。

## 1. 页面与导航（6 条路由）

```
┌───────────────────────────────────────────────────────────────────────────────┐
│ 顶栏：正式 API · 模拟设备输入 · 未经现场验证 ｜ 在线 4/4 ｜ 最近刷新 ｜ 时间     │
│ 导航：设备总览 │ 压力机详情 │ 对焊机详情 │ 历史分析 │ 采集诊断 │ 配置工作台      │
└───────────────────────────────────────────────────────────────────────────────┘
        │             │              │            │           │           │
        ▼             ▼              ▼            ▼           ▼           ▼
      /#/        /#/press/:id   /#/welder/:id  /#/history  /#/diagnostics  /#/config
```

## 2. 每个页面实际可做的事（本次截图对应）

| 路由 | 页面内入口（从上到下） | 可完成的动作 | 截图 |
| --- | --- | --- | --- |
| `/#/` | 来源徽标 · 6 个 KPI · 设备卡（4） · 采集事件趋势 · 最近事件与异常 · 设备活动占比 · 设备状态对比 · **OEE 面板** | 只读查看；OEE 面板可「刷新评价」（需 Token） | `01-overview.png`、`09-oee-panel.png` |
| `/#/press/:id` | DI 状态卡 · 当前动作 · 周期统计/记录 · 阶段分解 · 通信与质量 · 异常 · 当前阶段规则 · **业务事实面板** | 只读查看；**提交 DRAFT**（需 Token）；**确认事实**（需另一主体 Token） | `02-press-detail.png`、`07/08-fact-*.png` |
| `/#/welder/:id` | 焊弧状态 · 焊接时长趋势 · 焊接记录 · 通信状态 · **业务事实面板** | 只读查看；提交 DRAFT / 确认（需 Token） | `03-welder-detail.png` |
| `/#/history` | 筛选器（设备/时间/类型/质量/周期状态） · 事件/周期/异常明细 · 统计 · 趋势 · **CSV 导出** · **OEE 面板（含历史评价 + Replay）** · **业务事实面板** | 只读查询；导出 CSV；刷新评价；Replay（需持久化评价 + Token） | `04-history.png`、`09/10-*.png` |
| `/#/diagnostics` | 4 台设备 Modbus 参数 · 最后通信 · DI 状态 · 点位映射 · 最近信号变化 · 通信异常 · 规则版本 · 点位增删改（前端内存） · **采集诊断（正式 API）** · **配置发布状态** | 只读排障；（点位增删改不落库） | `05-diagnostics.png`、`16/17-*.png` |
| `/#/config` | PlantConfig JSON 编辑 · 静态校验 · 保存草稿 · 草稿说明/基线 · 校验结果与版本历史（载入） · 受控发布（审批 / 生效 / 回滚） · 运行配置状态与历史仿真 | 校验、存草稿、审批、（默认路径被拒的）生效、回滚、只读仿真 | `06/11/12/13/14/15/17-*.png` |

## 3. 业务路径（能走通的 vs 走不通的）

### 3.1 能走通（本次真实点击验证）

```
配置：粘贴 PlantConfig ──▶ 静态校验 ──▶ 保存草稿(draft)
                                    └─▶ 独立审批(approved, 职责分离验证：提交者自审 → 403 CONFIG_DUTY_SEPARATION)
业务事实：提交 DRAFT ──▶ 独立确认(CONFIRMED, 提交者自审 → 拒绝)
查看：设备总览 / 压力机 / 对焊机 / 历史 / 诊断（全部读正式 API）
```

### 3.2 走不通 / 有断点（详见 `gap-list.md` A 类）

```
配置发布：… ──▶ 审批(approved) ──▶ 生效 ──✗ 默认"留空=现在"被拒 400 CONFIG_EFFECTIVE_INTERVAL_INVALID
                                     └─手填未来时间戳 → 200 但只是"未来计划"（不会立即 active）
                                        └─▶ 回滚 ──✗ 没有 active 版本 → 按钮全灰

OEE 闭环：业务事实(DRAFT→CONFIRMED) ──▶ OEE 评价 ──▶ INSUFFICIENT_DATA
          ✗ 缺班次/理想节拍/停机原因/生产计划（只有 API：operations/*）
          ✗ 缺周期确认（只有 API：cycle-confirmations）→ 正式产量无法产生
          ✗ 无持久化评价 → Replay 按钮不出现
```

## 4. 只有 API / CLI、没有 UI 入口的能力

| 能力 | 入口 | 用户可见性 |
| --- | --- | --- |
| 生产操作上下文 / 班次 / 理想节拍 / 停机原因 | `GET/POST /api/v1/business/equipment/:id/operations/*` | ✗ |
| 周期确认 / 产量修正 | `POST /api/v1/business/cycle-confirmations` | ✗ |
| 配置审计查询 | `GET /api/v1/config/audit` | ✗ |
| 策略受控发布（D-C-1） | `business.policy.publish` 服务 | ✗ |
| 外部导入 / 对账 / 来源健康 | `/api/v1/integrations/*` | ✗ |
| Capability 发现（AI-Ready） | `/api/v1/capabilities`、`/api/v1/business/capabilities` | ✗（前端 `getCapabilities` 未被调用） |
| 指标 / 时间诊断 | `/api/v1/metrics`、`/metrics/runtime`、`/diagnostics/time` | ✗（运维用） |
| Replay 离线重算 | `npm run replay` | ✗（工程 CLI） |
| 一键演示链路 | `npm run demo` | ✗（工程 CLI，可启动以上全部） |

## 5. 权限与身份的实际形态

```
无登录页 → 每个受权限保护的面板顶部有一个 Bearer Token 输入框（localStorage 保存）
服务端：authenticate(token) → actor(subject, roles, scopes) → 对象级 authorize(action, equipmentId)
角色：reader / recorder / confirmer / approver；作用域：EQUIPMENT / LINE（PLANT 按 D-07 默认拒绝）
```

这解释了为什么"能力很全但用户体验很轻"：**所有业务动作都必须先手工注入凭据**，且界面不显示当前主体/角色。
