# AI Copilot 使用与限制（正式产品）

> 本文只描述**已实现并验证**的能力。真实模型端到端（外部付费模型）为 `NOT VERIFIED`，见第 5 节。

## 1. 它是什么

Copilot 是**正式产品内的只读查询入口**，位于 `Copilot` 工作区顶部（"自然语言查询（只读）"）。

调用链（服务端实现）：

```
用户自然语言
 → 服务端会话认证（Cookie，B3）
 → 权限化能力发现：能力注册表 × 当前主体在每台设备上的授权（RBAC + 设备作用域）
 → 模型生成结构化计划（模型只看到"可见能力 + 可用设备"）
 → 计划严格校验（能力已注册/已发现、参数 Schema、未知字段、类型、必填、设备作用域）
 → Capability Gateway 实际执行（执行时**再次认证与授权**）
 → 正式业务服务（B5/B6）读取业务数据
 → B4 审计（主体/能力/设备/结果/关联标识）
 → 结构化结果返回前端（含 readiness、reasonCodes、auditId）
```

Copilot **不**直接访问数据库、不拼接 SQL、不执行 Shell、不写业务事实、不自动确认产量、不发布策略、不回滚配置。
模型只能从"当前主体可见的只读能力"中选择，并给出参数；服务端不信任模型声明的用户、权限或设备。

## 2. 已注册的只读能力（4 项）

| 能力 ID | 说明 | 权限动作 |
| --- | --- | --- |
| `forgepulse.equipment.status.get` | 设备运行状态（含冲突/不可验证区间与事实证据） | 诊断读取 |
| `forgepulse.process.cycles.query` | 工艺周期（尊重 P009 权威与设备作用域） | 诊断读取 |
| `forgepulse.diagnostics.explain` | 采集诊断解释 | 诊断读取 |
| `forgepulse.oee.evaluate` | OEE 只读评价（不写正式评价记录） | 诊断读取 |

能力注册表即 `server/src/capabilities/registry.ts`；Copilot **不维护第二份清单**。

## 3. 使用方式

1. 用平台账号登录（Cookie 会话）。
2. 打开 `Copilot` 工作区，在"自然语言查询（只读）"输入问题，例如：
   `press01 最近的运行状态怎么样？`、`查一下 press01 昨天 8 点到 10 点的周期`。
3. 结果区显示：
   - **解释**（模型说明打算做什么，不代表业务结果）；
   - **当前可见能力**（含可用设备，用于说明权限边界）；
   - **每条实际执行**：能力 ID、设备、执行/失败、`readiness`、`reasonCodes`、`auditId`、业务数据 JSON。

服务端"能力发现"结果为空时直接返回 403 `COPILOT_NO_CAPABILITY`，不调用模型。

## 4. 错误语义（前端均有对应文案）

| HTTP | businessCode | 含义 |
| --- | --- | --- |
| 401 | `unauthenticated` | 未登录/会话失效 |
| 403 | `COPILOT_NO_CAPABILITY` | 当前主体无任何设备只读授权 |
| 403 | `COPILOT_TOOL_NOT_ALLOWED` | 模型请求了未注册或不可用能力 |
| 400 | `COPILOT_PLAN_INVALID` | 计划结构/参数不合法（未知字段、类型错误、重复调用、超上限） |
| 400 | `COPILOT_SCOPE_FORBIDDEN` | 计划请求了作用域外设备 |
| 503 | `COPILOT_NOT_CONFIGURED` | 模型服务未配置 |
| 502 | `COPILOT_TIMEOUT` / `COPILOT_MODEL_ERROR` | 模型超时或失败 |

"执行失败"（Gateway 拒绝/业务不足）不返回 5xx，而是在 `executions[]` 中 `ok=false` 或 `readiness!='READY'`，附 `code`/`issues`/`reasonCodes`，前端分别渲染。

## 5. 配置与验证状态

服务端环境变量（**只放服务端**，不写入前端、不落日志、不入审计）：

| 变量 | 说明 |
| --- | --- |
| `COPILOT_ENABLED` | `1` 启用 |
| `COPILOT_BASE_URL` | OpenAI 兼容端点，如 `https://host/v1` |
| `COPILOT_MODEL` | 模型名 |
| `COPILOT_API_KEY` | 密钥 |
| `COPILOT_TIMEOUT_MS` | 默认 20000 |
| `COPILOT_MAX_TOOL_CALLS` | 默认 3，上限 5 |

验证状态：

| 项 | 状态 | 证据 |
| --- | --- | --- |
| 受控模型替身 → 真实 Gateway → 真实 PostgreSQL | **PASS** | `npm run verify:copilot.chain`（16/16） |
| 正式 UI 自然语言闭环（Chromium） | **PASS** | `npm run verify:copilot.ui`（5/5），截图 `docs/screenshots/copilot-nl.png` |
| 契约（401/503/能力可发现） | **PASS** | `npm run verify:copilot.contract`（3/3） |
| 真实外部模型端到端 | **NOT VERIFIED** | 需要真实 `COPILOT_BASE_URL/COPILOT_MODEL/COPILOT_API_KEY`，未采购付费服务 |

## 6. 安全边界

- 只读白名单由注册表 `effect === 'READ_ONLY'` 决定，未开放任何 Copilot 写操作；
- 执行时二次授权：即使计划已生成，权限被撤销后 Gateway 也会拒绝（验证 C13）；
- 设备作用域在服务端判定：越权设备既不可发现，也无法执行（C7/C8b）；
- 审计记录真实主体与能力，不记录模型密钥（C15）；调用审计写入失败只标记 `auditDegraded`，不伪装成功。
