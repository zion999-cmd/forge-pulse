# UI 取证观察记录（observations）

> 只记录**可观察事实**与复现方式；不作视觉验收判断，本轮也不修改页面。
> 环境、截图索引与每页状态见同目录 `manifest.md`；机器可读原始记录见 `raw.json`。

**环境**：提交 `6c9612e`（本轮取证基线，见 manifest）
UI `http://127.0.0.1:5279`（`vite preview`，运行时 API 地址由 `start.sh` 注入）｜API `http://127.0.0.1:8104`
数据源 `PostgreSQL localhost:5433/forgepulse_p012_chain_4`（未重建/未清空；取证前后 `business_fact=11`、`metric_evaluation=8`、`config_version=3`）
账号 `acct:demo-viewer`（`reader`，作用域 `EQUIPMENT:press01`），正式 Cookie 会话
浏览器 Playwright Chromium headless；主尺寸 1440×900，另 1024×768 / 1920×1080 / 390×844

采集方法（可复核）：每页等待 `.panel` 出现 → 加载态消失 → 字体就绪 → **连续两次采样正文一致**（内容稳定）后才截图；
状态分类只读"提示区块/面板标题"，不依据整页文本。

---

## O1 无配置读权限时，「配置与治理」显示"配置中没有任何设备"，而非权限说明

- **现象**：`/governance` 与旧入口 `/config` 首屏显示 `未知 未知` 和文案
  「配置中没有任何设备：先用工程师 JSON 编辑补齐设备基线。」，没有出现"无权限/权限不足"提示。
- **同时发生的请求**：`GET /api/v1/config/versions?kind=plant` → **403**；`GET /api/v1/config/runtime` → **403**。
- **截图**：`01-workspaces/w5-governance.png`（`-1024` / `-1920`）、`03-legacy/l5-config.png`
- **复现**：以 `acct:demo-viewer` 登录 → 「配置与治理」→ 观察首屏文案 + DevTools 网络面板。
- **可观察影响**：无法从文字区分"确实没有配置"与"没有权限看配置"；给出的下一步（补设备基线）在该权限下不可执行。

## O2 只读账号在「运行总览」可见且可点击写操作按钮（前端未禁用）

- **现象**：`/overview` 页面「生产业务数据准备」「周期确认」区块存在按钮 `提交 DRAFT`、`确认所选周期（0）`；
  实测 `disabled` 数量为 **0**（写类按钮 2 个，全部启用）。
- **实际后果**：点击后由服务端拒绝（`FACT_ENTRY_AUTH_FAILED` / `CYCLE_AUTH_FAILED` → 403），即服务端有保护、前端无前置禁用。
- **截图**：`01-workspaces/w1-overview.png`（页面下半部两个区块）
- **复现**：只读账号打开 `/overview` → 滚到上述区块 → 检查按钮 `disabled` 属性。

## O3 「运行总览」标题徽标为「演示数据」，而数据源是 PostgreSQL 验收库

- **现象**：`/overview` 标题徽标固定渲染 `演示数据`（源码 `src/pages/Overview/index.tsx` 的 warn 徽标）；
  同页顶部状态条显示 `正式 API`，`npm run status` 显示 `PostgreSQL …/forgepulse_p012_chain_4`。
- **截图**：`01-workspaces/w1-overview.png`、`w1-overview-1024.png`、`w1-overview-1920.png`
- **复现**：连 PG 数据源启动 → `/overview` → 对比标题徽标与顶部数据源状态条。

## O4 旧页面在正式数据源下仍声明"演示数据 / 均为模拟数据"

- **现象**：
  - `/press/press01`：`演示数据` + 「以下动作时长、事件与通信参数均为模拟数据。」
  - `/welder/welder01`：`演示数据` + 「本页焊接时长、事件与通信参数均为模拟数据。」
  - `/history`（同时是「工艺与分析」工作区内容）：标题旁 `演示数据`，描述为"基于统一事件日志…导出 CSV"。
  - `/diagnostics`：`演示配置` + 「本页的点位新增 / 重命名 / 恢复默认 = 仅前端演示」。
- **实际数据来源**：这些页面的数据来自正式 API（例如 `/api/v1/equipment`、`/api/v1/equipment/<id>/state`、`/api/v1/events` 均 200）。
- **截图**：`03-legacy/l1-press-detail.png`、`l2-welder-detail.png`、`l3-history.png`、`l4-diagnostics.png`、`01-workspaces/w3-analysis.png`
- **备注**：与 O3 属同一类"数据源标注与实际不一致"，但波及旧页面文案与徽标。

## O5 「迁移说明」页面把 Markdown 星号当正文显示

- **现象**：`/migration` 正文出现 `旧页面在迁移期**继续可用**`（原始 `**` 符号可见），同段还有 `**只读**` 类写法。
- **截图**：`03-legacy/l6-migration.png`
- **复现**：打开 `/migration` → 阅读「迁移原则」段落。

## O6 顶栏「迁移与旧页面」下拉点击页面其他区域不会自动关闭

- **现象**：展开后点击页面空白处，`<details>` 仍保持 `open`（记录 `stayed-open`）。
- **截图**：`01-workspaces/i1-header-dropdown.png`（展开态视口截图；因未关闭，无独立"关闭后"截图）
- **复现**：`/overview` → 点击「迁移与旧页面 ▾」→ 点击页面其他区域 → 菜单仍在。
- **备注**：原生 `<details>` 默认行为；是否需要处理由审查方判断。

## O7 390px 宽度：总览页横向溢出、表格超出容器

- **现象**：视口 390×844，`/overview` 的 `document.documentElement.scrollWidth = 418`（>390）；
  页内表格宽度 689px，父容器 348px。
- 同尺寸下 `/equipment`、`/production` 无横向溢出（`scrollWidth = 390`）。
- **截图**：`01-workspaces/w1-overview-390.png`、`w2-equipment-390.png`
- **复现**：390×844 打开 `/overview` → 查 `scrollWidth` 与表格 `getBoundingClientRect()`。

## O8 390px 宽度：顶栏七个工作区仅 3 项同屏可见

- **现象**：`header nav` 内 7 个入口，同屏可见 `运行总览`、`设备与采集`、`工艺与分析` 3 项；
  nav 为 `overflow-x: auto` 且滚动条被隐藏（`[scrollbar-width:none]`）。
- 1024 / 1440 / 1920 下七个入口全部可见（各工作区 `-1024` / `-1920` 截图可核对）。
- **截图**：`01-workspaces/w1-overview-390.png`
- **复现**：390×844 打开任一工作区 → 统计 nav 内可见 `<a>` 数量。

## O9 设备详情的采集元数据对无该设备作用域的账号可见

- **现象**：`acct:demo-viewer`（作用域仅 `press01`）打开 `/equipment/press02`、`/equipment/welder01`，
  页面正常显示设备身份、通信状态、数据质量、采集点位数量与规则版本（截图可见 `压力机 02（PRS-02）`、`对焊机 01（WLD-01）`）。
- **数据来源**：`/api/v1/equipment`、`/api/v1/equipment/<id>/state` 均 **200**（旧采集接口，未按设备作用域过滤）；
  同账号对业务接口仍被拒：`/api/v1/business/equipment/welder01/facts` → **403**，`/oee-evaluations`（press02/press03/welder01）→ **403**。
- **截图**：`02-equipment-detail/d1-equipment-press01.png`、`d2-equipment-press02.png`、`d3-equipment-welder01.png`
- **复现**：只读账号依次打开上述路由 → 对比页面可见信息与 DevTools 中 `/api/v1/equipment*`、`/api/v1/business/*` 的状态码。
- **备注**：仅记录"采集元数据可见/业务数据 403"这一组合事实，是否属权限边界问题由审查方判断。

## O10 「生产业务」设备下拉列出全部 4 台设备（未按作用域过滤）

- **现象**：`reader/press01` 在 `/production` 的「设备」下拉包含 `请选择设备…` 占位 +
  `压力机 01（press01）`、`压力机 02（press02）`、`压力机 03（press03）`、`对焊机 01（welder01）`（共 5 项）。
- 选择 `press01` 后页面正常进入该设备业务面板（`当前设备：press01`）。
- **截图**：`01-workspaces/w4-production.png`、`w4-production-select-press01.png`
- **备注**：服务端对越权设备的写操作仍返回 403（见上一轮登录闭环验收）；此处只记录下拉未过滤。

## O11 页面水合期间把"加载中"表述为"后端离线"

- **现象**：硬刷新后极短时间内，`/equipment` 显示
  「尚未加载设备（后端离线时页面不显示 Mock 数据）」、顶栏 `在线 0/0`；
  而同一时刻 `/api/v1/equipment`、`/api/v1/equipment/<id>/state` 均为 **200**。约 1–2 秒后自动恢复为 4 台设备 / `在线 4/4`。
- **设备详情同理**：水合完成前显示「未找到设备 pressNN（设备清单来自正式 API；离线时不显示 Mock 数据）」，随后正常渲染。
- **复现**：`/equipment` 硬刷新（⌘⇧R）并在 1 秒内观察；或直接打开任一设备详情 URL 的首帧。
- **取证说明（如实）**：本轮采集工具初版即截到了该瞬时态，已加入"内容稳定"判据后重采，因此**仓库中的
  `/equipment` 与设备详情截图均为稳态**（4 台设备 / 详情正常渲染）；瞬时态仅在此处记录为可复现现象。
- **备注**：文案把"未加载完成"与"后端离线"混为一谈，是否修改由审查方判断。

## O12 无权限设备的 OEE 请求返回 403，页面有明确说明（对照记录）

- **现象**：`/oee` 对 `press02`、`press03`、`welder01` 发起 `GET …/oee-evaluations?at=…` 得到 **403**；
  对应设备卡显示「无权读取 … 当前账号无权读取该设备」，未显示估算数值；`press01` 显示 A=100.0% / P=15.4% / Q=100.0% / OEE=15.4%（`已就绪`）。
- **截图**：`01-workspaces/w3b-oee.png`、`w3b-oee-refresh.png`
- **备注**：与 O1 形成对照——同一账号、同一轮取证，OEE 工作区对权限失败有明确说明，配置工作区没有。

## O13 评价窗口内无正式评价时，接口 404，页面给出对应提示

- **现象**：`/overview`、`/analysis` 请求 `…/oee-evaluations?from=…&to=…` 与 `…/history?from=…&to=…` 均 **404**；
  页面显示「该窗口暂无正式评价（设备 press01 · …）；请确认评价窗口与已持久化评价一致」，并出现 `INSUFFICIENT_DATA` 相关说明。
- **截图**：`01-workspaces/w1-overview.png`、`w3-analysis.png`
- **备注**：`/oee` 使用"最近一次正式评价"，可读到已持久化评价并显示四项指标（见 O12）。

## O14 「采集事件趋势」图表渲染成功但窗口内无数据点时留白，无占位文案

- **现象**：`/overview` 的图表 canvas 已渲染（895×252、542×190，存在 `_echarts_instance_`），
  5 分钟分桶窗口内无事件点 → 图区空白；页面未出现"暂无数据"占位文字。
- **截图**：`01-workspaces/w1-overview.png`
- **复现**：连 PG 验收库（近 5 分钟无新事件）打开 `/overview` → 观察「采集事件趋势」。

---

## 未覆盖 / 无法验证

| 项 | 标注 | 原因与证据 |
| --- | --- | --- |
| `acct:confirmer` 等具备写权限角色的写操作完整流程 | **未覆盖** | 本轮按要求使用只读账号 `acct:demo-viewer`；写操作页面以 403 拒绝状态取证（O2 / 登录闭环验收） |
| Copilot 自然语言查询的**真实模型**结果 | **无法验证** | 未配置 `COPILOT_*`（模型服务未采购）；页面自然语言入口未触发成功路径（`01-workspaces/w7-copilot.png`、`w7-copilot-capability.png` 为能力表单态） |
| 现场 PLC / 真实采集器画面 | **无法验证** | 当前为模拟设备输入（顶栏标注"模拟设备输入 · 未经现场验证"） |
| API 真实宕机的页面表现 | **以浏览器层拦截复现** | `04-states/s3-api-unavailable.png`：Playwright `route('/api/v1/**', abort)`，服务端未停机、未破坏数据；显示「认证服务不可用 / 无法连接正式后端…」+ 重试 |
| `/equipment/diagnostics`（`LEGACY_ROUTES` 的 `replacedBy` 目标） | **路由未注册** | `App.tsx` 无该路由；访问命中 404 页面。旧页面 `/diagnostics` 本身可用（`03-legacy/l4-diagnostics.png`） |
| 未登录状态下访问受保护工作区 | **已覆盖（重定向）** | 未登录访问 `/overview` 会被 `RequireSession` 重定向到 `/login`（`04-states/s1-login.png` 为登录页本体） |

## 网络 / 控制台异常汇总（47 张截图全部页面）

- **JS 控制台错误：0**（排除浏览器对 4xx 的 `Failed to load resource` 提示）。
- **静态资源加载失败：0**（CSS/JS 均 200）。
- 失败请求分组：
  1. `401 /api/v1/auth/login` —— 仅"错误口令"用例（`04-states/s2-login-error.png`，单次尝试）。
  2. `404 …/oee-evaluations?from&to` 与 `…/history?from&to` —— 评价窗口内无正式评价（O13），出现在 `/overview`、`/analysis`、`/history` 及多视口截图。
  3. `403 …/oee-evaluations?at=`（press02/press03/welder01）—— 只读账号无该设备作用域（O12）。
  4. `403 /api/v1/business/equipment/welder01/facts` —— 只读账号无 `fact.read`（旧焊机详情页）。
  5. `403 /api/v1/config/versions`、`403 /api/v1/config/runtime` —— 无配置读权限（O1、`/diagnostics`）。
  6. `aborted /api/v1/**` —— 仅"API 不可用"用例中由浏览器层主动中断（非服务端故障）。
