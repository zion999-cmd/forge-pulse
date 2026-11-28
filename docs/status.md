# 项目状态 · ForgePulse / 宇翔钢圈厂采集 POC

- 最后更新：2026-11-28
- 更新者：Pi
- 依据：`docs/proposals/P000.md`、`docs/proposals/P001.md` 与仓库内实测
- 仓库：`git@github.com:zion999-cmd/forge-pulse.git` · 分支 `main`（Public ⚠️）

---

## 1. 阶段总览

| 阶段 | 名称 | 状态 | 证据 |
| --- | --- | --- | --- |
| P000 | 工程仓库与交付基线 | **已完成（基线成立）**，3 项待用户决策 | `docs/handoffs/P000.md` |
| P001 | Dashboard 工厂演示版 | **已完成并独立复核（77/77）**，功能冻结 | `docs/handoffs/P001.md`、`docs/acceptance-report.md`、`docs/proposals/P001.md` §5 |
| P002 | 事件契约 / 持久化模型 / 后端架构定型 | **提案已收到，待执行**（`docs/proposals/P002.md`） | 本文 §8 评审意见 |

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

## 5. 已决策事项（2026-11-28，用户确认）

| # | 事项 | 决策 | 影响 / 后续动作 |
| --- | --- | --- | --- |
| 1 | 仓库可见性 | **保持 Public**（用户：无需私有） | P000 §2 的 Private 建议撤销；已确认无密钥/凭据入库；客户名与内部文档随仓库公开，属已知取舍 |
| 2 | 旧 HTML 原型（`README.txt` / `dashboard/` / `dashboard.zip`） | **确认弃用，不归档**（用户：老版本无用） | P000 §4 的删除限制解除；`docs/handoffs/P000.md` §7-② 记为已结案，无待办 |
| 3 | P001 提案路径与勾选 | **按实际情况修订** | `docs/proposals/P001.md` §4 已更新为新目录路径与实测证据，§5 清单已勾选并补“仓库与提交”表 |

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
| `docs/proposals/P002.md` | 事件契约 / 持久化 / 后端架构提案（用户撰写；原文件名 `P003.md`，已按提案 §12 更名） |
| `docs/handoffs/P000.md` | 基线执行证据、环境实测、路径对照、风险 |
| `docs/handoffs/P001.md` | 仓库内独立复核逐条对照 |
| `docs/acceptance-report.md` | 77 项自动验收明细（脚本生成） |
| `docs/modbus-integration.md` | 后续接入 Modbus 采集服务接口清单 |
| `docs/deployment.md` | 部署（nginx + `scripts/deploy.sh`） |
| `docs/demo-script.md` | 工厂演示脚本 |
| `docs/screenshots/` | 开发 / 生产构建截图 |

---

## 9. 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-11-28 | 建立仓库基线并纳管 P001；P002 提案评审；用户确认仓库保持 Public、旧原型弃用；P001 提案按实际复核结果修订 |

---

## 8. P002 提案评审（查阅结论，未开始执行）

> 评审对象：`docs/proposals/P002.md`（原文件名为 `P003.md`，正文自述 `YUXIANG-P002`，已更名为 `P002.md` 以符合其 §12 的文档约定，并避免与 §11 的 P003 阶段冲突）。

### 8.1 与当前仓库的一致性

| 提案假设 | 实际情况 | 处理建议 |
| --- | --- | --- |
| §2 关键文件 `src/providers/MockEquipmentDataProvider.ts` | 已更名为 `src/providers/MockEquipmentProvider.ts` | 执行 P002 时以 `docs/handoffs/P000.md` §4 对照表为准 |
| §2 `src/models/types.ts` 内含 `EquipmentDataProvider` | 契约已抽出到 `src/providers/EquipmentDataProvider.ts` | 同上 |
| §2 「77 项自动化验收通过」 | 已在干净克隆独立复核，结论成立（`docs/handoffs/P001.md`） | 无须重新核对 |
| §7 数据库 PostgreSQL | 当前无任何持久化，事件全在内存（上限 24k） | P002 属新增，符合预期 |

### 8.2 路线 A/B 的前置证据（供 P002 §4 决策）

实测结论：**规则与派生层已具备后端复用条件**，无框架与 IO 依赖。

- `src/models/rules.ts`、`src/models/query.ts`：仅 import 类型，零运行时依赖。
- `src/models/derive.ts`：仅 import `./rules` 与 `../services/format`（纯格式化函数）。
- `src/models/*`、`src/services/format.ts` **无** `Date.now()` / `Math.random()` / `fetch` / `window` / `document` / `localStorage`；时间一律由 `now` 参数注入 → 同一事件序列可复算（满足 §10「重复计算得到相同结果」）。
- 未使用 React / DOM / ECharts，可直接被 Node 服务复用（无需重写规则实现）。

由此路线 A（Python 采集 + TS 业务服务复用现有规则）在不重写已验证代码这一点上**证据更强**；若选路线 B，必须同时给出“规则规格单一权威归属”方案与等价性测试，否则违反 §4「保持单一计算口径」。

### 8.3 已识别的契约缺口（P002 需补齐，当前代码尚无）

1. **事件唯一标识不具备幂等语义**：Mock 事件 ID 形如 `sig-<base36 时间>-<自增序号>`（`MockEquipmentProvider.nextId`），重启或重放会变化；§5 要求的稳定 ID 与去重键（如 `equipmentId + pointId + ts + edge + 采集批次`）需在契约层定义。
2. **缺少「数据缺口」一等对象**：现只有 `DataQuality(good/uncertain/bad)` 与 `CommStatus`，§5/§9 要求的 gap（断线区间、持久化失败区间）无字段承载。
3. **观测时间 vs 事件发生时间未分离**：现仅有单一 `ts`，§5 要求区分设备时间与接收时间（Modbus 无硬件时间戳场景）。
4. **周期 ID 由派生层自增生成**（`${equipmentId}-C${seq}`），跨重算不稳定，P002 需定义可复算的确定性 ID 或对账策略。
5. **测试设施单一**：当前只有 Playwright E2E（77 项）+ 生产冒烟，无单元测试框架；§10 的「最小持久化验证 / 幂等 / 重启一致性」建议引入 vitest 与服务端测试夹具，而不是继续堆 E2E。

### 8.4 风险提示

- 提案 §9 要求「禁止虚构事件填补断线」——当前 Mock 与派生层已满足，但真实采集侧必须在 P003 用同一口径实现，否则前端质量标记会失真。
- 提案 §3「保护 P001 成果」——P002 应只新增 `services/`、`docs/architecture/` 等，不改动 `src/pages/**` 与 `src/models/**` 的既有行为；如需改，须以等价测试锁定后提交。
- 仓库当前为 **Public**，P002 将引入数据库 Schema 与后端架构文档，建议先完成 §5 的可见性决策再开工。
