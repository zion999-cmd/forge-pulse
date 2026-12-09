# Copilot 真实模型接入（P016）

**状态：** 接入能力已实现；本地受控 OpenAI 兼容 stub 契约验证 `verify:p016.model` **7/7**；
**真实外部模型端到端：已验证（DeepSeek，经火山方舟编码端点，凭据由本机 Pi 配置提供）**。
未购买任何新的付费服务。

## 1. 架构（复用既有实现，无新增 Agent 框架）

```
用户提问 → 服务端发现该主体可用的只读能力（Registry × B3 授权）
        → 模型（OpenAI 兼容 /chat/completions）产出**计划**：{"explanation", "toolCalls":[{capabilityId,payload}]}
        → 严格结构 + 白名单校验（parsePlan / validatePlanCalls）
        → CapabilityGateway.invoke()（执行时再鉴权）→ 真实业务结果
        → 答案只由 Gateway 的 data/readiness/reasonCodes 组成；模型文本仅作为"计划意图"
```

模型**不能**执行 SQL、不能写业务事实、不能扩展可用能力集合、不能绕过 B3 授权或 B4 审计。

## 2. 服务端配置（仅服务端环境变量，绝不进入前端/日志）

| 变量 | 说明 |
| --- | --- |
| `COPILOT_ENABLED` | `1` 才启用；未设置 = 关闭（返回 `COPILOT_NOT_CONFIGURED`） |
| `COPILOT_BASE_URL` | OpenAI 兼容服务根地址，例如 `https://api.example.com/v1`（代码追加 `/chat/completions`） |
| `COPILOT_MODEL` | 模型名 |
| `COPILOT_API_KEY` | 服务端密钥（Bearer） |
| `COPILOT_TIMEOUT_MS` | 默认 20000 |
| `COPILOT_MAX_TOOL_CALLS` | 默认 3，上限 5 |

四项缺任一 → `copilotReady()=false` → 明确返回未配置，**不伪造回答**（也不会偷偷回落成"零次调用"）。

本地示例（写入 `.env.local`，该文件已 gitignore）：

```bash
COPILOT_ENABLED=1
COPILOT_BASE_URL=http://127.0.0.1:8000/v1     # 任意 OpenAI 兼容服务
COPILOT_MODEL=<模型名>
COPILOT_API_KEY=<服务端密钥>
```

## 3. 请求 / 响应契约（已用本地 stub 逐项断言）

请求：`POST {BASE_URL}/chat/completions`，`Authorization: Bearer <key>`，body：
`{ model, temperature: 0, messages: [{role:'system'…}, {role:'user', content: 可用能力列表 + 用户问题}] }`

响应：`{ choices: [{ message: { content: "<JSON 计划字符串>" } }] }`

错误语义（服务端稳定错误码，前端按码展示，不伪装成功）：

| 情况 | 码 |
| --- | --- |
| 未配置 / 缺项 | `COPILOT_NOT_CONFIGURED` |
| 模型非 2xx | `COPILOT_MODEL_ERROR` |
| 超时 | `COPILOT_TIMEOUT` |
| 计划非 JSON / 缺字段 / 超上限 / 重复能力 | `COPILOT_PLAN_INVALID` |
| 计划引用了不可发现或非只读能力 | `COPILOT_TOOL_NOT_ALLOWED` |

## 4. 已支持的只读业务查询

设备当前状态、历史工艺周期、采集诊断解释、OEE 评价与解释（均经 Gateway 的只读能力）。
`readiness != READY` 时答案明确写"数据不足，不给出结论"，不给确定性生产结论。

## 5. 真实模型端到端结果（2026-12-09）

运行方式：`COPILOT_ENABLED=1 COPILOT_BASE_URL=<openai 兼容根地址> COPILOT_MODEL=deepseek-v4.1-flash
COPILOT_API_KEY=<服务端密钥> npm run start:chain`，管理员 Cookie 会话直接调用
`POST /api/v1/business/copilot/ask`。

| 问题 | HTTP | 实际执行的能力 | 结果语义 |
| --- | --- | --- | --- |
| `press01 现在是什么状态？` | 200 | `forgepulse.equipment.status.get` | 窗口内无已确认 `operating.state` 事实 → `readiness=INSUFFICIENT_DATA`，答案明确"数据不足，不给出结论" |
| `press01 最近一次的 OEE 是多少？为什么？` | 200 | `forgepulse.diagnostics.explain` + `equipment.status.get`（14.4s） | 诊断查询成功 + 状态数据不足；**未调用 OEE 能力**（模型选择了诊断/状态两条路径） |
| 只读账号（press01 作用域）问 `press02 现在是什么状态？` | 200 | 无（模型按作用域拒绝） | 答案说明该设备不在可用作用域、不返回推测结论，也未以空结果冒充"无状态" |

其它已核实：API 日志中检索密钥字符串 **0 命中**；`/chat/completions` 的 `Authorization: Bearer` 由服务端注入。

本轮据此做了三处产品级修正（不改授权与计算语义）：
1. 提示中注入**真实输入 Schema**（字段名/类型/必填，时间为 epoch 毫秒整数），消除模型臆造 `deviceId`/字符串时间导致的 `COPILOT_PLAN_INVALID`；
2. 提示中注入**服务端 nowMs** 与默认窗口 `[nowMs-1h, nowMs)`，避免模型凭空生成时间；
3. 默认模型超时 20s → **45s**（推理型模型在多能力判断时可能超出 20s，可通过 `COPILOT_TIMEOUT_MS` 覆盖）。

## 6. 验证现状

| 项 | 结果 |
| --- | --- |
| `verify:p016.model`（本地 OpenAI 兼容 stub） | **7/7**：请求/响应契约、未配置、模型 4xx/5xx、计划非法与越权、超时、密钥不泄漏 |
| `verify:copilot.contract` / `verify:copilot.chain` / `verify:copilot.ui` | 见 `docs/status.md`（29/29、6/6、3/3，含撤权竞态与拒绝审计） |
| 真实外部模型端到端 | **已执行**（见 §5；问题→能力→真实数据/`readiness` 语义；密钥未落日志） |

## 7. 复现真实联调（需要服务端凭据）

1. 在 `.env.local` 配置上面四个变量（密钥只放服务端），`npm run start:chain`；
2. `ACCEPT_CONFIRM=isolated-test ACCEPT_ADMIN_SUBJECT=… ACCEPT_ADMIN_PASSWORD=… npm run verify:copilot.contract`；
3. 浏览器登录 → 右上角 Copilot → 提问"press01 现在什么状态/最近一次 OEE 是多少"，确认答案由 Gateway 数据组成；
4. 记录：模型名、返回码、耗时、答案摘要（**不要**记录密钥或完整响应头）。

当前限制：本机模型为火山方舟**编码计划**端点，模型名 `deepseek-v4.1-flash`；换用其它 OpenAI 兼容服务只需改三个环境变量。
OEE 类问题当前模型倾向选择"诊断 + 状态"而非 `oee.evaluate`，属提示层面的可改进项（未影响数据真实性）。
