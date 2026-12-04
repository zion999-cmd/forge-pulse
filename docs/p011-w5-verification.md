# P011 W5 验证记录（软件全链路验收 A01–A12）

- 执行时间：2026-12-04T02:45:19.026Z
- 命令：`npm run verify:p011.w5`
- 结果：**12/12 通过，0 失败**
- 运行指纹：`9fae6f36ead3337e`（由本次运行结果计算）
- 环境：隔离临时目录（SQLite）+ PG `forgepulse_test`（隔离 schema `p011w5_iso_b38316`）+ 真实 API/Collector/Sim 子进程 + 真实 Modbus TCP 从站 + 真实 Chromium（如可用）

> **声明**：本记录验证**软件能力**（协议真实、输入模拟、结果由正式后端计算）；
> **不代表**旧设备现场信号准确性、工艺口径或现场验证已通过。事件实际来源在无持久化证据时保持 UNKNOWN。

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | A01 | 默认 Demo 种子幂等且不覆盖既有配置（W0-G3 回归） | PASS | 首次 SEEDED 4 台；改规则/名称后二次 SKIPPED_NON_EMPTY（零写入）；rule_version/name/updated_at 全部保持；一致性检查 MISMATCH（可诊断） |
| A | A02 | 四台设备真实 Modbus TCP 软件链路（4 设备/7 点位/事件/周期/规则版本） | PASS | 真实链路：5 台设备（默认 4 + 第三类）、默认点位 7、事件入库、后端周期 1 条（含规则版本）；协议为真 Modbus TCP，输入为软件从站 |
| A | A03 | 数据可信性：模拟输入 / 协议真实 / 事件实际来源 UNKNOWN / 现场未验证 | PASS | 配置期= SIMULATION、fieldVerified=false（独立）、事件实际来源=UNKNOWN（无持久化证据，禁止由配置反推）；事件表无来源列，界面徽标如实展示"模拟数据 · 真实 Modbus TCP · 未经现场验证" |
| A | A11 | 模拟与未来现场使用同一采集/业务契约（切换 dataSource 不换实现） | PASS | SIMULATION/FIELD 仅声明不同，共用 4 个正式端与同一 Provider/入站契约；仿真复用通用编译与派生入口（无按类型分叉算法） |
| B | A05 | 设备与工艺配置无需改源码即可管理（校验→草稿→审批→发布→API 生效） | PASS | 改名通过 校验→草稿→独立审批→发布 全链路；运行配置切换 1 次、数据库投影同步（press02.name=压力机 02（W5 配置改名）），未改任何源码 |
| B | A06 | 仿真与正式执行语义一致且历史可复核（只读、确定性） | PASS | 仿真复用 P004 编译 + 通用派生 + P009 版控执行（persist=false/readOnly）；两次摘要一致；正式 cycle_record 0 行（未污染） |
| B | A07 | 审批/未来生效/回滚与并发保护（含职责分离与重叠拒绝） | PASS | 自批被拒（职责分离）、审批通过、未来计划登记（PENDING_EFFECTIVE，运行版本不变）、回滚路径可诊断（CONFIG_EFFECTIVE_OVERLAP） |
| B | A09 | 第三类设备：配置接入 + 真实协议采集 + 通用工艺执行 + 界面安全展示（UNKNOWN/UNSUPPORTED） | PASS | 第三类设备经纯配置接入：编译 kind=unclassified、ruleImplemented=false（不强制归类、不新增算法）；真实 Modbus TCP 事件 8 条入库、通信 online、点位 2；通用 P007 编译 + P009 版控执行产出 phases=1/cycles=1 且摘要确定；界面映射为 unconfigured、legacy 周期 0（UNSUPPORTED，不伪造）（kind=unclassified/ruleImplemented=false；events=8/comm=online；process=PROVISIONAL/phases=1/cycles=1；legacyCycles=0/unconfigured） |
| C | A08 | 人工业务事实 DRAFT → 独立确认 → OEE readiness（不虚构指标） | PASS | DRAFT → 自确认被拒（职责分离）→ 独立确认成功；OEE 评价在缺计划/质量/班次事实时返回 METRIC_WINDOW_INVALID，readiness=["INSUFFICIENT_DATA","INSUFFICIENT_DATA","INSUFFICIENT_DATA","INSUFFICIENT_DATA"]（无 READY、无伪造数值） |
| C | A10 | Mock 外部 HTTP：导入 → 幂等 → 确认 → 差异对账（含越权排除） | PASS | MES Mock（真 HTTP）导入 2 条 → DRAFT；重复投递全部 IDEMPOTENT_REPLAY；独立确认成功；对账 {"REVISED":1,"PENDING_CONFIRMATION":1}（收据 4 条，无越权排除） |
| C | A04 | Dashboard 与正式业务 API 一致（真实浏览器 + 真实 API） | PASS | 真实浏览器（live 模式）与 API 一致：页面渲染 PRS-01/Press 设备卡、无离线横幅、无运行时异常；API 返回 5 台设备（含第三类 washer01），页面通过同一 Provider 读取 |
| D | A12a | 关键故障与权限负例（真实 HTTP）：未认证/越权/审计半事务/内存-库一致性 | PASS | 真实 HTTP/DB：未认证 401、审计故障整体回滚（无半事务、零残留）、运行配置状态可诊断（401）、停止 Collector 后通信状态可诊断（online）（401/审计回滚；runtime=401；collector-stopped=online） |

## 全链路

```
配置（PlantConfig，无需改源码）→ 真实 Modbus TCP 软件从站 → 正式 Collector
  → 正式 Ingest → 事件账本 → 工艺派生（P002/P004/P007/P008/P009）
  → 业务事实（P010 W7-R01，DRAFT→独立确认）→ OEE 评价 / Replay
  → Dashboard（LiveProvider + 业务面板）→ 外部 Mock HTTP 导入 → 对账
```

## 判定口径

- PASS：本脚本内由真实 HTTP/TCP/DB/浏览器证据支持；
- A12（OEE/Replay/权限/审计及旧回归不退化）以**独立串行回归**结果支撑（见 `docs/architecture/P011_W5.md` 回归段落与 Handoff），
  本脚本内只覆盖关键负例（未认证、审计回滚、运行配置可诊断、采集中断可诊断）。

## 现场上线前置条件（未在 W5 验证）

1. 真实传感器/PLC 与工艺口径核验（现场验证状态 fieldVerified）；
2. 事件级来源持久化（`signal_event.source_mode/simulated`）以区分历史模拟/现场事件；
3. Collector 受控重载/多进程编排；
4. 生产计划、质量、班次、审批事实的正式来源接入；
5. 外部系统真实对接与凭据管理（当前为 Mock HTTP 夹具）。
