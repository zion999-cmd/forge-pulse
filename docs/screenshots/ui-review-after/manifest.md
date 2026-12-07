# 正式产品 UI 取证清单（manifest）

> 本文件由 `scripts/capture-ui-review.mjs` 生成，仅记录可观察事实；视觉验收判断不在本轮范围。

## 环境

| 项 | 值 |
| --- | --- |
| 提交 | `0f39a55a93786229488044903d01d1a3af8723d8` |
| UI | http://127.0.0.1:5279（`vite preview`，运行时 API 地址由 start.sh 注入） |
| API | http://127.0.0.1:8104 |
| 数据源 | PostgreSQL localhost:5433/forgepulse_p012_chain_4（PostgreSQL） |
| 登录主体 | `acct:demo-viewer`（口令不记录） |
| 角色/作用域 | reader/EQUIPMENT:press01 |
| 会话 | Cookie 会话（名称 forgepulse_session（值不记录）） |
| 浏览器 | Playwright Chromium，headless |
| 采集时间 | 2026-12-07T19:59:56.388Z |

## 截图清单

| # | 截图 | 路由 | 工作区/页面 | 视口 | 状态 | HTTP/控制台异常 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `04-states/s1-login.png` | `/login` | 未登录登录页 /login | 1440x900 | 正常 | — | login-form |
| 2 | `04-states/s2-login-error.png` | `/login` | 登录失败提示（错误口令，单次） | 1440x900 | 正常（预期错误提示） | 401 /api/v1/auth/login | login-error |
| 3 | `05-responsive/r1-login-390.png` | `/login` | 登录页（390px） | 390x844 | 正常 | — | login-form |
| 4 | `01-workspaces/w1-overview.png` | `/overview` | 运行总览 | 1440x900 | 正常 | 404 /api/v1/business/equipment/press01/oee-evaluations?from=1796669889000&to=1796673489000&at=1796673489000<br>404 /api/v1/business/equipment/press01/oee-evaluations/history?from=1796669889000&to=1796673489000&at=1796673489000 | panel-present+no-loading+fonts-ready+content-stable |
| 5 | `01-workspaces/w1-overview-1024.png` | `/overview` | 运行总览 · 1024×768 | 1024x768 | 正常 | 404 /api/v1/business/equipment/press01/oee-evaluations?from=1796669892000&to=1796673492000&at=1796673492000<br>404 /api/v1/business/equipment/press01/oee-evaluations/history?from=1796669892000&to=1796673492000&at=1796673492000 | panel-present+no-loading+fonts-ready+content-stable |
| 6 | `01-workspaces/w1-overview-1920.png` | `/overview` | 运行总览 · 1920×1080 | 1920x1080 | 正常 | 404 /api/v1/business/equipment/press01/oee-evaluations?from=1796669894000&to=1796673494000&at=1796673494000<br>404 /api/v1/business/equipment/press01/oee-evaluations/history?from=1796669894000&to=1796673494000&at=1796673494000 | panel-present+no-loading+fonts-ready+content-stable |
| 7 | `01-workspaces/w2-equipment.png` | `/equipment` | 设备与采集 | 1440x900 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 8 | `01-workspaces/w2-equipment-1024.png` | `/equipment` | 设备与采集 · 1024×768 | 1024x768 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 9 | `01-workspaces/w2-equipment-1920.png` | `/equipment` | 设备与采集 · 1920×1080 | 1920x1080 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 10 | `01-workspaces/w3-analysis.png` | `/analysis` | 工艺与分析 | 1440x900 | 正常 | 404 /api/v1/business/equipment/press01/oee-evaluations?from=1796587103000&to=1796673503000&at=1796673503000<br>403 /api/v1/config/runtime<br>404 /api/v1/business/equipment/press01/oee-evaluations/history?from=1796587103000&to=1796673503000&at=1796673503000 | panel-present+no-loading+fonts-ready+content-stable |
| 11 | `01-workspaces/w3-analysis-1024.png` | `/analysis` | 工艺与分析 · 1024×768 | 1024x768 | 正常 | 403 /api/v1/config/runtime<br>404 /api/v1/business/equipment/press01/oee-evaluations?from=1796587106000&to=1796673506000&at=1796673506000<br>404 /api/v1/business/equipment/press01/oee-evaluations/history?from=1796587106000&to=1796673506000&at=1796673506000 | panel-present+no-loading+fonts-ready+content-stable |
| 12 | `01-workspaces/w3-analysis-1920.png` | `/analysis` | 工艺与分析 · 1920×1080 | 1920x1080 | 正常 | 404 /api/v1/business/equipment/press01/oee-evaluations?from=1796587108000&to=1796673508000&at=1796673508000<br>403 /api/v1/config/runtime<br>404 /api/v1/business/equipment/press01/oee-evaluations/history?from=1796587108000&to=1796673508000&at=1796673508000 | panel-present+no-loading+fonts-ready+content-stable |
| 13 | `01-workspaces/w3b-oee.png` | `/oee` | OEE 看板（/oee） | 1440x900 | 正常 | 403 /api/v1/business/equipment/press02/oee-evaluations?at=1796673511668<br>403 /api/v1/business/equipment/press03/oee-evaluations?at=1796673511668<br>403 /api/v1/business/equipment/welder01/oee-evaluations?at=1796673511668 | panel-present+no-loading+fonts-ready+content-stable |
| 14 | `01-workspaces/w3b-oee-1024.png` | `/oee` | OEE 看板（/oee） · 1024×768 | 1024x768 | 正常 | 403 /api/v1/business/equipment/press02/oee-evaluations?at=1796673513679<br>403 /api/v1/business/equipment/press03/oee-evaluations?at=1796673513679<br>403 /api/v1/business/equipment/welder01/oee-evaluations?at=1796673513679 | panel-present+no-loading+fonts-ready+content-stable |
| 15 | `01-workspaces/w3b-oee-1920.png` | `/oee` | OEE 看板（/oee） · 1920×1080 | 1920x1080 | 正常 | 403 /api/v1/business/equipment/press02/oee-evaluations?at=1796673515985<br>403 /api/v1/business/equipment/press03/oee-evaluations?at=1796673515985<br>403 /api/v1/business/equipment/welder01/oee-evaluations?at=1796673515985 | panel-present+no-loading+fonts-ready+content-stable |
| 16 | `01-workspaces/w4-production.png` | `/production` | 生产业务 | 1440x900 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 17 | `01-workspaces/w4-production-1024.png` | `/production` | 生产业务 · 1024×768 | 1024x768 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 18 | `01-workspaces/w4-production-1920.png` | `/production` | 生产业务 · 1920×1080 | 1920x1080 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 19 | `01-workspaces/w5-governance.png` | `/governance` | 配置与治理 | 1440x900 | 正常 | 403 /api/v1/config/versions?kind=plant<br>403 /api/v1/config/runtime | panel-present+no-loading+fonts-ready+content-stable |
| 20 | `01-workspaces/w5-governance-1024.png` | `/governance` | 配置与治理 · 1024×768 | 1024x768 | 正常 | 403 /api/v1/config/versions?kind=plant<br>403 /api/v1/config/runtime | panel-present+no-loading+fonts-ready+content-stable |
| 21 | `01-workspaces/w5-governance-1920.png` | `/governance` | 配置与治理 · 1920×1080 | 1920x1080 | 正常 | 403 /api/v1/config/versions?kind=plant<br>403 /api/v1/config/runtime | panel-present+no-loading+fonts-ready+content-stable |
| 22 | `01-workspaces/w6-integrations.png` | `/integrations` | 系统集成 | 1440x900 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 23 | `01-workspaces/w6-integrations-1024.png` | `/integrations` | 系统集成 · 1024×768 | 1024x768 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 24 | `01-workspaces/w6-integrations-1920.png` | `/integrations` | 系统集成 · 1920×1080 | 1920x1080 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 25 | `01-workspaces/w7-copilot.png` | `/copilot` | AI Copilot | 1440x900 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 26 | `01-workspaces/w7-copilot-1024.png` | `/copilot` | AI Copilot · 1024×768 | 1024x768 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 27 | `01-workspaces/w7-copilot-1920.png` | `/copilot` | AI Copilot · 1920×1080 | 1920x1080 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 28 | `01-workspaces/i1-header-dropdown.png` | `/overview` | 顶栏「迁移与旧页面」下拉展开（视口截图） | 1440x900 | 正常 | — | dropdown-open |
| 29 | `01-workspaces/i1-header-dropdown.png` | `/overview` | 下拉点击外部关闭 | 1440x900 | 正常 | — | closed |
| 30 | `01-workspaces/w3b-oee-refresh.png` | `/oee` | OEE 看板（/oee） · 点击「最近一次正式评价」后的结果 | 1440x900 | 正常 | 403 /api/v1/business/equipment/press02/oee-evaluations?at=1796673546549<br>403 /api/v1/business/equipment/press03/oee-evaluations?at=1796673546549<br>403 /api/v1/business/equipment/welder01/oee-evaluations?at=1796673546549 | /oee 刷新后：有指标值 |
| 31 | `01-workspaces/w4-production-select-press01.png` | `/production` | 生产业务 · 选择设备 press01 后的业务面板 | 1440x900 | 正常 | 404 /api/v1/business/equipment/press01/oee-evaluations?from=1796669952000&to=1796673552000&at=1796673552000<br>404 /api/v1/business/equipment/press01/oee-evaluations/history?from=1796669952000&to=1796673552000&at=1796673552000 | 可选设备 5 项（请选择设备… / 压力机 01（press01） / 压力机 02（press02） / 压力机 03（press03） / 对焊机 01（welder01））；已选：当前设备：press01 |
| 32 | `01-workspaces/w7-copilot-capability.png` | `/copilot` | AI Copilot · 选中第一个只读能力后的调用表单 | 1440x900 | 正常 | — | 能力表单输入项：4 |
| 33 | `02-equipment-detail/d1-equipment-press01.png` | `/equipment/press01` | 设备详情 /equipment/press01（已授权） | 1440x900 | 正常 | 403 /api/v1/config/runtime | panel-present+no-loading+fonts-ready+content-stable |
| 34 | `02-equipment-detail/d2-equipment-press02.png` | `/equipment/press02` | 设备详情 /equipment/press02（未授权，预期拒绝） | 1440x900 | 正常 | 403 /api/v1/business/equipment/press02/facts?from=1796587160762&to=1796673560762&at=1796673560762<br>403 /api/v1/config/runtime | panel-present+no-loading+fonts-ready+content-stable |
| 35 | `02-equipment-detail/d3-equipment-welder01.png` | `/equipment/welder01` | 设备详情 /equipment/welder01（未授权，预期拒绝） | 1440x900 | 正常 | 403 /api/v1/business/equipment/welder01/facts?from=1796587163312&to=1796673563312&at=1796673563312<br>403 /api/v1/config/runtime | panel-present+no-loading+fonts-ready+content-stable |
| 36 | `02-equipment-detail/d4-equipment-unknown.png` | `/equipment/no-such-device` | 设备详情 /equipment/no-such-device（未知设备） | 1440x900 | 设备不可见（页面提示未找到） | — | panel-present+no-loading+fonts-ready+content-stable |
| 37 | `02-equipment-detail/d5-equipment-diagnostics.png` | `/equipment/diagnostics` | 采集诊断（迁移目标）/equipment/diagnostics | 1440x900 | 正常 | 403 /api/v1/config/runtime | panel-present+no-loading+fonts-ready+content-stable |
| 38 | `03-legacy/l0-root.png` | `/` | 根路由 /（重定向到 /overview） | 1440x900 | 正常 | 404 /api/v1/business/equipment/press01/oee-evaluations?from=1796669970000&to=1796673570000&at=1796673570000<br>404 /api/v1/business/equipment/press01/oee-evaluations/history?from=1796669970000&to=1796673570000&at=1796673570000 | panel-present+no-loading+fonts-ready+content-stable |
| 39 | `03-legacy/l1-press-detail.png` | `/press/press01` | 压力机详情（旧）/press/press01 | 1440x900 | 正常 | 403 /api/v1/config/runtime | panel-present+no-loading+fonts-ready+content-stable |
| 40 | `03-legacy/l2-welder-detail.png` | `/welder/welder01` | 对焊机详情（旧）/welder/welder01 | 1440x900 | 正常 | 403 /api/v1/config/runtime<br>403 /api/v1/business/equipment/welder01/facts?from=1796587175837&to=1796673575837&at=1796673575837 | panel-present+no-loading+fonts-ready+content-stable |
| 41 | `03-legacy/l3-history.png` | `/history` | 历史分析（旧）/history | 1440x900 | 正常 | 403 /api/v1/config/runtime<br>404 /api/v1/business/equipment/press01/oee-evaluations?from=1796587178000&to=1796673578000&at=1796673578000<br>404 /api/v1/business/equipment/press01/oee-evaluations/history?from=1796587178000&to=1796673578000&at=1796673578000 | panel-present+no-loading+fonts-ready+content-stable |
| 42 | `03-legacy/l4-diagnostics.png` | `/diagnostics` | 采集诊断（旧）/diagnostics | 1440x900 | 正常 | 403 /api/v1/config/runtime | panel-present+no-loading+fonts-ready+content-stable |
| 43 | `03-legacy/l5-config.png` | `/config` | 配置工作台（旧）/config | 1440x900 | 正常 | 403 /api/v1/config/versions?kind=plant<br>403 /api/v1/config/runtime | panel-present+no-loading+fonts-ready+content-stable |
| 44 | `03-legacy/l6-migration.png` | `/migration` | 迁移说明 /migration | 1440x900 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 45 | `04-states/s1-notfound.png` | `/__no_such_route__` | 404 未知路由 /__no_such_route__ | 1440x900 | 404 | — | panel-present+no-loading+fonts-ready+content-stable |
| 46 | `01-workspaces/w1-overview-390.png` | `/overview` | 运行总览 · 390×844 | 390x844 | 正常 | 404 /api/v1/business/equipment/press01/oee-evaluations?from=1796669989000&to=1796673589000&at=1796673589000<br>404 /api/v1/business/equipment/press01/oee-evaluations/history?from=1796669989000&to=1796673589000&at=1796673589000 | panel-present+no-loading+fonts-ready+content-stable |
| 47 | `01-workspaces/w2-equipment-390.png` | `/equipment` | 设备与采集 · 390×844 | 390x844 | 正常 | — | panel-present+no-loading+fonts-ready+content-stable |
| 48 | `04-states/s3-api-unavailable.png` | `/overview` | API 不可用（浏览器层拦截 /api/v1，非破坏服务端） | 1440x900 | 失败/不可用（预期） | aborted /api/v1/** | route-abort |

**截图总数：48**（页面/状态 22 个路由）

## 覆盖率

路由清单来源：`src/app/App.tsx`（Route 表）+ `src/app/workspaces.ts`（WORKSPACES 7 项 / LEGACY_ROUTES 6 项）。

| 路由 | 覆盖 |
| --- | --- |
| `/overview` | 已截图 |
| `/equipment` | 已截图 |
| `/analysis` | 已截图 |
| `/oee` | 已截图 |
| `/production` | 已截图 |
| `/governance` | 已截图 |
| `/integrations` | 已截图 |
| `/copilot` | 已截图 |
| `/equipment/press01` | 已截图 |
| `/equipment/press02` | 已截图 |
| `/equipment/welder01` | 已截图 |
| `/equipment/no-such-device` | 已截图 |
| `/equipment/diagnostics` | 已截图 |
| `/` | 已截图 |
| `/press/press01` | 已截图 |
| `/welder/welder01` | 已截图 |
| `/history` | 已截图 |
| `/diagnostics` | 已截图 |
| `/config` | 已截图 |
| `/migration` | 已截图 |
| `/__no_such_route__` | 已截图 |
| `/login` | 已截图 |

## 观察记录

可观察事实与复现方式见同目录 `observations.md`（本清单只做取证，不作视觉验收判断）。
