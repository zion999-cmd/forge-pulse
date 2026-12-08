# P013 架构说明：全局助手与分析平台入口

## 1. 全局助手（已实现）

```
AppShell（已认证）
 └── CopilotSessionProvider（内存态：面板开关 / 消息 / 页面上下文；登出即清空）
      ├── 页面内容（七工作区 + 设备详情）
      └── CopilotDock（右下入口 + 右侧面板）
            ├── 帮助：GET /api/v1/business/copilot/help?q&page   （不需要外部模型）
            └── 查询：POST /api/v1/business/copilot/ask          （模型 → 计划 → 严格校验 → Gateway → 审计）
```

关键约束：

1. **能力发现与执行都在服务端**：`discoverCapabilities()` 用当前会话主体 + B3 授权逐设备判定；
   `CapabilityGateway.invoke()` 在**执行时**再次认证/授权并写 B4 审计。前端上下文不参与授权。
2. **帮助与查询分离**：帮助是确定性产品说明（`server/src/copilot/help.ts`，可维护、无模型依赖）；
   查询是真实业务能力调用。模型未配置时 `ask` 返回 503 `COPILOT_NOT_CONFIGURED`，面板回落为帮助并**明确标注**。
3. **会话隔离**：对话与上下文只存在内存；`session.status !== 'authenticated'` 时立即清空并收起面板。
4. **入口唯一性**：Copilot 从一级导航移除（避免重复产品入口），`/copilot` 保留为完整对话视图，
   面板内提供「完整视图」链接。
5. **不新建 Agent 框架**：复用既有 `server/src/copilot/{model,agent}.ts` 与 Registry/Gateway。

## 2. 分析平台结构（已实现结构 + 未实现引擎契约）

`/analysis` 只保留**已实现**能力的两个页签（用户界面不出现研发规划内容）：

| 页签 | 内容 | 状态 |
| --- | --- | --- |
| 生产效率分析（OEE） | 复用 `OeePanel`：指标结果 + readiness + 原因码 + 证据 + 历史评价 + ORIGINAL Replay；设备与窗口经 `onSelectionChange` 上报给全局助手 | **已实现** |
| 历史事件与周期 | 复用既有历史查询（`HistoryPage`） | **已实现** |

未来分析方向（停机损失/可靠性/质量/能耗）作为产品路线保存在 `docs/product/product-charter.md` 与本文档，
**不在产品界面展示**，也不提供占位入口。新增引擎时必须复用正式事实账本与已批准策略，输出需带
readiness / reasonCodes / 证据引用，不得在前端复制计算算法。

### 助手会话安全

- `CopilotSessionProvider` 维护 `epoch`：已认证主体变化（含登出）时递增，并清空消息、面板、输入与页面明细。
- `CopilotDock` 每次请求捕获 epoch + AbortController；**所有**异步结果（成功响应、帮助回落、错误分支、`finally`）
  在修改会话状态前都调用 `isCurrentEpoch(expected)`：纪元不符则直接丢弃——不写消息、不改 `busy`、不动输入与面板。
  取消失败或响应已经到达（例如被代理挂起后释放）也一样被丢弃。
- 帮助文案面向业务：不含 Markdown 粗体与 Registry/Gateway/RBAC/readiness 等内部术语；工程细节保留在 `/copilot`
  的「高级（工程诊断）」折叠区。
- 页面上下文（工作区 / `/equipment/:id` 设备 / 生产页已选设备 / OEE 面板的有效窗口）仅作查询提示；
  服务端 Gateway 每次重新鉴权，上下文不参与授权。
- 错误分类：`COPILOT_NOT_CONFIGURED` → 回落内置帮助并标注；401 / 403 / 网络不可达 / 5xx 分别提示，**不**回落为帮助。

## 3. 管理端助手（仅设计，待批准）

### 3.1 同一 Gateway、不同工具面

- 工作区助手与管理端助手**共用** `CapabilityGateway`（同一鉴权、审计、错误语义），不建第二条执行通道。
- 工具发现受四元组约束：**主体 + 角色 + 作用域 + 资源/动作类型**。管理员在普通工作区**不会**自动看到后台工具。
- 模型只能从"当前主体可发现"的集合里选择；服务端在执行时重新鉴权，越权一律拒绝并审计。

### 3.2 禁止的自我提权

- AI 不能发放/修改自身权限、不能创建角色、不能改策略审批人。
- 职责分离（提交者不得自审自批）对 AI 发起的动作同样生效。

### 3.3 敏感动作（未来若批准）

配置发布/回滚、权限变更、删除、采集器控制等属于**敏感动作**，必须：

1. 独立授权（与读操作不同的动作类型）；
2. 人工确认（显式二次确认，记录确认人）；
3. 幂等与并发基线（沿用现有 `expectedContentDigest` / `expectedActiveConfigVersionId` 语义）；
4. 同事务业务审计 + 执行结果核验；拒绝与失败同样入审计。

### 3.4 管理后台承载（设计）

| 域 | 现有接口 | 缺口 |
| --- | --- | --- |
| 用户与权限 | `/api/v1/auth/*`、`seed-admin`（受控初始化） | 无管理端 CRUD 接口（本轮不新增） |
| 采集器/设备配置 | 配置治理（草稿/审批/生效/回滚） | 无采集器远程控制接口 |
| 审计 | `config_audit`（含 capability/copilot 调用） | 无管理端审计检索界面 |
| 模型配置 | 服务端环境变量 `COPILOT_*` | 无运行时配置界面（密钥不得落库/入前端） |

本轮**不新增**上述管理 API 或表结构；未来实施需单独 Proposal 与批准。
