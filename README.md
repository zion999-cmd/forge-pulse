# 宇翔设备运行阶段数据采集系统 · Dashboard

> 任务编号：**YUXIANG-DASHBOARD-P001** · 阶段：工厂演示 / 前端 + 模拟数据适配层
> 当前版本**未接入真实 PLC、Modbus 采集模块或数据库**，所有数值均由本地 Mock Provider 生成，界面已统一标注“演示模式 / 模拟数据”。

## 1. 快速开始

```bash
# 环境：Node.js >= 20（开发验证使用 Node 22）
npm install
npm run dev          # http://localhost:5173

npm run build        # 生产构建（tsc -b + vite build）
npm run preview      # 预览生产构建 http://localhost:4173
```

验收脚本（需先启动 dev server，默认 http://localhost:5173）：

```bash
npm run acceptance     # 77 项交互 / 数据 / 导出一致性检查（需 dev server）
npm run build          # 生产构建
npm run preview        # 另开终端：http://localhost:4173
npm run smoke:prod     # 对生产构建做页面冒烟 + 截图
```

数据源通过 `VITE_DATA_SOURCE=mock|live` 切换（见 `.env.example`）。

- `npm run acceptance` 读取 dev 模式下暴露的只读测试桥（`window.__OEE__`），用于校验统一数据源与页面数值一致；
  会重写 `docs/acceptance-report.md` 与 `docs/screenshots/01–07*.png`（含执行时间，故每次运行都会产生差异，属正常）。
- `npm run smoke:prod` 校验生产构建的五个页面、布局与控制台，并输出 `docs/screenshots/prod-*.png`。

### 生产部署

生产地址 https://devapi.dpdns.org/ ，静态产物托管在服务器 nginx 容器。日常更新只需：

```bash
./scripts/deploy.sh        # 构建 → 上传 → 解压，静态挂载实时生效，无需 reload
```

部署参数读自仓库根目录 `.env.deploy`（已 gitignore）：

```
DEPLOY_HOST=root@<server>
REMOTE_DIR=/opt/oee
SITE_URL=https://devapi.dpdns.org/
```

完整架构、nginx 配置、回滚与排障见 [docs/deployment.md](docs/deployment.md)。

## 2. 页面与功能

| # | 页面 | 路由 | 关键内容 |
| --- | --- | --- | --- |
| 1 | 设备总览 | `/` | 4 台设备卡片、采集在线状态、当前可识别动作与持续时间、今日事件 / 周期 / 异常、事件趋势、活动时长占比（演示口径）、设备状态对比、最近事件与异常 |
| 2 | 压力机详情 | `/press/:id` | 同一组件复用于压力机 01/02/03；DI-01 开始下压 / DI-02 到底-回位实时状态、当前动作与持续时间、周期统计、下压段趋势、周期记录、阶段分解、通信与数据质量、异常列表 |
| 3 | 对焊机详情 | `/welder/:id` | 焊弧检测状态、本次焊接持续时间、焊接时长趋势（阈值线）、最近焊接记录、异常时长提示、Modbus 通信状态 |
| 4 | 历史查询与分析 | `/history` | 设备 / 时间 / 事件类型 / 数据质量 / 周期状态筛选，事件、周期、异常三类明细，按设备分别的平均·最小·最大耗时，趋势曲线，CSV 导出 |
| 5 | 采集诊断与点位配置 | `/diagnostics` | 四台设备 Modbus 参数一览、最后一次成功通信、当前 DI 状态、DI↔传感器映射、最近信号变化、通信异常记录、规则版本、新增/重命名/恢复演示点位、真实采集服务接口清单 |

## 3. 演示操作

右上角「演示控制」打开控制台，所有操作仅影响本地模拟数据：

| 操作 | 说明 |
| --- | --- |
| 场景：正常运行 | 四台设备按模拟节拍持续产生动作事件 |
| 场景：设备待机 | 设备**在线**但无动作（点位回到无效电平），用于证明“待机 ≠ 通信中断” |
| 场景：Modbus 中断 | 压力机 01 与对焊机 01 通信中断，相位转为 `unknown`，界面显示“通信中断 · 状态未知” |
| 场景：数据异常 | 压力机与对焊机按概率产生缺失“到底”信号 / 超限时长 |
| 手动触发一次动作 | 单台设备立即产生一次下压动作或一段焊弧 |
| Modbus 通信模拟 | 单台设备在线 ↔ 中断切换 |
| 注入数据异常 | 强制下一动作出现真实规则异常（缺失到底信号 / 超限焊弧） |
| 重置演示数据 | 清空事件日志并重新生成 60 分钟历史 |

## 4. 数据架构

```
Mock 模拟器 / 未来 Modbus 采集服务
        │  原始事件（signal / comm / anomaly / info）
        ▼
  事件日志（单一真源，升序，上限 24k 条）
        │  deriveEquipment() 纯函数派生
        ▼
  点位电平 → 动作阶段（配置规则） → 周期记录 → 统计 / 趋势 / 时间轴
        │
        ▼
ProviderSnapshot → zustand store → 五个页面共用
```

**关键保证**

- 页面不写死任何演示数值；所有数字来自同一份事件日志的派生结果。
- 周期闭合时统一计算：主指标、分段、状态、数据质量。
- 压力机指标为“下压段耗时”，对焊机为“焊弧持续时间”，两类指标在类型、字段与图表中始终分开，不合并为同一工艺指标。
- 通信中断时相位强制为 `unknown`、数据质量为 `bad`，不会显示为“待机”。
- 历史页与详情页使用同一个 `provider.queryEvents / queryCycles`，不维护第二套数据。

### 目录结构

```
src/
  app/                     # 应用装配层
    App.tsx                #   路由装配
    store.ts               #   zustand store + Provider 单例
  pages/                   # 页面（每个页面一个目录，index.tsx 为入口）
    Overview/              #   设备总览
    PressDetail/           #   压力机详情（三台复用）
    WelderDetail/          #   对焊机详情
    History/               #   历史查询与分析
    Diagnostics/           #   采集诊断与点位配置
  components/              # 通用组件
    AppShell.tsx           #   顶部导航 / 状态条 / 页脚
    DemoConsole.tsx        #   演示控制台
    DeviceCard.tsx         #   设备卡片
    ui.tsx                 #   Panel / Badge / Kpi / Segmented 等基础件
    Icon.tsx               #   内联图标集
    equipment/             #   设备域组件
      SignalPointCard.tsx  #     DI 实时状态卡
      CurrentActionCard.tsx#     当前动作与持续时间
      TimelineList.tsx     #     事件时间轴
      CycleTable.tsx       #     周期表 + 阶段分解
      StatusPanels.tsx     #     通信面板 + 异常列表
      Metrics.tsx          #     指标条 + 周期迷你走势
  models/                  # 领域模型与纯计算
    types.ts               #   设备 / 采集点 / 事件 / 周期 / 状态
    rules.ts               #   配置驱动的动作识别规则
    derive.ts              #   事件日志 → 状态 / 周期 / 统计（单一真源）
    query.ts               #   事件 / 周期过滤（Provider 与页面共用）
  providers/               # 数据访问层
    EquipmentDataProvider.ts   # 统一数据契约
    MockEquipmentProvider.ts   # 模拟数据源实现 + 演示控制 API
    index.ts                   # 数据源工厂（唯一替换点）
  mock/                    # 模拟数据定义
    equipmentConfig.ts     #   四台设备 / 点位 / Modbus / 规则 / 时序参数
    simulators.ts          #   压力机 / 对焊机动作模拟器 + 历史种子
  charts/                  # 图表层
    Chart.tsx              #   ECharts 封装（按需注册）
    options.ts             #   各页面图表 option 构造
  services/                # 无状态服务
    format.ts              #   时间 / 时长格式化
    stats.ts               #   汇总统计与枚举文案
    csv.ts                 #   CSV 构造与下载
    tones.ts               #   状态 → 视觉色调映射
  hooks/
    useNow.ts              #   统一实时时钟
  styles/
    index.css              #   Tailwind 入口 + 设计令牌 + 基础组件类
server/                    # 后端（P002/P003/P004）：契约 / 持久化 / API / 采集端 / 模拟从站 / 领域模型
  config/                  #   采集端、模拟从站、正式设备配置（plant.poc.json / plant.multi.json）
  src/modbus/sim/          #   Modbus TCP 模拟从站（真协议 + 故障注入 + 真值日志）
  src/modbus/collector/    #   采集端（轮询 / 去抖 / 有界落盘队列 / 投递）
  src/api/ingest.ts        #   POST /api/v1/ingest（鉴权 + 校验 + 幂等）
  db/schema.postgres.sql   #   目标库 DDL（PostgreSQL）
  db/schema.sqlite.sql     #   可执行验证 DDL（SQLite，表列一致）
  src/db/                  #   database（迁移/方言）+ repository（幂等写入/查询）
  src/domain/engine.ts     #   规则计算唯一入口（复用 src/models/derive.ts）
  src/ingest/service.ts    #   摄入 → 幂等落库 → 重算 → 派生落库
  src/api/                 #   /api/v1 REST + SSE + CSV
  src/verify/              #   p002 25 项 / p003 12 项 / p003-1 15 项 / p004 12 项
  tsconfig.json
docs/
  architecture/            # 事件契约 / 后端架构 / 存储模型 / API 契约 / 领域模型 / 资源层级 / 采集模型 / 规则架构 / OEE 模型
  p002-verification.md     # P002 验证记录（脚本生成）
  acceptance-report.md     # 自动生成的验收记录（77 项）
  modbus-integration.md    # 后续接入 Modbus 采集服务的接口清单
  deployment.md            # 生产部署（nginx + deploy.sh）
  demo-script.md           # 工厂演示脚本
  screenshots/             # 开发 / 生产构建截图
scripts/
  acceptance.mjs           # Playwright 验收脚本
  preview-smoke.mjs        # 生产构建冒烟
  deploy.sh                # 生产部署（读 .env.deploy）
```

**分层约束**

- `pages/` 只消费 store 与 `components/`，不直接 import `mock/`。
- `providers/` 是唯一数据入口；`models/derive.ts` 是唯一状态派生入口。
- `models/` 与 `services/` 保持纯函数、无 React 依赖，便于后续单测与复用。
- 数据源切换只改 `providers/index.ts` 的工厂与 `VITE_DATA_SOURCE`，页面零改动。

## 5. 配置驱动的动作识别

压力机规则（`src/mock/equipmentConfig.ts`）：

- 两个点位 `DI-01 开始下压`、`DI-02 到底/回位`，各自带 `activeLevel`、`triggerEdge`、Modbus 地址；
- `PressRuleConfig` 声明周期起点边沿、到底边沿、回位边沿、回位推断窗口、下压段上下限、去抖与信号有效期；
- 派生逻辑（`src/models/rules.ts`）只做“读配置 → 计算阶段”，没有把任何电平/边沿写死；
- 阶段仅由两个实际观测点的组合得出：`下压中`、`到底`、`回位（推断）`、`待机`、`状态未知`，**不虚构加压 / 保压 / 抬升**。

对焊机规则：以焊弧检测有效区间计时（`rise → fall`），不假定电流、电压、门位、夹紧通道；增加通道只需在配置/诊断页添加点位，不影响动作模型。

**待现场核实项（界面已红黄标注，不假装已确认）**

- DI 有效电平（当前演示配置为高有效）
- 触发边沿与到底/回位具体判定条件
- 对焊机其它采集通道数量与型号
- Modbus 模块型号、寄存器地址、Unit ID、轮询周期

## 6. 验收结论

最近一次自动验收：**77 / 77 通过**，详见 [`docs/acceptance-report.md`](docs/acceptance-report.md)。

覆盖：五页面可打开、设备与点位配置、DI 状态与边沿、实时事件驱动更新、焊弧时长计算、周期一致性、通信中断不等同待机、待机场景、异常注入、历史筛选、CSV 内容逐行校验、点位新增/重命名/隔离/恢复、四种分辨率无横向溢出、控制台零错误。生产构建 `npm run build` 通过，`vite preview` 冒烟通过。

## 7. 截图

| 文件 | 说明 |
| --- | --- |
| `docs/screenshots/01-overview.png` | 设备总览 |
| `docs/screenshots/02-press-detail.png` | 压力机 01 详情 |
| `docs/screenshots/03-press-detail-03.png` | 压力机 03 详情（同组件复用） |
| `docs/screenshots/04-welder-detail.png` | 对焊机 01 详情 |
| `docs/screenshots/05-history.png` | 历史查询与分析 |
| `docs/screenshots/06-diagnostics.png` | 采集诊断与点位配置 |
| `docs/screenshots/07-demo-console.png` | 演示控制台 |
| `docs/screenshots/prod-*.png` | 生产构建（vite preview）截图 |

## 8. 后端服务（P002）

事件契约、持久化与 `/api/v1` 已落地在 `server/`，与前端**共用同一套规则引擎**（`src/models/derive.ts`）。

```bash
npm run verify:p002      # 契约 → 规则 → 持久化 → 查询（25 项）
npm run verify:p003      # Modbus TCP 采集中继：模拟从站 → 采集端 → 持久化 → API/SSE（12 项）
npm run verify:p003.1    # 可靠性修复回归：逐条确认/队列损坏/快照语义/跨缺口/SSE（15 项）
npm run verify:p004      # 领域模型与配置体系：多工厂/共享端点/多源/扩点位/规则版本/迁移（12 项）
npm run verify:p004.1    # 审查修复回归：产线归属/配置激活门槛/异步边界/设备类型身份（9 项）
npm run verify:p005      # 真实 PostgreSQL 16 验收：schema/幂等/并发/规则版本/端到端/性能（10 项）
npm run verify:p005.1    # 生产安全收口：测试库护栏/幂等键/事务/版本化迁移/启动保护（13 项）
npm run verify:p005.2    # 正式入口/ACK/迁移并发：子进程 API、ACK 键一致、单连接池真实迁移与并发竞争（9 项）
npm run verify:p005.3    # 可观测性/Replay/恢复：日志、指标、关联、确定性重放、隔离、审计、生命周期（14 项）
npm run replay -- --config <plant.json> --equipment <id> --from <ms> --to <ms> --mode verify
npm run config:examples  # 由代码夹具重新生成 server/config/plant.*.json
npm run config -- validate server/config/plant.multi.json   # 配置校验
npm run config -- activate server/config/plant.multi.json   # 生效（旧版本自动归档）
npm run config -- list plant                                 # 版本历史
npm run config -- rollback <configVersionId>                 # 回滚
npm run typecheck:server # 服务端类型检查
npm run server           # 启动 API（默认 http://127.0.0.1:8090；PLANT_CONFIG=... 使用正式配置）
npm run sim              # 启动 4 台设备的 Modbus TCP 模拟从站（真 TCP）
npm run collector        # 启动采集端（读配置，落盘队列 + 幂等投递）
```

采集链路（P003）：

```
Modbus TCP 模拟从站(7 DI)  →  采集端(轮询/去抖/队列)  →  POST /api/v1/ingest  →  规则引擎(derive.ts)  →  SQLite/PG  →  REST + SSE
```

写入接口必须配置 `INGEST_TOKEN`（未配置时返回 503，不开放匿名写入）。端到端证据见
[`docs/p003-e2e-evidence.md`](docs/p003-e2e-evidence.md)：压力机真值 901ms → 链路 905ms，焊弧 801ms → 804ms。

| 端点 | 说明 |
| --- | --- |
| `GET /api/v1/equipment` | 设备、点位映射、规则版本 |
| `GET /api/v1/equipment/{id}/state` | 实时/指定时刻状态（`?at=`） |
| `GET /api/v1/events` | 事件（游标分页、类型过滤） |
| `GET /api/v1/cycles` · `/phases` | 周期 / 阶段区间 |
| `GET /api/v1/metrics` | 指标定义（按设备类型分离） |
| `GET /api/v1/health` | 采集健康 + 缺口 |
| `GET /api/v1/export/events` | CSV 导出 |
| `POST /api/v1/ingest` | 采集端写入（Bearer Token + 逐条校验 + 幂等） |
| `GET /api/v1/stream` | SSE（实时事件 + `Last-Event-ID` 补齐） |

- 存储：`server/db/schema.postgres.sql`（目标）+ `schema.sqlite.sql`（验证），表/列由断言保证一致。
- 文档：[事件契约](docs/architecture/event-contract.md) · [后端架构](docs/architecture/backend-design.md) · [存储模型](docs/architecture/storage-model.md) · [API 契约](docs/architecture/api-contract.md)
- 验证记录：[`docs/p002-verification.md`](docs/p002-verification.md)（25/25）

**已接入**：真实 Modbus TCP 协议链路（对模拟从站，P003）；产品级领域模型与配置体系（P004）。
**已接入**：PostgreSQL 16（异步驱动 + 真实库验收，P005）。**未接入**：真实工业硬件、前端 Live Provider（P006）。

## 9. 可观测性与运维

- 日志：pino JSON Lines → stdout（`LOG_LEVEL` 控制级别），字段与错误码见 [`docs/architecture/observability.md`](docs/architecture/observability.md)
- 指标：`GET /api/v1/metrics/runtime`（JSON）与 `GET /metrics`（Prometheus 文本）
- 健康：`/api/v1/health` 分层 `liveness / readiness / acquisition / dataQuality`
- 诊断：`/api/v1/diagnostics/delivery`（投递与缺口）、`/api/v1/diagnostics/time`（时间质量）
- Replay：`npm run replay` 或 `POST /api/v1/replays`（只读、确定性、有界 7 天/20k 事件）
- 运维手册：[`docs/operations.md`](docs/operations.md)；工程规范：[`AGENTS.md`](AGENTS.md)

## 10. 项目治理文档

| 文件 | 内容 |
| --- | --- |
| [`docs/status.md`](docs/status.md) | 当前阶段、可运行状态、已知限制与待决策事项 |
| [`docs/proposals/`](docs/proposals/) | P000 工程基线、P001 Dashboard 追溯归档、P002 后端架构提案（提案原文） |
| [`docs/handoffs/`](docs/handoffs/) | 各阶段执行证据与交接（含真实 commit、环境实测、逐条验收对照） |

## 11. 已知限制 / 后续工作

1. 未接入真实 Modbus TCP 采集模块；`MockEquipmentProvider` 为唯一数据源实现。
2. 运行率类指标仅按演示口径展示（活动时长 / 观测窗口），不作为标准 OEE；未采集产量、合格率相关数据，故不展示。
3. 演示配置（新增点位、重命名）仅存于内存，刷新即恢复默认，不会写入设备。
4. 历史数据仅覆盖演示启动前 60 分钟（模拟时间轴），非真实生产日期。
5. 接入真实采集服务需替换 Provider 并补充采集端，接口契约见 [`docs/modbus-integration.md`](docs/modbus-integration.md) 与 [`docs/architecture/api-contract.md`](docs/architecture/api-contract.md)。
6. 后端已具备契约、持久化、查询与 Modbus 采集（对模拟从站）；**PostgreSQL 生产驱动尚未实现**（P005）。
7. 后端 API 无认证，仅监听 `127.0.0.1`；生产前需网关鉴权（P005/P007）。
8. 跨通信缺口的周期会被降级为 `incomplete/bad`（`CYCLE_SPANS_GAP`），缺口期间的动作为不可观测、不做推断。
9. 正式设备配置在 `server/config/plant.*.json`（`PLANT_CONFIG` 指定）；未指定时仍用 POC 演示配置。配置编译错误会**阻断启动**（不会带错误运行）。
10. 未知设备类型（如输送机）以 `unclassified` 采集，不套用压力机/焊机规则，也不产生周期。
11. 数据库：默认 SQLite（开发）；正式部署配置 `DATABASE_URL` 使用 PostgreSQL，连接失败直接退出（不静默回退）；
    PG 正式运行必须提供 `PLANT_CONFIG`（否则拒绝启动），演示需显式 `FORGEPULSE_DEMO=1`（P005.1 R06）。
    初始化/备份/排障见 [`docs/deployment-postgres.md`](docs/deployment-postgres.md)；真实 PG 验收见 [`docs/p005-verification.md`](docs/p005-verification.md)。
12. SQLite→PG 批量导入工具尚未交付（P006）；当前以同源事件集派生一致作为对照证据。
