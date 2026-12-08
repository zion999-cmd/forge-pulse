# ForgePulse · 宇翔设备运行数据采集系统

> **长期产品定位与跨 Session 接续入口：** [产品总纲](docs/product/product-charter.md)。ForgePulse 是模块化工业运行智能分析平台，OEE 是首个分析引擎；以下为**当前实现与运行说明**，不能替代长期产品目标。

> 正式产品：**七工作区 + 设备详情 + AI Copilot（只读）**，一套 UI / 一套 API / 一套认证（Cookie Session + RBAC）。
> 采集协议为**真实 Modbus TCP**；当前输入为**软件模拟从站**（可用 `npm run sim` 启动），界面固定标注
> 「数据库来源 / 采集输入来源 / 现场验证状态」三件事，**不会**把模拟输入说成现场 PLC，也不会把正式 API 数据说成演示数据。

## 1. 快速开始（正式产品，本机）

环境要求：Node.js ≥ 20（本仓库在 `v22.23.2` 验证）。

```bash
npm ci
npm run start            # API（默认 127.0.0.1:8104）+ Web（默认 127.0.0.1:5279）
npm run status           # 进程 / 端口 / 健康 / 数据源（PostgreSQL 或 SQLite 本地开发库）
npm run stop
```

首次使用需要初始化账号（正式身份服务，口令自定、不要提交）：

```bash
DATABASE_URL=postgres://<user>:<pass>@<host>:5432/<db> \
SEED_ADMIN_SUBJECT=acct:admin SEED_ADMIN_PASSWORD='<≥12 位强口令>' \
SEED_ADMIN_EQUIPMENT=press01,press02,press03,welder01 \
npx tsx deploy/scripts/seed-admin.ts
```

- **必须连接 PostgreSQL**（ADR：PostgreSQL 单数据库架构决策，SQLite 已移除）：在 `.env.local` 写入
  `DATABASE_URL=postgres://<user>:<pass>@<host>:5432/<db>`（该文件已 gitignore）；未配置时 `npm run start` 与 API 都会明确拒绝启动。
- UI 与 API 的地址在启动时注入（`dist/fp-runtime.json` + `index.html` 内联），端口变更后无需手工改构建产物。

**本地完整采集链路（模拟从站 + Collector + API + UI）**：

```bash
npm run start:chain           # 一次启动四段（推荐）
npm run start -- --with-sim   # 等价写法（npm 需要 `--` 分隔；`npm run start --with-sim` 亦已兼容）
npm run status                # api / ui / sim / collector 状态 + 数据源
npm run stop                  # 全停（也可 `npm run stop -- sim`）
```

> 只跑 `npm run start`（不带 `--with-sim`）时**只启动 API 与 UI**：模拟从站与 Collector 不会自动启动，
> `npm run status` 会显示它们"未运行"——这是正式环境的安全默认，不是故障。

Collector 配置由 `scripts/gen-collector-local.mjs` **从正式配置包派生**（设备/unitId/点位/寄存器一致，仅 host/port
指向模拟从站），避免联调参数与正式配置各写一套。正式环境不加 `--with-sim`，模拟器不会自动启动。
核对与联调证据见 `docs/product/runtime-chain-consistency.md`。

## 2. 正式工作区（唯一导航）

| 工作区 | 路由 | 说明 |
| --- | --- | --- |
| 运行总览 | `/overview` | 采集在线、关键计数、事件/周期统计、最近一次正式 OEE（只读） |
| 设备与采集 | `/equipment` | 设备清单与设备视图；采集诊断在 `/equipment/diagnostics` |
| 工艺与分析 | `/analysis` | 事件/周期历史查询 + 正式 OEE 评价与 Replay |
| 生产业务 | `/production` | 事实录入/确认、周期确认（正式产量唯一入口）、OEE 面板 |
| 配置与治理 | `/governance` | 配置草稿/校验/审批/生效/**回滚**与运行配置状态 |
| 系统集成 | `/integrations` | 外部来源健康与导入收据（只读） |
| AI Copilot | `/copilot` | 自然语言（只读）+ 受控 Gateway 调用；工程细节折叠在「高级」 |

设备详情统一走 `/equipment/:id`（压力机 / 对焊机 / 未归类设备），不再有 `/press/*`、`/welder/*`、`/history`、
`/diagnostics`、`/config` 等旧入口，也没有「迁移说明」页。

## 3. 配置来源与运行边界（无演示分支）

API 启动时只有三种配置来源，**没有** `FORGEPULSE_DEMO` 之类的旁路开关：

| 来源 | 条件 | 行为 |
| --- | --- | --- |
| 数据库生效版本 | `config_version`（kind=plant, status=active）存在且已生效 | 按既有启动恢复流程加载；到期计划/回滚机制不变 |
| 显式配置包 | 设置 `PLANT_CONFIG=<正式配置包>` | 按正式配置包契约严格校验后加载（失败即退出） |
| 内置起始配置 | 仅 **SQLite 本地开发库**且上面两者都不存在 | 加载内置起始配置，运行来源标记 `BUILTIN` / 审批 `UNSIGNED`，日志明确提示"不适用于正式库" |

**PostgreSQL 上两者都不存在时拒绝启动**，且不会写入任何预设设备（`npm run verify:startup` 覆盖该场景）。

数据源边界：`MockEquipmentProvider` 只作为开发/测试替身，**生产构建恒为正式 API（live）**——
即使构建时误传 `VITE_DATA_SOURCE=mock` 也不会切到 Mock 业务界面；需要 Mock 时用 `npm run dev:mock`（仅 dev）。
Mock 不经过正式 Cookie 会话与 RBAC，不得作为业务结果。

## 4. 其它常用命令

```bash
npm run sim          # 软件 Modbus TCP 从站（开发/联调输入）
npm run collector    # 正式采集端（轮询 → HTTP ingest）
npm run dev          # 仅前端（Vite；数据仍来自正式 API）
npm run build        # 生产构建（tsc -b + vite build）
## 5. 部署（单实例，Docker + Nginx + PostgreSQL）

```bash
cd deploy && cp .env.example .env    # 填 POSTGRES_PASSWORD / INGEST_TOKEN / PUBLIC_ORIGIN
./scripts/up.sh
API_CID="$(source scripts/lib.sh && require_running api)"
docker exec -e SEED_ADMIN_SUBJECT=acct:admin -e SEED_ADMIN_PASSWORD='<强口令>' \
  -e SEED_ADMIN_EQUIPMENT='press01,press02,press03,welder01' \
  "$API_CID" npx tsx deploy/scripts/seed-admin.ts
```

细节见 `docs/deployment-single-node.md`（含备份/恢复、健康检查、故障排查）。

## 6. 文档索引

| 文档 | 内容 |
| --- | --- |
| `docs/product/product-charter.md` | **长期产品总纲：定位、架构、Copilot、权限边界、分析模块及交接原则** |
| `docs/product/operations-manual.md` | 正式用户操作手册（登录、七工作区、OEE、配置回滚、Copilot、故障处理） |
| `docs/product/product-charter.md` | **产品总纲**（长期方向与架构原则；新增 Proposal/接续前先读） |
| `docs/product/ai-copilot-local-poc.md` | Copilot 使用与限制（含 `NOT VERIFIED` 项） |
| `docs/proposals/P013.md` / `docs/architecture/P013_copilot_and_analysis.md` | P013：全局助手与分析平台入口（已批准范围 + 待批准设计） |
| `docs/deployment-single-node.md` | 单实例部署与运维 |
| `docs/delivery/` | 第三方许可证清单、软著准备材料 |
| `docs/product/runtime-chain-consistency.md` | 运行链路一致性核对与联合验证（模拟从站 → Collector → API → UI） |
| `docs/status.md` | 项目状态（顶部为当前状态，下面是历史记录） |
| `docs/screenshots/ui-final/` | 本轮最终 UI 取证（manifest + observations） |

历史阶段文档（`docs/proposals/`、`docs/architecture/P0xx_*`、`docs/handoffs/`）仅作追溯，不代表现行架构。
