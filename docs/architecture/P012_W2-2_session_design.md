# P012 / W2-2 · 平台账号与服务端会话 Cookie —— As-Is 核查与最小实施方案

> **状态：第 1 步（迁移 019：两张表）已实施并通过 SQLite/PG 迁移回归；
> 会话服务、auth API、Cookie/CSRF、前端登录与 Chromium 验证**尚未实施**。**
> 本文只记录**事实**（现有代码）与**待实施的最小增量**，不代表功能已交付。
> 会话/密码属于安全敏感面，未附完整验证前不得合并为"已实现"。

## 1. As-Is 核查（依据代码，非推断）

| 关注点 | 现状 | 出处 |
| --- | --- | --- |
| 主体 | `business_principal(subject, display_name, kind, status, created_at_ms[, disabled_at_ms])`；`status` 需 `ACTIVE` 才能使用 | `server/src/db/migrations/index.ts`（013 `P010_W5A_IDENTITY_TABLES`）、`identity.ts#findPrincipal` |
| 凭据 | `business_credential(credential_id, subject, token_digest, token_bits, created_at_ms, revoked_at_ms, expires_at_ms)`；**只存 SHA-256 摘要**，明文仅签发时返回一次 | `identity.ts#createCredential`、`digestToken` |
| 角色/作用域 | `business_role_grant(subject, role, scope_kind, scope_id, granted_by, granted_at_ms, revoked_at_ms)`；角色 `reader/recorder/confirmer/approver`；作用域 `EQUIPMENT/LINE`（`PLANT` 按 D-07 默认拒绝） | `identity.ts`、P010 B3 |
| 认证入口 | `IdentityRepository.authenticate(db,{token,at})`：按 token 摘要等值查找 → 常数时间二次校验 → 吊销/过期 → 主体 `ACTIVE` → `test:*` 双闸门 → `issueActor()`；**没有任何会话/Cookie 分支** | `identity.ts:434-495` |
| 授权入口 | `identity.authorize(db,{actor,action,equipmentId,at})`，动作集 `fact.read/submit/revise/confirm/reject`、`policy.publish`、`metric.persist`、`cycle.confirm`、`audit.backfill` | `identity.ts:38-47`、`authorize()` |
| HTTP 认证读取 | 仅 `bearerToken(req)` 解析 `Authorization: Bearer …`（`server/src/api/business.ts:396`）；**无 Cookie 解析** | `business.ts` |
| CORS | 业务接口响应统一补 `access-control-allow-origin: *`（`server.ts:742-744`），预检 `allow-headers: *` | `server.ts:153` |
| 密码 | **无任何密码凭据表/哈希实现**（当前只有平台签发的高熵 Bearer Token） | 全仓检索 `password` 无业务实现 |
| 前端凭据 | 业务面板与配置工作台各自维护 `localStorage` 键：`forgepulse.business.token`（`BusinessPanels.tsx:35`）、`forgepulse.config.token`（`ConfigWorkbench:31`）；无登录页、无会话状态 | 前端源码 |
| 审计 | `config_audit`（含 `operation/result/detail/actor/scope_equipment_id`）+ `BusinessAuditService`；业务事实/配置/策略均有同事务审计 | `business/audit.ts`、P010 B4 |
| 迁移约定 | 迁移表按 `version` 排序、全部**前向新增**（`createTableIfMissing` / `addColumnIfMissing`），当前最新 `018_integration_receipts` | `db/migrations/index.ts` |

**结论（As-Is）**：平台身份与 RBAC 已完备，**缺少的只有"交互式密码凭据 + 服务端会话"这两层**；其余（角色、作用域、职责分离、审计）可直接复用，
无需、也不得新建平行主体体系。

## 2. 待实施的最小增量（未开始编码）

### 2.1 迁移 `019_platform_session`

```sql
-- 仅前向新增；不改既有表
business_password_credential(
  subject TEXT PRIMARY KEY REFERENCES business_principal(subject),
  algorithm TEXT NOT NULL,          -- 'scrypt'（唯一允许值）
  params_json TEXT NOT NULL,        -- {N,r,p,keyLen}
  salt TEXT NOT NULL,               -- 每用户唯一（base64，32B）
  hash TEXT NOT NULL,               -- scrypt 派生结果（base64）
  created_at_ms BIGINT NOT NULL, updated_at_ms BIGINT NOT NULL
)
business_session(
  session_id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  token_digest TEXT NOT NULL UNIQUE,  -- SHA-256(session token)，**不存明文**
  issued_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL,
  revoked_at_ms BIGINT,
  user_agent_hash TEXT,               -- 仅诊断用，不含原文
  created_ip_hash TEXT                -- 仅诊断用
)
```
- 会话 Token：`randomBytes(32)` → base64url；库内只存 `sha256` 摘要（沿用 `digestToken`）。
- 密码：`crypto.scrypt(password, salt, 64, {N:16384, r:8, p:1})`（Node 标准库，无新依赖）；**禁止明文/SHA-256 直存**；
  校验用 `timingSafeEqual`，失败返回统一 `AUTH_LOGIN_FAILED`（不泄露主体是否存在）。

### 2.2 `IdentityRepository` 会话桥接（复用同一 RBAC，不新建授权）

```ts
// identity.ts：可选注入，未注入时行为与现在完全一致
setSessionResolver(fn: (db, token, at) => Promise<{ subject: string; sessionId: string } | null>): void
// authenticate() 内：凭据表未命中 → 尝试 sessionResolver
// 命中后仍走既有流程（主体 ACTIVE / test:* 双闸门 / issueActor({credentialId: `session:<id>`})）
```
> 这样**所有既有业务服务（`factEntry`/`cycleConfirmation`/`release`/`metricEvaluation`…）无需改动**即可接受会话凭据；
> 角色、作用域、职责分离的判定仍在 `authorize()`，不产生第二套权限。

### 2.3 HTTP 接口与 Cookie

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/api/v1/auth/login` | POST `{subject,password}` | 成功：200 + `Set-Cookie: fp_session=…; HttpOnly; SameSite=Strict; Path=/; Max-Age=<TTL>[; Secure]`；失败：401 `AUTH_LOGIN_FAILED`（统一文案）+ 审计 `auth.login/failure` |
| `/api/v1/auth/session` | GET | 200 `{subject, kind, roles, scopes, expiresAt}`；无会话/失效 401 |
| `/api/v1/auth/logout` | POST | 立即 `revoked_at_ms=now` 并 `Set-Cookie` 清空；返回 204 |
| `/api/v1/auth/password` | POST（受权主体改密） | 仅本人 + 当前密码校验；写审计 |

- Cookie：`HttpOnly`、`SameSite=Strict`、`Path=/`、`Secure` 当请求经 HTTPS 或 `FORGEPULSE_COOKIE_SECURE=1`；
  `Max-Age = FORGEPULSE_SESSION_TTL_SECONDS`（默认 8h）；服务端另存 `expires_at_ms`，过期/撤销即失效。
- **不接受客户端声明的 `subject`/角色**：`login` 只按密码校验；业务请求只按 Cookie 摘要解析主体。
- **CSRF**：Cookie 认证的**非幂等方法**（POST/PUT/PATCH/DELETE）必须带 `x-forgepulse-csrf: 1` 且 `Origin` 属于
  `FORGEPULSE_ALLOWED_ORIGINS`（默认同源）；否则 403 `AUTH_CSRF_REQUIRED` / `AUTH_ORIGIN_REJECTED`。
  CORS 不再对业务接口使用 `*`（改为回显允许来源，`Access-Control-Allow-Credentials: true`）。
- **保留 Bearer**：Collector / 外部集成 / 迁移期继续用 Bearer；Cookie 只用于人机会话。
- **初始管理员**：仅在"表中无任何密码凭据"时接受 `FORGEPULSE_BOOTSTRAP_ADMIN_SUBJECT` + `FORGEPULSE_BOOTSTRAP_ADMIN_PASSWORD`
  一次性写入（写审计 `auth.bootstrap`，日志只记 subject 与结果）；**仓库内无默认密码**，未设置则跳过并打印提示。
- **重启行为**：会话存 DB → 重启后仍有效（与持久化一致）；改密/禁用主体时批量 `revoke` 该主体全部会话。
- 禁用主体：`authenticate` 已有 `AUTH_PRINCIPAL_DISABLED`；会话解析后同样走该检查，禁用即失效（另加 session 撤销）。

### 2.4 前端

- 新增 `/login`（`src/pages/Login`）、`useSession()`（`src/app/store.ts`）；`AppShell` 顶栏展示主体/角色/作用域 + 退出按钮。
- 受保护 API 统一 `credentials: 'include'` + `x-forgepulse-csrf: 1`；`401` → 跳登录，`403` → 显示"已认证但无权限"。
- 新工作区（`/production`、`/governance`、业务面板）**移除 Token 输入**；旧页面（`/config`、`/press/:id` 兼容入口）在迁移期保留 Token 路径，但标注"旧入口，迁移期兼容"。
- 按钮隐藏仅作体验优化，**授权仍由服务端判定**。

### 2.5 验证计划（10 项，Chromium + API + DB）

1. 正确账号密码登录成功（Cookie 出现且 `HttpOnly`）；2. 错误密码/禁用主体/不存在账号 → 401 且文案一致；
3. `document.cookie` 读不到会话（HttpOnly）；4. 刷新保持会话；把 `expires_at_ms` 改到过去 → 401；
5. 退出后旧 Cookie 401；6. reader 执行 confirmer/approver 动作 → 403；7. 跨设备作用域 → 403；
8. 提交者自确认 → 403（既有职责分离）；9. 伪造 `Origin`/缺 CSRF 头的写请求 → 403；10. 登录后完成 W1 周期确认（不再手工 Token）。
回归：`verify:p012.w1` 27 项、`verify:product.w2nav` 15 项、`lint`/`tsc`/`build`。

## 3. 风险与回滚

| 风险 | 控制 |
| --- | --- |
| 会话固定/泄露 | 登录即签发新随机 Token；库内只存摘要；HttpOnly+Strict；退出/禁用/改密即撤销 |
| CSRF | 非幂等方法强制自定义头 + Origin 校验；CORS 由 `*` 收敛为白名单（需同步改 `server.ts:740-744`） |
| 迁移影响既有鉴权 | 迁移只**新增**两表；`sessionResolver` 未注入时行为不变，可一键回退 |
| 初始密码泄露 | 仅一次性 bootstrap（无默认值、写审计、失败不落密码），未配置则跳过 |
| 与既有测试冲突 | 既有 `verify:*` 全部使用 Bearer；新增会话测试独立脚本，不修改既有断言 |

## 4. 当前状态（必须如实说明）

- ✅ 已完成：As-Is 核查（上表）、最小增量设计与验证计划。
- ⛔ **未完成**：迁移 019、`SessionService`、`/auth/*` 接口、Cookie/CSRF 策略、前端登录与会话上下文、10 项 Chromium 验证。
- 因此**不得**把 W2-2 记为"已实现/已验收"；后续实施需按 §2.1→§2.5 顺序提交，并在同一提交内附 Chromium 证据与负例结果。

> 待办负责人：Pi（下一轮实施）／审查：ChatGPT。禁止在未完成 §2.5 全部断言前宣布通过。


## 5. 实施进度（滚动更新）

| 步骤 | 内容 | 状态 | 证据 |
| --- | --- | --- | --- |
| 1 | 迁移 `019_platform_session`（`business_password_credential` + `business_session`，SQLite/PG 同源 DDL） | ✅ 已实施 | `verify:p010.db` 28/28、`verify:p005.1` 13/13（含迁移应用） |
| 2 | `SessionService` + `passwords`（scrypt + 唯一盐、登录限流、签发/校验/撤销、改密、一次性 bootstrap 持久化） | ✅ 已实施 | `verify:p012.w2session` **10/10**；迁移 `020_platform_bootstrap` 单行标记 |
| 2b | **事务原子性加固**（bootstrap 单事务 + 并发唯一、改密与撤销同事务、异步 scrypt + 有界并发、双维度限流、参数预算） | ✅ 已实施 | `verify:p012.w2session` **16/16**（P11–P16 为故障注入/并发/资源负例） |
| 3 | `IdentityRepository.authenticateSessionSubject()` 会话桥接 + `resolveCredential()`（Bearer/Cookie 严格分离、双凭据拒绝、无效 Bearer 不降级） | ✅ 已实施（HTTP 边界） | `verify:p012.w2http` T3 |
| 4 | `/api/v1/auth/{login,session,logout,password}` + Cookie（HttpOnly/Strict/Secure）+ CSRF/Origin + CORS 白名单 | ✅ 已实施（默认**关闭**，`FORGEPULSE_COOKIE_AUTH=1` 才启用） | `verify:p012.w2http` T1/T2/T5/T6/T9/T10 |
| 5 | 前端 `/login`、Session Context、顶栏身份与退出；新工作区去手工 Token | ⛔ 未实施 | — |
| 5b | 业务读取 + 事实录入/修订/确认/拒绝/查询接入 `resolveBusinessCredential()`（Bearer 兼容 + Cookie + CSRF/Origin） | ✅ 已实施 | `verify:p012.w2server` S1/S3/S6；`verify:p012.w1` 27/27 |
| 5c | 计数确认 / OEE / Replay 等其余业务路径的 Cookie 化（当前仍 Bearer 主导，未逐一验证） | ⛔ 未完成 | — |
| 6 | `verify:p012.w2session`（10 类断言 + 负例）+ W1 27 / W2-1 15 回归 | ⛔ 未实施 | — |

> 迁移仅**新增**两表，不影响既有鉴权路径（Bearer 语义未变）；在步骤 3 完成前，任何 Cookie 请求都不会被接受。


## 6. 本轮实施详情（SessionService / 密码凭据，内部能力）

**已实现**（`server/src/auth/passwords.ts`、`server/src/auth/session.ts`，迁移 `020_platform_bootstrap`）：

| 能力 | 实现要点 | 证据 |
| --- | --- | --- |
| 密码哈希 | `scryptSync`（N=16384, r=8, p=1, keyLen=64），**每用户唯一 32B 随机盐**，参数随行保存 | P1/P2 |
| 校验 | `timingSafeEqual`；缺失记录/非字符串/超长密码**一律返回 false**（不抛错、不区分原因） | P1 |
| 长度/资源约束 | 12–256 字符；scrypt 参数受控区间（N 2^10–2^20 且偶数、r≤32、p≤16、keyLen 32–128） | P2 |
| 会话签发 | `fp_sess_<32B base64url>`，库内**只存 SHA-256 摘要**；TTL 默认 8h（`FORGEPULSE_SESSION_TTL_SECONDS`） | P4 |
| 会话校验 | 摘要等值 + 常数时间二次比较 → 撤销/过期 → 主体 ACTIVE；命中更新 `last_seen_at_ms` | P5/P6 |
| 撤销 | 单会话（logout）、按主体全部（改密/禁用）；旧会话立即不可认证 | P5/P7 |
| 登录失败统一语义 | 账号不存在 / 未设密码 / 密码错误 / 主体禁用 → 均为 `AUTH_LOGIN_FAILED` | P4 |
| 登录限流 | 进程内滑动窗口（60s / 5 次，按 `subject|ip`），超限 `AUTH_LOGIN_RATE_LIMITED` | P8 |
| 一次性 bootstrap | `platform_bootstrap` **单行标记**持久化；已完成 → `AUTH_BOOTSTRAP_ALREADY_DONE`（**换主体也不可重复**）；仅对已存在 ACTIVE 且**已有 P010 授权**的主体设置密码，**不自动授予任何角色** | P3 |
| 重启恢复 | 会话持久化于 DB；关闭并重开数据库后仍可校验 | P9 |
| 凭据脱敏 | 密码/会话 token 不入库明文、不入审计 detail；审计全文检索 `fp_sess_`/`token_digest`/`hash` 均无命中 | P3/P10 |
| Bearer 回归 | `identity.authenticate()` 语义未变；**未知 Bearer 仍拒绝**（会话尚未接入 HTTP，不存在回退） | P10 |

**未实现（下一轮）**：Bearer↔Cookie 严格分离桥接（`setSessionResolver`）、`/api/v1/auth/{login,session,logout,password}`、
Cookie 属性/CSRF/Origin/CORS、前端 `/login` 与会话上下文、`verify:p012.w2session` 的**浏览器 10 类安全断言**（当前 10 项为服务级）、
以及登录后 W1 27 / W2-1 15 的会话化回归。

> 提示：本轮服务级测试文件为 `server/src/verify/p012/w2session.ts`（`npm run verify:p012.w2session`），
> HTTP/浏览器层验证将在接入后**另建** `verify:p012.w2session.http`，避免把服务级结果当成浏览器证据。


## 7. 第 2b 步：安全缺陷定点修复（事务原子性 / 异步计算 / 限流）

| 缺陷（审查指出） | 修复 | 断言 |
| --- | --- | --- |
| bootstrap 密码写入与一次性标记**不同事务** | `bootstrapAdmin` 改为**单事务**：`INSERT … ON CONFLICT(bootstrap_key) DO NOTHING` **占位**（`changes===0` 即抛 `BootstrapAlreadyDone`）→ 写密码 → 撤销旧会话；任一步异常整体回滚 | **P11**（注入标记插入异常 → 密码与标记**都未留下**，且回滚后可重试成功）、**P12**（双连接并发 → 恰 1 次成功、标记 1 行、密码 1 份） |
| 改密与会话撤销**不同事务** | `changePassword` / `setPassword` 统一为**单事务**：写密码 + `UPDATE business_session … revoked_at_ms` | **P13**（注入撤销异常 → 抛错、旧密码仍可登录、旧会话仍有效——不存在"改了密码但会话没撤销"） |
| 请求线程上使用**阻塞式 `scryptSync`** | 新增 `hashPasswordAsync`/`verifyPasswordAsync`（`crypto.scrypt` 回调）、**有界并发**（默认 `FORGEPULSE_SCRYPT_CONCURRENCY=2`、队列 `FORGEPULSE_SCRYPT_QUEUE=32`）；队列饱和 → `ScryptSaturatedError`，登录侧 **fail-closed** 返回 `AUTH_LOGIN_RATE_LIMITED` | **P14**（异步正确、并发上限内全成功、结束后计数归零） |
| scrypt 参数组合校验不严 | `N` 必须为 2 的幂；`N * r <= 512MiB/128` 内存预算；`keyLen ∈ [32,128]`；`p ≤ 16` | **P16**（N 非 2 的幂 / 超预算 / keyLen 过小 三类均 `PASSWORD_PARAMS_INVALID`） |
| 限流仅按 `subject+ip` → **换 IP 即绕过** | 双维度独立计数：**账号维度** `sub:<subject>` 与**来源维度** `ip:<ip>` 各自滑动窗口（60s / 5 次），任一命中即限流 | **P8**（第 6 次限流；同 IP 换账号仍限流）、**P15**（6 次全换 IP 仍在第 6 次 `AUTH_LOGIN_RATE_LIMITED`） |

**已知限制（诚实披露）**：限流计数为**进程内**内存态 —— 重启清零、多进程不共享（水平扩容时每个实例各自计数）。生产建议：接入共享计数器（如 PG `login_attempt` 表或 Redis）后再上线多实例；本轮不引入新中间件，已单列遗留项。

**P3 语义说明**：一次性标记是**全局**的（`bootstrap_key='admin'` 单行）。标记已写入后，任何主体再次调用都返回 `AUTH_BOOTSTRAP_ALREADY_DONE`（先查标记的快路径 + 事务内唯一插入双重保证）。


## 8. 第 3 步：HTTP 认证边界（Bearer/Cookie 严格分离）

### 8.1 凭据解析顺序（`server/src/auth/http.ts`）

| 请求凭据 | 结果 |
| --- | --- |
| Bearer + 会话 Cookie 同时出现 | **401 `AUTH_CREDENTIAL_AMBIGUOUS`**（不择一使用，不形成身份混合） |
| 仅 Bearer | 原 P010 `identity.authenticate()`（语义完全不变，含 `test:*` 双闸门） |
| 显式 Bearer 但无效 | **401**，**绝不回退** Cookie |
| 仅 Cookie | `SessionService.verify()` → `identity.authenticateSessionSubject()`（受控签发，复用 ACTIVE/双闸门/角色矩阵） |
| 无凭据 | 401 `AUTH_UNAUTHENTICATED` |

`AuthenticatedActor` 只能由 `IdentityRepository` 内部 brand 签发；HTTP 层无法构造或伪造。

### 8.2 接口与 Cookie

| 接口 | 行为 |
| --- | --- |
| `POST /api/v1/auth/login` | Origin+CSRF 校验 → `sessions.login()` → `Set-Cookie` + 安全 profile（subject/displayName/roles/scopes/expiresAt；**不含** token/密码/摘要） |
| `GET /api/v1/auth/session` | 经 `resolveCredential()` 认证 → 同上 profile + `credential` 来源标记 |
| `POST /api/v1/auth/logout` | Origin+CSRF → 撤销当前会话 → 清除 Cookie（`Max-Age=0`） |
| `POST /api/v1/auth/password` | Origin+CSRF + 当前主体认证 → 校验旧密码 → 更新且在**同一事务**撤销该主体全部会话 → 清 Cookie |

Cookie：`HttpOnly; SameSite=Strict; Path=<config>; Max-Age=<ttl>[; Secure]`。

### 8.3 CSRF / Origin / CORS

- Cookie 写请求（**含登录与退出**）必须同时满足：可信 `Origin` + `x-forgepulse-csrf: 1`；缺失/伪造 → 403（`CSRF_ORIGIN_MISSING` / `CSRF_ORIGIN_UNTRUSTED` / `CSRF_TOKEN_MISSING`）。
- CORS：仅回显 `FORGEPULSE_ALLOWED_ORIGINS` 内的来源，并带 `access-control-allow-credentials: true`；**外站不回显 ACAO**，绝不反射任意 Origin。
- 配置错误**拒绝启动**：启用 Cookie 认证但未配置白名单；生产（`NODE_ENV=production`）显式 `FORGEPULSE_COOKIE_SECURE=0`。
- 未启用 Cookie 认证时保持既有 `*` 只读语义（无浏览器凭据，不构成凭证泄露）。

### 8.4 默认关闭（关键）

`FORGEPULSE_COOKIE_AUTH` 未设为 `1` 时：`/api/v1/auth/*` 一律 **503 `AUTH_COOKIE_DISABLED`**，**不签发任何 Cookie**（T9 验证）。这是"未通过全部安全断言前不开放"的强制闸门。

### 8.5 遗留（阻断"生产可上线"的判断）

1. `business.ts` 的事实录入/查询仍只接受 Bearer（`bearerToken()`），**尚未**统一走 `resolveCredential()` —— 因此浏览器目前还无法用 Cookie 完成业务写操作；
2. 前端 `/login`、Session Context、顶栏身份与退出未实施；
3. 浏览器端到端（登录 → 七工作区 → 周期确认 → 产量 → OEE → Replay → 退出）未实施；
4. 限流仍为**进程内**计数（多实例需共享计数器）。


## 9. 第 4 步：正式装配与业务 API 贯通（基线 `ddb373d`）

### 9.1 三项阻断修复

| 阻断 | 修复 | 证据 |
| --- | --- | --- |
| 正式 `api/index.ts` 未装配 auth | `authHttpConfigFromEnv()` + `SessionService({identity: businessIdentity})` 在**正式启动路径**装配；配置非法直接抛错（拒绝启动）；同一实例同时注入 `createApiServer({auth})` 与 `business.auth` | S1（`createApiServer` 登录/会话/业务读取）、S5（配置错误抛错） |
| `handleAuthRequest()` 返回 `undefined` | `sendJson()` 改为返回 `true`，所有分支 `return sendJson(...)`；已处理请求明确终止，不再进入后续路由/错误处理 | S1（响应为单份完整 JSON，无二次写入） |
| OPTIONS 使用通配 CORS | OPTIONS 统一走 `applyCorsHeaders()`：仅可信来源获得 `ACAO + allow-credentials + allow-methods`；未授权来源**无任何** CORS 授权 | S2（可信 204+ACAO+credentials；恶意来源无 ACAO/credentials） |

### 9.2 业务 API 接线

- 新增 `resolveBusinessCredential()`：Bearer/Cookie 严格分离、双凭据拒绝、无效 Bearer 不降级；**Cookie 写请求**（非 GET/HEAD/OPTIONS）额外强制 Origin+CSRF，失败 403。
- `authorizeRead()` 与事实录入（submit/revise/decide/listIn）改用统一解析；`FactEntryService` 新增受控 `actor?` 入参（**只接受 brand actor**，`token` 仍保留用于 Bearer 兼容）。
- `FORGEPULSE_COOKIE_AUTH` 关闭时，`resolveCredential()` 对任何 Cookie 一律返回 `AUTH_COOKIE_DISABLED`（401），业务接口不接受会话（S4）。
- Collector / 外部集成 / 既有 Bearer 客户端：`authorization` 路径与 `factEntry` 的 token 语义保持不变（`verify:p010.b3` 29/29、`verify:p011.w3`、`verify:p012.w1` 27/27）。

### 9.3 验证

| 套件 | 结果 |
| --- | --- |
| `verify:p012.w2server`（**真实 `createApiServer()`**） | **6/6**：S1 正式装配登录/会话/业务读取 + 无效 Bearer 401 + 双凭据 401 + 无二次写入；S2 OPTIONS 白名单；S3 Cookie 写缺 CSRF/伪造 Origin 403；S4 关闭时 503/401；S5 配置错误拒绝启动；S6 退出后旧 Cookie 在业务 API 失效 |
| `verify:p012.w2http` | 10/10 |
| `verify:p012.w2session` | 16/16 |
| `verify:p010.b3` | 29/29 |
| `verify:p012.w1` | 27/27 PASS |
| lint / tsc -b / typecheck:server / build | 通过 |

### 9.4 仍未完成（不得声称 W2-2 完成）

1. **计数确认 / OEE / Replay / 配置治理**等业务路径仍以 Bearer 为主，Cookie 仅在读与事实录入已验证（`5c`）；
2. **未验证**"登录后用 Cookie 经正式 API 完成周期确认并取得正式产量事实"的完整链路（需 P009 快照/映射/窗口准备）；
3. 前端 `/login`、Session Context、顶栏身份、`401 → 登录` 引导与退出；
4. 浏览器端到端（登录 → 七工作区 → 周期确认 → 产量 → OEE → Replay → 退出）与截图；
5. 限流仍为进程内计数；`Secure` 在测试环境由配置显式关闭（生产强制为 true）。


## 10. 第 5 步：Cookie 写入授权闭环（基线 `e7f1a6b`）

### 10.1 契约修复：受控 Actor 进入 `authorizeWrite()`

**缺陷**：Cookie 认证得到 actor 后，`FactEntryService.submit/revise/decide` 仍以空 Bearer token 调 `authorizeWrite()` 二次认证 → Cookie 写入必然失败。

**修复**（不取消二次鉴权、不信任客户端 `subject`）：

| 变更 | 语义 |
| --- | --- |
| `authorizeWrite({ actor? })` | 提供 `actor` 时**必须**通过 `actorSnapshotOf()`（brand + WeakSet + 快照一致性）校验；未通过 → `AUTH_UNAUTHENTICATED` 拒绝，**不回退 token** |
| `actor` 与 `token` 同时存在 | 直接拒绝（`AUTH_FORBIDDEN`「不得同时使用 Bearer 与已认证 Actor」），避免身份歧义 |
| 未提供 `actor` | 完全保留原 Bearer 认证路径（`authenticate(token)`） |
| `factEntry` | 持有受控 actor 时 `token` 置空（不透传），`authorizeWrite` 只走 actor 路径；设备归属、权限矩阵、职责分离、事务边界、审计全部不变 |
| HTTP 层 | Cookie 写请求 CSRF/Origin **先于请求体解析**；认证 `at` 与业务 `at` 对齐（P010 要求 `actor.authenticatedAt === at`） |

### 10.2 真实 `createApiServer()` + 真实 DB 验证（`verify:p012.w2server` **14/14**）

| 用例 | 断言 |
| --- | --- |
| S1 | Cookie 业务查询 **严格 200**（不再是 `!=401`），响应单份 JSON 无二次写入；无效 Bearer 401；双凭据 401 |
| S7 | Cookie 提交 → **201**；`business_fact` 行 `status=DRAFT / recorded_by=acct:srv / equipment_id=press01`；`config_audit.actor` 含 `acct:srv` |
| S8 | 同主体（即使另授 confirmer）自确认 → **403 职责分离**；DB 链头仍 DRAFT、`confirmed_by` 为空 |
| S9 | 独立 confirmer 确认 → **200**；DB 新 revision `CONFIRMED`、`confirmed_by=acct:conf`（服务端决定，非客户端声称） |
| S10 | reader 写入 403；跨设备写入 403 且 DB 无 `welder01` 事实 |
| S11 | 篡改 Cookie / 过期会话 / 撤销后写入均 **401**；DB 仅保留 S7 的 1 条事实 |
| S12 | 缺 CSRF 403、恶意 Origin 403、Bearer+Cookie 401；DB 计数不变 |
| S13 | Bearer 提交 201 → 修订 201 → 确认 200（行为不变） |
| S14 | 伪造 Actor（非本模块签发）→ 拒绝，且不回退 Bearer |

回归：`verify:p012.w1` **27/27**（**注意**：本轮曾出现一次 `23 PASS / 4 NOT VERIFIED` 的波动——F2/F3/C2/E5 因上游 P009 派生候选未就绪而 NOT VERIFIED，重跑即 **27/27**；该波动属已知上游时序敏感风险，不是稳定回归，但**不掩盖**）、`verify:p010.b3` 29/29、`verify:p012.w2http` 10/10、`verify:p012.w2session` 16/16；lint / tsc / typecheck:server / build 通过。

### 10.3 仍未完成

周期确认（`cycle.confirm`）与正式产量的 Cookie 链路、OEE 评价/历史/ORIGINAL Replay 的 Cookie 接入、配置治理 Cookie 接入、
前端 `/login` 与 Session Context、Chromium 端到端；限流仍为进程内计数。


## 11. 第 6 步：认证时钟安全（authAt 与 businessAt 分离）

### 11.1 契约

| 概念 | 来源 | 用途 |
| --- | --- | --- |
| `authAt` | **服务端可信时钟**（`handlers.now()`），绝不来自请求 | 会话有效性（过期/撤销）、主体状态、`AuthenticatedActor.authenticatedAt`、角色生效区间与 `authorize()` 判定时刻 |
| `businessAt` | 业务契约（请求 `at`、窗口 `from/to`、Replay 参数） | 事实生效区间、数据窗口、Replay 语义；**不得**参与认证 |

实现要点：

- `resolveBusinessCredential()` 内部固定 `const authAt = deps.now()`，`SessionService.verify()` 与 `authenticateSessionSubject()` 都用它；客户端 `at` 不再传入解析器。
- `FactEntryService` 的授权调用一律使用 `actor.authenticatedAt`（== `authAt`）：`authorizeWrite({at: actor.authenticatedAt})`、`listIn` 的 `authorize(...)` 同理；业务 `at` 仍用于 `recordedAt`/生效区间。
- `authorizeRead()` 对 Cookie 来源使用 `resolved.authAt`，Bearer 来源保持原 `input.at`（不改既有 Bearer 契约）。
- 历史事实时间与 Replay 窗口保持原值（S17 断言 `effective_from_ms/to_ms` 精确保留）。

### 11.2 安全回归（真实 `createApiServer()` + DB + 可控服务端时钟）`verify:p012.w2server` **18/18**

| 用例 | 结果 |
| --- | --- |
| S15/S16 | **过期 Cookie + 过去 at → 401**；**过期 Cookie + 未来 at → 401**；DB 无写入 → 客户端时间无法延长会话 |
| S17 | 有效 Cookie + 历史业务时间 → **201**；DB `effective_from_ms = 请求值`、`effective_to_ms = 请求值`（未被替换为当前时间） |
| S18 | 角色已撤销 + at 落在撤销前 → **403**（授权按 authAt，不按业务时间） |
| S19 | 角色未来生效 + 未来 at → **403**，DB 无写入 |

回归：`verify:p012.w1` **27/27**、`verify:p010.b3` 29/29、`w2http` 10/10、`w2session` 16/16；lint / tsc / build 通过。

### 11.3 仍未完成

`cycle.confirm` 与正式 `production.count` 的 Cookie 链路、OEE/历史/ORIGINAL Replay 的 Cookie 接入、配置治理（审批/发布/回滚/审计查询）Cookie 接入、
前端 `/login` 与 Session Context、401/403 处理、Chromium 端到端；限流仍为进程内计数。
