# 工厂演示（Demo）说明

## 启动

```bash
npm run demo            # 模拟从站 + Collector + API + 页面；默认 API 8190 / UI 5273
npm run demo -- --fresh # 清空受控演示库后完整重建（仅删除 .data/demo/ 内文件）
```

打开 http://127.0.0.1:5273 —— 顶部导航为**设备总览 / 设备详情 / 历史分析 / OEE 看板 / 采集诊断**，
无需手工登录（演示自动会话，仅在隔离演示环境 + 回环地址 + 非生产跑通，正式部署会被拒绝）。

## 启动顺序（为什么这样排）

模拟从站 → API（工艺派生白名单 press01–03）→ **配置草稿/独立审批/生效/工艺快照（逐台）**
→ Collector（真实 Modbus TCP 轮询）→ **演示业务数据种子** → Dashboard → 就绪判定。

配置与快照必须先于采集事件产生；演示业务数据必须基于 Collector 产生的真实事件派生，
否则周期证据不完整（P009 会如实给出 lifecycle=incomplete / PROCESS_CYCLE_MISSING_ACTION）。

## 演示业务假设（全部为模拟数据，未经现场验证）

| 项 | 取值 | 说明 |
| --- | --- | --- |
| 设备 | press01 / press02 / press03 / welder01 | 四台设备、七个信号点（压力机各 2 点，焊机 1 点弧信号） |
| 工艺契约 | 仅三台压力机 | 依据 `pressTwoSignals` 样例 Profile；焊机无周期契约，**不套用压力机规则** |
| 标准节拍 | 实测周期中位数（约 1400ms） | 由已派生候选的起止时长中位数算出，不写死 |
| 业务窗口 | 首个可信候选开始 → 末个结束 | 即"实际生产区间"，不是固定班次也不是单个候选的秒级区间 |
| 计划产量 | = 已确认正式产量（当前 20 件） | `production.context` 事实，与 `production.count` 同口径 |
| 质量 | 良品 19 / 报废 1 / 返工 0 / 总 20 | `quality.count` 事实，**总数与正式产量一致**（按 3%/1% 比例示意报废与返工） |
| 运行状态 | RUNNING（人工确认） | `operating.state` 事实；不得由在线/心跳推断 |

## 数据来源与可追溯性

看板数值全部由正式公式计算（`/api/v1/business/oee-evaluations`），
每张卡片显示**真实评价窗口（到毫秒与时长）与评价时间**；历史趋势只使用实际持久化的评价条目。
无法计算的设备显示"数据不足 + 具体原因"（例如焊机无周期工艺契约）。

评价依据链（实测 press01）：
- 每台 4 个指标行（availability/performance/quality/oee），各自有 `evaluation_key` / `evaluation_id`，
  **同一批次的判定依据 = 相同窗口 + 相同 revision + 相同 `fact_set_digest`**（实测均为 `da9aebe6…`）；
- `metric_evaluation_evidence` 记录参与计算的事实（11 条）与角色（adopted/consulted）；
- 事实 → 修订链（`root_fact_id`）→ 提交主体 `acct:demo-recorder` / 确认主体 `acct:demo-confirmer`；
- 周期确认审计写 `config_audit`（actor=确认主体，scope=设备）。

## 重启复用前的依据核对

复用已有评价前会核对：四项指标是否同批次（窗口+revision+fact_set_digest）、
证据事实在修订链上是否仍为 CONFIRMED、工艺快照是否变化。
快照 `content_digest` 含发布时刻，演示环境重新发布会变化（工艺计划未变），
因此该差异会**如实记录**在复用说明中，而事实/窗口/证据不一致则判 `FAILED` 并拒绝跳过。

## 幂等与重建

- 凭据：每主体最多 1 个有效 Bearer，重启时旧凭据被吊销；令牌文件 0600 且用完即删。
- 配置：已存在生效配置且**逐台**快照齐全 → `ALREADY_APPLIED`，不覆盖。
- 映射/策略：以库内内容比对，一致则复用；不一致 → `FAILED`（版本不可变）。
- 产量/评价：已计入的候选不重复计数；设备已有正式评价 → `ALREADY_APPLIED`，不新增修订。
- `--fresh`：先通过路径隔离校验再清理，可完整重建。

## 结果状态

`SUCCESS` / `ALREADY_APPLIED` / `UNSUPPORTED`（设备不支持该工艺能力）/ `FAILED`（流程失败，
初始化以非零退出码结束，演示启动会明确失败，不会"打印日志后宣称就绪"）。
