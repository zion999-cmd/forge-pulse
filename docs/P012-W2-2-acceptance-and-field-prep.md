# P012 / W2-2 验收归档、部署准备核查与现场 POC 准备

- 基线（main）：`035a5ad`
- 性质：文档与核查（**未修改任何业务代码、数据库结构、权限矩阵或 API**）
- 结论口径：**软件技术验收通过 ≠ 工厂现场验收通过**

---

## 1. 软件技术验收记录（P012 / W2-2）

| 套件 | 结果 | 覆盖内容 |
| --- | --- | --- |
| `verify:product.w2login` | **11/11** | 登录/错误密码/刷新恢复/未认证拦截/退出/401 与 403 区分/Live 生命周期/认证服务故障与 `AUTH_COOKIE_DISABLED` |
| `verify:product.w2nav` | **15/15** | 七工作区导航、旧路由兼容、未知路由、未归类设备、离线不回退 Mock |
| `verify:product.w2biz` | **5/5** | 生产工作区无手工 Token、业务请求仅 Cookie（无 Authorization）、真实候选、**页面按钮周期确认 → 201 → `production.count`/claim/`confirmed_by`**、低权限 403 |
| `verify:product.w2oee` | **7/7** | OEE READY 页面展示、ORIGINAL Replay（200/REPRODUCED、原评价不变）、403 权限提示（会话保持）、401 会话失效回登录、**A/P/Q/OEE 指标级与正式查询+DB 一致（含负例自检）** |
| `verify:p012.s24`（S24–S28） | 通过 | 后端闭环：产量→OEE→Replay→权限矩阵（含重复确认幂等、审计主体、claim 唯一） |
| `verify:p012.w2http` / `w2session` | 10/10 / 16/16 | Cookie/CSRF/CORS/双凭据/会话生命周期（服务级） |

构建：`lint` / `tsc -b`（含 `typecheck:server`）/ `build` 全绿。

证据路径：
- 截图：`docs/product/screenshots/p012-w2-login-*.png`、`p012-w2-biz-*.png`、`p012-w2-oee-*.png`
- manifest：`docs/product/screenshots/p012-w2-login-manifest.json`、`p012-w2-biz-manifest.json`、`p012-w2-oee-manifest.json`
- 设计与契约：`docs/architecture/P012_W2-2_session_design.md`

**未完成项（软件侧）**
1. 配置审计查询 API（需业务权限决策，刻意未实施）；
2. 登录限流为**进程内**计数（重启清零、多实例不共享）；
3. OEE/Replay 的 403/401 页面级用例已覆盖；**生产业务**页面的 403/401 仅由后端/登录套件覆盖。

---

## 2. 部署准备核查（只核查，不部署）

### 2.1 PostgreSQL 16
- 已验证版本：**16.16**（Docker/Alpine），驱动 `pg` 8.x，见 `docs/deployment-postgres.md`。
- 接入方式：`DATABASE_URL=postgres://…`（生产）/ `FORGEPULSE_PG_URL`（测试库）。连接失败**直接退出**，不回退 SQLite。
- 迁移：`server/db/schema.postgres.sql` 与 SQLite **同源 DDL**；迁移版本截至 `020_platform_bootstrap`；前向、幂等（`CREATE TABLE IF NOT EXISTS`），不重建业务事实表。
- 本机/服务器可用隔离 schema 实测建表（已在 W2-2 期间执行过一次隔离 schema 验证，结论：3 张新表可创建、迁移至 020）。

### 2.2 新增业务模块的 PostgreSQL 回归覆盖 —— **缺口（下一阶段第 1 项）**
- 已有 PG 覆盖：`verify:p005.1`、`verify:p010.*`、`verify:p011.*`（支持 `FORGEPULSE_PG_URL`）。
- **未覆盖**：P012/W2-2 新增认证与业务套件（`w2session`/`w2server`/`s24`/`w2login`/`w2biz`/`w2oee`）目前均使用**临时 SQLite**，尚未在 PostgreSQL 上跑通。
- 影响：`business_password_credential` / `business_session` / `platform_bootstrap` 与服务端 scrypt 会话路径**尚未在 PG 上端到端验证**。

### 2.3 办公室 PC 运行 API + 数据库的最低条件（合理推断，需现场确认）
| 项 | 要求 |
| --- | --- |
| Node.js | `>= 20`（`package.json` engines）；推荐 22 LTS |
| 数据库 | PostgreSQL 16（推荐）；或 SQLite（小规模/演示，单文件） |
| 端口 | API 默认 `8090`（`PORT` 可改）；前端静态站点由 nginx/静态服务器托管 |
| 资源（推断） | 4 核 / 8 GB RAM 起步；磁盘按事件量估算（信号事件为主要增量） |
| 时区/时钟 | 主机需 NTP 同步（事件时间与 OEE 窗口依赖） |

### 2.4 HTTPS 与 Secure Cookie（**生产硬要求**）
- 启用 Cookie 认证必须：`FORGEPULSE_COOKIE_AUTH=1`、`FORGEPULSE_ALLOWED_ORIGINS=<可信来源列表>`。
- 生产（`NODE_ENV=production`）**默认强制 `Secure`**；显式 `FORGEPULSE_COOKIE_SECURE=0` 会**拒绝启动**。
- 因此：**必须 HTTPS 终结**（nginx/网关），且前端与 API **同源优先**（否则需 CORS 白名单 + `credentials`）。
- 未启用 Cookie 认证时：`/api/v1/auth/*` 返回 `503 AUTH_COOKIE_DISABLED`，业务侧拒绝 Cookie 凭据（安全默认）。

### 2.5 备份 / 恢复 / 日志
- 备份：`pg_dump -Fc`（`docs/deployment-postgres.md` §6）；恢复后跑 `verify:p005`（指向测试库）+ `/api/v1/health` 核对行数。
- 事实表只增不改，派生可重算（`IngestionService.recompute`）。
- 日志：pino 结构化日志，已配置脱敏（Token/连接串/凭据不落日志）；日志**不是事实副本**（事实在 Event Ledger）。

### 2.6 当前限流机制与边界
- 实现：进程内滑动窗口（`LOGIN_MAX_FAILURES=5` / 60s，按 `subject` 与 `ip` 双维度）。
- 边界：**重启清零、多进程/多实例不共享** → 单实例部署可用；水平扩容前需要共享计数器（PG 表或 Redis）。

---

## 3. 工厂现场 POC 准备清单（首条产线）

**采集对象（规划）**：3 台压力机（每台下压/回位 2 信号）+ 1 台对焊机（焊弧 1 信号）= **7 点**；第 8 点门位信号**可选**。
**采集设备**：两套采集箱、工业远程 I/O、E870-EG01 4G 网关 ×2、24V 供电与现场网络。

| # | 检查项 | 状态 | 说明/待确认点 |
| --- | --- | --- | --- |
| 1 | 信号类型与有效电平 | **待现场确认** | 干接点/湿接点、PNP/NPN、常开/常闭；软件侧按 `activeLevel` 配置（P007 已支持） |
| 2 | 接线与隔离 | **待现场确认** | 是否需要光耦/继电器隔离、共地方式、屏蔽与走线（强电干扰） |
| 3 | Modbus TCP 寄存器映射 | **待现场确认** | 远程 I/O 与网关的 unitId/寄存器地址/位序；需逐点核对后写入 PlantConfig |
| 4 | 时间戳与时钟同步 | **合理推断可解** | 事件时间由采集端提供、服务端记录 `receivedAt`；网关 NTP 同步策略需确认；服务端已按事件时间水位派生 |
| 5 | 断网缓存 / 恢复补传 / 幂等 | **已验证（软件侧）** | `/api/v1/ingest` 幂等（`dedupe_key`）；断网队列由采集端实现，需现场验证缓存容量与重投行为 |
| 6 | 动作阶段时间与实际周期 | **已验证（软件侧）/ 待实测** | P007 阶段划分 + P009 周期派生已通过测试；真实信号抖动/去抖参数（`debounceMs`）需现场标定 |
| 7 | 数据缺口 / 异常日志 / Replay | **已验证（软件侧）** | `data_gap` 为唯一缺口来源；Replay 只读、不覆盖原评价；现场需确认缺口上报口径 |
| 8 | 对焊机焊弧信号采集 | **待现场确认** | 焊弧电流/电压为模拟量或焊机 IO 干接点；采样方式（阈值/去抖）与安全隔离需与设备方确认 |
| 9 | 4G 网关连通性与带宽 | **待现场确认** | E870-EG01 ×2 的网络/APN、心跳与断线重连；带宽需覆盖事件与日志 |
| 10 | 采集箱供电与防护 | **待现场确认** | 24V 供电稳定性、UPS 需求、防护等级与散热 |

**需要项目负责人决策**
- 第 8 点门位信号是否纳入本期（影响点位与箱体容量）。
- 焊弧信号采用「模拟量阈值」还是「焊机 IO 干接点」（影响 I/O 模块选型与判定口径）。
- 是否接受「单实例 + 进程内限流」的部署基线（否则需引入共享计数器）。

---

## 4. 下一阶段最小可执行路线（未启动，仅依据）

1. **PostgreSQL 新业务回归**：把 `w2session`/`w2server`/`s24` 跑在 PG 上（隔离 schema），补 019/020 表的会话与一次性 bootstrap 端到端。
2. **办公室服务器测试部署**：PG16 + API（`PORT=8090`）+ nginx 托管 `dist/` + HTTPS + `Secure` Cookie + `FORGEPULSE_ALLOWED_ORIGINS`。
3. **采集箱与网关联调**：远程 I/O → 网关 → `POST /api/v1/ingest`，核对点位映射与幂等。
4. **压力机/焊机真实信号验证**：逐点核对电平与去抖，验证阶段时间与周期准确性。
5. **实际生产数据与 OEE 可计算性**：班次、理想节拍、质量、运行状态事实齐备 → READY 可复现。
6. **工厂业务验收**：以现场真实班次跑通「周期确认 → 正式产量 → OEE → Replay」。

**外部阻碍（会直接影响下一阶段）**
- 现场电气资料（原理图/IO 清单）与设备厂家对焊弧信号的说明缺失 → 点位映射无法定稿。
- 网络与网关（APN/固定 IP/防火墙）未确认 → 远程接入与 HTTPS 证书部署无法完成。
- 业务侧对「门位信号」「焊弧判定口径」的决策未定 → 点位规划与 OEE 口径无法冻结。
