# 本地 AI Copilot PoC（可选、默认关闭）

> 状态：**脚手架已交付，真实模型交互 NOT VERIFIED**（本机未配置任何可用模型凭据）。
> 生产启用、供应商选型与费用另行审批。本 PoC 不是 Agent Runtime。

## 1. 边界（不可协商）

- 只允许调用 Registry 中 `effect = READ_ONLY` 的能力，经既有 **Capability Gateway**（鉴权/作用域/审计不绕过）。
- 模型**不能**：访问数据库、执行 Shell/代码、访问任意外部 URL、自行拼装任意 API 请求、写入任何事实。
- 模型输出与其引用的业务数据均为**不可信输入**，不得升级为执行授权；提示词不能改变工具边界。
- 失败即失败：超时/模型异常/无权限时明确报错，不构造"看起来合理"的指标。

## 2. 配置（本机私有，不入库）

```bash
cp deploy/.env.copilot.example deploy/.env.copilot   # 该路径已在 .gitignore
# 填写 COPILOT_ENABLED=1 / COPILOT_MODEL / COPILOT_BASE_URL / COPILOT_API_KEY
```

| 变量 | 说明 |
| --- | --- |
| `COPILOT_ENABLED` | 默认 `0`；关闭时原七工作区与只读能力表单**完全不受影响** |
| `COPILOT_PROVIDER` | 当前仅 `openai-compatible`（`/chat/completions`） |
| `COPILOT_MODEL` / `COPILOT_BASE_URL` / `COPILOT_API_KEY` | 模型服务与凭据（仅服务端读取） |
| `COPILOT_TIMEOUT_MS` | 单次调用超时（默认 20s） |
| `COPILOT_MAX_TOOL_CALLS` | 单次请求最多只读工具调用次数（默认 3，硬上限） |

## 3. 交互形态（设计）

1. 用户在 Copilot 页输入自然语言（如「查看 1 号压力机最近的采集状态」）。
2. 服务端把**可用能力清单（ID/描述/输入 schema）**与用户问题一起送入模型，要求只输出结构化工具调用意图。
3. 服务端校验意图：能力必须存在且 `READ_ONLY`；参数必须通过 schema 校验；随后以**当前登录会话的 actor** 调用 Gateway。
4. 页面同时展示：模型解释（标注"由模型生成"）+ Gateway 返回的真实数据、readiness、reasonCodes、evidenceRefs。

## 4. 验证矩阵（本机结论）

| # | 验收项 | 结果 |
| --- | --- | --- |
| 1 | 本地模型配置有效时完成一次真实自然语言查询 | **NOT VERIFIED**（本机无模型凭据） |
| 2 | Gateway 返回数据与页面展示一致 | 部分可用：`verify:product.w3` W3-6 已证明只读调用与页面展示一致（非模型路径） |
| 3 | 无数据时不捏造 OEE | 已由 W3-8（空数据不出现 READY）与 w2oee O4 覆盖 |
| 4 | 低权限用户无法读取未授权设备 | 已由 W3-7（403 且会话保持）+ `verify:p012.s24` S27 覆盖 |
| 5 | 诱导写入/越权提示词被拒绝 | **NOT VERIFIED**（需真实模型路径；工具白名单为服务端硬约束） |
| 6 | 未配置模型时不影响原工作区 | 已实现（默认 `COPILOT_ENABLED=0`，页面无模型入口时保持能力工作台原行为） |
| 7 | 密钥不出现在 Git/浏览器/日志/截图 | 已核查：`.env.copilot` 被 gitignore；密钥仅服务端环境变量；本轮提交前 `git status`/diff 检查无密钥 |

## 5. 尚未实现（明确）

- 服务端 `/api/v1/copilot/ask` 端点与模型调用实现；
- 工具调用意图的严格 JSON Schema 校验与重试上限；
- 模型响应脱敏（当前设计上不回传原始请求/认证头）。

> 上述 3 项为**正式启用前的必修项**；本阶段仅交付配置模板、边界说明与验证口径，避免把"能调用模型"误当作已验收。

## 6. 服务端接入实现（本轮，代码完成；真实模型 NOT VERIFIED）

新增 `server/src/copilot/model.ts`（默认关闭、只读、白名单、超时与次数上限）与路由
`POST /api/v1/business/copilot/ask`（Cookie 会话 + RBAC）：

- 配置：`COPILOT_ENABLED` / `COPILOT_BASE_URL` / `COPILOT_MODEL` / `COPILOT_API_KEY` / `COPILOT_TIMEOUT_MS` / `COPILOT_MAX_TOOL_CALLS`（缺任一项 → `503 COPILOT_NOT_CONFIGURED`，不伪造回答）；
- 白名单：只取业务能力清单中 `mutation === false` 的只读能力；模型输出中越界能力 → `COPILOT_TOOL_NOT_ALLOWED`（403）；
- 仅返回「解释 + 计划中的能力调用」，**不由模型执行写操作**，也不返回任何密钥/连接串；
- 未登录 → 401；计划非法 → `COPILOT_PLAN_INVALID`；超时 → `COPILOT_TIMEOUT`；模型失败 → `COPILOT_MODEL_ERROR`。

契约专项 `scripts/verify-copilot-contract.mjs`（`ACCEPT_CONFIRM=isolated-test` 门禁）：**3/3 PASS**

```
PASS | N2 | 未登录 → 401
PASS | N1 | 未配置模型 → 503 COPILOT_NOT_CONFIGURED
PASS | N4 | 可用能力 4 项（只读 4 项）
```

**真实模型端到端：NOT VERIFIED**（无凭据）。所需外部条件：`COPILOT_BASE_URL`、`COPILOT_MODEL`、`COPILOT_API_KEY`。
