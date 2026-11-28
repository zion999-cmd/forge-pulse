# 项目状态 · ForgePulse / 宇翔钢圈厂采集 POC

- 最后更新：2026-11-28
- 更新者：Pi
- 依据：`docs/proposals/P000.md`、`docs/proposals/P001.md` 与仓库内实测
- 仓库：`git@github.com:zion999-cmd/forge-pulse.git` · 分支 `main` · HEAD `e4ad7f5`（Public ⚠️）

---

## 1. 阶段总览

| 阶段 | 名称 | 状态 | 证据 |
| --- | --- | --- | --- |
| P000 | 工程仓库与交付基线 | **已完成（基线成立）**，3 项待用户决策 | `docs/handoffs/P000.md` |
| P001 | Dashboard 工厂演示版 | **Pi 报告完成 → 已仓库独立复核（77/77）**，功能冻结 | `docs/handoffs/P001.md`、`docs/acceptance-report.md` |
| P002 | 采集服务契约 / 持久化 / 接口架构 | **未开始** | — |

> P000 的「P001 待独立核验」已于 2026-11-28 在干净克隆完成，结论见 `docs/handoffs/P001.md` §2。

---

## 2. 当前可运行状态（实测）

| 项 | 状态 |
| --- | --- |
| 构建 `npm run build` | ✅ 通过（`dist` 约 1.0 MB，JS gzip 319 kB） |
| 静态检查 `npm run lint` | ✅ 0 告警 |
| 自动验收 `npm run acceptance` | ✅ **77/77**（2026-11-28T03:09Z） |
| 生产冒烟 `npm run smoke:prod` | ✅ 5 页面 + 演示台 + 0 控制台错误 |
| 干净克隆复现 `npm ci` → build | ✅ 通过 |
| 演示站点 `https://devapi.dpdns.org/` | 只读探测 HTTP 200（未验证与当前 HEAD 一致） |

---

## 3. 已交付范围（P001）

- 五页面 Dashboard：总览 / 压力机详情（三台复用）/ 对焊机详情 / 历史查询与导出 / 采集诊断与点位配置。
- 统一 `EquipmentDataProvider` 契约 + `MockEquipmentProvider` 实现；事件日志为单一真源，状态/周期/统计/时间轴由 `derive.ts` 统一派生。
- 配置驱动的动作识别（有效电平、边沿、到底/回位判定、阈值、去抖、规则版本）。
- 演示场景：正常 / 待机 / Modbus 中断 / 数据异常；手动触发、单设备断线恢复、异常注入、重置；新增 / 重命名 / 删除 / 恢复模拟点位。
- 文档：`README.md`、`docs/modbus-integration.md`（接入清单）、`docs/deployment.md`、`docs/demo-script.md`。

**不包含**：真实 Modbus 采集、PLC 点位核实、数据库、MES / 标准 OEE、产量与合格率。

---

## 4. 已知限制

1. 数据全部来自 Mock Provider；界面已全局标注「演示模式 · 模拟数据」。
2. 历史数据为启动前 60 分钟模拟时间轴，非真实生产日期。
3. 演示配置（新增点位、重命名）仅存内存，刷新即恢复；不写入任何工业模块。
4. 压力机 DI 有效电平 / 边沿 / 到底-回位语义、对焊机其余通道、Modbus 寄存器映射**待现场核实**，规则版本 `*-v0.1-demo`、`verified: false`。
5. 未建立 CI（lint + build + smoke）。

---

## 5. 待用户决策（阻塞项）

| # | 事项 | 现状 | 建议 |
| --- | --- | --- | --- |
| 1 | 仓库可见性 | **Public**，P000 建议 Private | 转 Private；注意已有提交已公开过，视客户信息敏感度决定是否重写历史 |
| 2 | 旧 HTML 原型（`README.txt` / `dashboard/` / `dashboard.zip`） | 已被误删且不可恢复（从未入库） | 若你处有副本，放回 `docs/archive/legacy-prototype/` 归档 |
| 3 | P001 文档路径与勾选 | 提案中为旧路径、清单标“自报” | 确认后我按 `handoffs/P000.md` §4 更新提案 |

---

## 6. 下一步（P002 建议范围）

1. 现场核实：DI 有效电平、触发边沿、“到底/回位”语义、对焊机通道清单、Modbus 模块型号与寄存器映射、Unit ID、轮询周期。
2. 采集服务契约定稿：基于 `docs/modbus-integration.md` 落地 `EquipmentConfig / EquipmentEvent / CycleRecord` 的 REST + WebSocket 契约与时区/时钟约定。
3. 持久化与断线语义：事件表/时序库选型，断线期间的质量标记与跨断线周期的处理策略。
4. 实现 `LiveEquipmentProvider` 并通过 `VITE_DATA_SOURCE=live` 切换，页面零改动。
5. 工程治理：GitHub Actions（lint + build + smoke）、`docs/architecture/`、可选 `apps/` + `services/` monorepo 化（仅在确有必要时）。

---

## 7. 文档索引

| 文件 | 内容 |
| --- | --- |
| `docs/proposals/P000.md` | 工程基线提案（用户撰写） |
| `docs/proposals/P001.md` | Dashboard 追溯归档（用户撰写） |
| `docs/handoffs/P000.md` | 基线执行证据、环境实测、路径对照、风险 |
| `docs/handoffs/P001.md` | 仓库内独立复核逐条对照 |
| `docs/acceptance-report.md` | 77 项自动验收明细（脚本生成） |
| `docs/modbus-integration.md` | 后续接入 Modbus 采集服务接口清单 |
| `docs/deployment.md` | 部署（nginx + `scripts/deploy.sh`） |
| `docs/demo-script.md` | 工厂演示脚本 |
| `docs/screenshots/` | 开发 / 生产构建截图 |
