# P014 首期 Handoff（交付收口）— 2026-12-09

- **验收基线：** `5441f2b`（分支 `p014-phase1`）
- **技术负责人独立复审：通过，批准合并 main**
- **合并方式：** `git merge --no-ff p014-phase1`，保留分支历史与验收追溯
- 历史快照保留：`docs/handoffs/P014-phase1.md`（服务端/HTTP 阶段）、`docs/handoffs/P014-phase1-browser.md`（浏览器阶段）

## 1. 已交付的管理产品能力（唯一正式产品内，同一登录/会话/Shell）

| 能力 | 说明 |
| --- | --- |
| 用户列表 / 详情 | 主体、状态（启用/停用）、生效授权（role@scope） |
| 创建账号 | 主体规范校验；与凭据发放分离（口令另走"重置口令"，各自独立审计） |
| 停用账号 | 停用后**旧会话立即失效**，且不能再授权/重置口令 |
| 重置口令 | 12 位以上；不回显；撤销该账号旧会话；不能重置自己 |
| 授予 / 撤销 | 角色 + 设备/工厂范围；作用域必须真实存在；不能给自己授权/撤权 |
| 管理审计查询 | 按主体/操作/目标/设备/结果/时间过滤；分页；仅非敏感字段 |

**权限矩阵**：`admin.user.read`（admin/auditor）、`admin.user.manage`（admin）、`admin.grant.manage`（admin）、
`admin.audit.read`（admin/auditor）。`approver` 不隐含任何管理权限。

**作用域边界**：`admin`/`auditor` 仅在 `PLANT` + `scopeId='PLANT'` 生效；设备/产线级同名角色 → `ADMIN_SCOPE_INVALID`。
管理角色**不可**经管理 API 委派 → `ADMIN_GRANT_RESERVED`（仅受控初始化脚本建立）。
业务 `PLANT` 仍按 D-07 默认拒绝，未因管理规则放宽。

## 2. 验收证据（复审基线）

| 项 | 结果 |
| --- | --- |
| `verify:p014.admin` | **10/10**（A1–A7 服务层 + H1–H3 真实 HTTP） |
| `verify:p014.ui` | **7/7**（Chromium + 真实 Cookie 会话 + 隔离 PostgreSQL，U1–U7） |
| `verify:p013.dock` | **15/15**（全局助手无回归） |
| `verify:p015.config` / `verify:p015.migrations` | 6/6 / 14/14（历史基线未退化） |
| 类型/静态 | `tsc -b`、`tsc -p server`、`lint`、`build` 全绿 |
| 隔离资源 | 每次运行结束 `DROP SCHEMA`（含异常路径 `finally`） |

截图：`docs/screenshots/p014/`（桌面列表、创建后、授权后、审计、403 状态、auditor 只读、移动端）。

## 3. 未完成 / 未批准事项（不得擅自实施）

1. 多工厂/组织切面；审计按工厂裁剪（当前 `admin`/`auditor` 可见全库记录）。
2. 管理员委派审批（双人批准、管理员群体治理）。
3. 采集器远程控制、AI 模型凭据管理、管理端 Copilot **写**工具（本期 Copilot 仅只读帮助）。
4. `/admin` 无管理权限时的路由级重定向策略（当前为服务端 403 驱动的"权限不足"状态页）。
5. 浏览器内复做"业务请求允许→拒绝"（当前由 `verify:p014.admin` A2 覆盖；隔离库无业务数据）。
6. 现场 PLC 联调仍未进行（端点仅为声明值，属现场验收范围）。

## 4. 运维提示

- 初始化管理员：`deploy/scripts/seed-admin.ts`，`SEED_ROLES=admin`（PLANT 作用域由脚本按设备/工厂规则写入）；
  **不要**通过管理 API 委派 `admin`/`auditor`。
- 迁移 021 只放宽 `business_role_grant.role` 枚举并新增两个审计索引；已在克隆库验证"仅应用新增迁移、业务指纹不变"。
