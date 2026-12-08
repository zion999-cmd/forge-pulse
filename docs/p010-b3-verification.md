# P010 W5-B3 验证记录（主体 / 凭据 / 角色 / 作用域 / 职责分离）

- 执行时间：2026-12-08T05:29:05.358Z
- 命令：`npm run verify:p010.b3`
- 结果：**29/29 通过，0 失败**
- 范围：`server/src/business/identity.ts`（IdentityRepository、认证、授权、作用域展开、职责分离、test:* 双闸门）
- 数据库：PG `forgepulse_test`（隔离 schema `b3_iso_25da62`，结束销毁）+ 临时 SQLite；**未触碰生产库、未清空共享 public**

## 入口护栏（沿用 B1-F02 / B2 契约）

```
① pgProbeDatabaseName()          只读 SELECT current_database()（不建表/不建 schema/不迁移）
② assertIsolatedTestDatabase()   严格 === 'forgepulse_test'，否则抛错（此前零写操作）
③ CREATE SCHEMA（隔离）/ openDatabase(migrate:false) / 显式 runMigrations
```

探测计数 1、建 schema 1、迁移 2（均在护栏之后）。

## 复审安全整改（F01 / F02）

| 项 | 缺陷 | 修正 |
| --- | --- | --- |
| **F01** | `authorizeWrite(fact.submit)` 只校验 `recordedBy`，recorder 自填他人 `confirmedBy` 即可直送 CONFIRMED；`revise` 也能升级 | submit/revise **只允许 DRAFT**（`confirmedBy` 必为 null），CONFIRMED → `AUTH_CONFIRMATION_REQUIRED` 且零写入；CONFIRMED 仅经 confirm/reject，`confirmedBy` 必须等于认证主体，链上 `recordedBy` 从 `business_fact` 链尾读取（客户端声明忽略），`recordedBy===confirmedBy` → `AUTH_DUTY_SEPARATION` |
| **F02** | `authenticate({gate:{databaseName}})` 库名由调用方填写 → 可伪造骗取 `test:*`；`authorize()` 接受任意构造 actor | `describeDatabaseIdentity(db)` 从**当前连接**只读派生（PG `current_database()`；SQLite `PRAGMA database_list` + 符号链接解析判临时目录），身份带模块私有 brand（伪造 → `AUTH_TEST_GATE_INVALID`）；运行开关只来自受控环境；actor 由 `authenticate()` 签发并带 brand（伪造 → `AUTH_ACTOR_UNTRUSTED`）；`authenticatedAt !== at` → `AUTH_STALE_ACTOR`；SQLite 许可边界＝临时库 |

### 复审收口（F03 / F04）

| 项 | 修正 |
| --- | --- |
| **F03** 确认目标绑定 | confirm/reject 用 `resolveChainHead()` 从**数据库**解析真实目标链（factId/rootFactId/revision/equipmentId/kind/status/recordedBy），授权按**库内 `equipmentId`**；客户端声明不一致 → `AUTH_TARGET_MISMATCH`；链尾非 `DRAFT` → `AUTH_TARGET_STATE_INVALID`；目标缺失/不可读 → `AUTH_CHAIN_FACT_NOT_FOUND`/`AUTH_CHAIN_FACT_UNREADABLE`；职责分离以库内 `recordedBy` 为准 |
| **F04** 修订链解析 | `chainFactId` = 任意有效 `fact_id`（含历史 revision）：先 `fact_id → root_fact_id`，再取**当前链尾**（`isChainHead` 标识）；授权与确认始终落在链尾，不得对旧 revision 独立确认；非受控事务时读取与判定在同一事务视图完成（`inTransaction` 复用调用方事务） |

| 编号 | 反例 | 断言 |
| --- | --- | --- |
| B3-24 | 仅设备 A confirmer 权限，声明设备 A、目标链在设备 B（并伪造 `recordedBy`） | `AUTH_TARGET_MISMATCH` 且零新行；伪造不改结论；声明一致但无权限 → `AUTH_SCOPE_FORBIDDEN`；同设备放行 |
| B3-25 | `CONFIRMED` 重复确认 / `REJECTED` 链尾（confirm+reject） / 目标不存在 | `AUTH_TARGET_STATE_INVALID` / `AUTH_CHAIN_FACT_NOT_FOUND` |
| B3-26 | v1→v2→v3：分别用 v1/v2/v3 作为 `chainFactId` | 均解析到链尾 v3（root=v1, r3）；历史 revision 不误判不存在、也不独立确认；不存在 → `FACT_NOT_FOUND` |
| B3-27 | 链尾摘要被篡改；锚点（历史 revision）被篡改而链尾完好 | 两路径均 `AUTH_CHAIN_FACT_UNREADABLE`，零写入 |

### 独立复审收口（F05：可信身份对象不可篡改）

| 对象 | 保护 | 攻击反例 |
| --- | --- | --- |
| `AuthenticatedActor` | `Object.freeze` + 模块私有 WeakMap **签发快照** + brand；判定一律取快照值 | 直接赋值 / `Object.assign` / `Object.defineProperty` 改 `subject`/`kind`/`credentialId`/`authenticatedAt` 均无效；克隆对象无 brand → `AUTH_ACTOR_UNTRUSTED`；低权限主体无法提权 |
| `DatabaseIdentity` | 同上 | 把非测试库身份的 `name` 改成 `forgepulse_test`、`isTestTarget` 改成 `true` 均无效，`testSubjectGate` 仍拒绝；克隆身份 → `AUTH_TEST_GATE_INVALID` |
| `TestGateRuntimeConfig` | 受控进程环境派生 | 冻结 runtime 篡改后仍拒绝 |

**分层验证**：仅移除冻结 → 提权仍被"快照一致"层阻止（仅"必须冻结"断言失败）；仅移除快照校验 → 29/29 仍绿（冻结层生效）；两层同时移除 → B3-28/B3-29 失败。证明两层保护各自独立有效。

### 反例证据（F01/F02 轮次）

| 编号 | 反例 | 断言 |
| --- | --- | --- |
| B3-19 | 伪造数据库身份对象 / 直接构造 actor | `AUTH_TEST_GATE_INVALID` / `AUTH_ACTOR_UNTRUSTED`；`authorizeWrite` 只接受 token |
| B3-20 | recorder 有合法设备权限但自填他人 `confirmedBy` 提交 CONFIRMED | `AUTH_CONFIRMATION_REQUIRED` **且 `business_fact` 零行**；revise 同理；DRAFT 放行（入库 `DRAFT`/`confirmed_by=null`）；独立主体确认放行；自确认 `AUTH_DUTY_SEPARATION` |
| B3-21 | 客户端谎报 `recordedBy` 后 confirm | 结论由库内链尾真值决定：谎报无法绕过职责分离，也不会误伤合法确认 |
| B3-22 | 非临时 SQLite 库（`.data/b3-nontest-*`）+ 开闸 + 伪造名称 | `isTestTarget=false`；gate 拒绝；`test:*` 主体认证失败 |
| B3-23 | 同一 actor 在更晚时刻判定 | `AUTH_STALE_ACTOR`；重新认证后可写；期间吊销则无法再认证 |

## 安全边界摘要

| 项 | 结论 |
| --- | --- |
| Token 生成 | CSPRNG（`randomBytes(32)` = 256 位，`fp_` + base64url）；`<128` 位拒绝（服务层 + DB CHECK 双重） |
| 存储 | 仅 SHA-256 摘要；明文只在创建响应中返回一次；验证用 `timingSafeEqual` 常数时间比较 |
| 泄漏面 | 错误信息/日志不含 token 或摘要（源码静态检查 + 运行期断言） |
| fail-closed | UNKNOWN / 空 / 过期（半开边界） / 吊销 / DISABLED 主体 → `actor=null` |
| 作用域 | EQUIPMENT 严格等值；LINE 按 `equipment_assignment` 半开区间**从库展开**；PLANT 按 D-07 默认拒绝 |
| 职责分离 | `recordedBy != confirmedBy`；事实身份字段必须等于认证主体；多角色不豁免 |
| test:* | 双闸门（env + 库名）缺一即拒；普通主体不受影响 |
| SQL 安全 | 全部参数绑定，0 处模板插值 |
| B2 边界 | `BusinessFactRepository` 仍为内部原语；`authorizeWrite()` 是唯一组合入口（先授权后写入） |

| 组 | 编号 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- | --- |
| A | B3-1 | 合法 Token：创建 → 验证成功（CSPRNG ≥128 位，库内只存摘要） | PASS | PostgreSQL：256 位 CSPRNG Token 验证通过；库内仅存 SHA-256 摘要，无明文 |
| A | B3-2 | Token 过期 / 吊销 / 未知 / 空 Token 一律 fail-closed | PASS | PostgreSQL：过期（含边界）/吊销/未知/空 Token 均 fail-closed |
| A | B3-3 | 弱凭据拒绝（<128 位）；库内不出现该凭据行 | PASS | PostgreSQL：服务层拒绝 + 数据库 CHECK 拒绝，弱凭据零落库 |
| A | B3-4 | Token/摘要不进入日志与错误信息（源码 + 运行期双重检查） | PASS | 源码无 token/digest 拼接；错误信息既不含明文也不含摘要 |
| A | B3-5 | DISABLED 主体：验证与授权均拒绝（fail-closed） | PASS | PostgreSQL：DISABLED 主体认证/授权/签发凭据全部拒绝 |
| B | B3-6 | 角色权限矩阵正反例（8 个操作 × 4 角色，逐格验证） | PASS | PostgreSQL：8×4 = 32 格逐格匹配冻结矩阵 |
| C | B3-7 | EQUIPMENT scope 严格匹配；LINE scope 按数据库归属展开（不信任客户端 lineId） | PASS | PostgreSQL：EQUIPMENT 严格等值；LINE 按 equipment_assignment 半开区间展开；幽灵产线/过期归属均拒绝 |
| C | B3-8 | PLANT scope 默认拒绝（D-07），不自动扩大为全厂 | PASS | PostgreSQL：PLANT scope 拒绝且不展开为任何设备集合 |
| C | B3-9 | 撤销角色后立即失去授权（时间边界 + 数据库状态） | PASS | PostgreSQL：撤销后立即失权；授权行保留（revoked_at_ms 置位，不删除审计链） |
| D | B3-10 | 录入人确认自己事实必须拒绝；多角色不构成豁免 | PASS | PostgreSQL：recorder+confirmer 同主体仍被 AUTH_DUTY_SEPARATION 拒绝（非角色缺失） |
| D | B3-11 | 客户端冒充 recordedBy / confirmedBy 必须拒绝（身份必须与认证主体一致） | PASS | PostgreSQL：冒充录入/确认均 AUTH_ACTOR_MISMATCH；合规录入→确认链可写入；Repository 仅在授权后使用 |
| D | B3-12 | 周期确认职责分离能力（W4 契约对接，B6 实施业务） | PASS | PostgreSQL：周期确认的 approval≠confirmation 与身份一致判定可用；本阶段不落库、不实现 B6 业务 |
| E | B3-13 | test:* 双闸门：运行配置 + **真实数据库身份**双条件（缺一即 fail-closed） | PASS | PostgreSQL：身份由连接派生（PG=current_database / SQLite=临时库路径）；伪造身份 → AUTH_TEST_GATE_INVALID；缺运行开关/非测试目标均拒绝 |
| E | B3-19 | F02 伪造 gate/actor 无法获得权限（真实数据库身份 + 认证品牌） | PASS | PostgreSQL：伪造 gate 身份/Actor 一律 AUTH_TEST_GATE_INVALID / AUTH_ACTOR_UNTRUSTED；authorizeWrite 只接受 token |
| F | B3-14 | 身份/角色变更事务失败 → 整体回滚（不出现部分授权/部分撤销） | PASS | PostgreSQL：撤销+新建+失败 → 授权行数/撤销时间/新授权全部回滚，旧授权仍生效 |
| F | B3-15 | 双连接并发：吊销与授权状态被另一方立即可见（无缓存漂移） | PASS | 双连接：吊销凭据/撤销角色在另一连接立即可见（每次判定都读库，无进程内授权缓存） |
| G | B3-16 | PG 与 SQLite 授权语义逐项一致（矩阵/作用域/职责分离/闸门） | PASS | PostgreSQL逐项一致：fact.submit/b3-eq-a1=allow \| fact.submit/b3-eq-a2=AUTH_SCOPE_FORBIDDEN \| fact.confirm/b3-eq-a1=AUTH_FORBIDDEN \| line/b3-eq-a1=allow \| line/b3-eq-b1=AUTH_SCOPE_FORBIDDEN \| plant=AUTH_SCOPE_FORBIDDEN \| testgate=AUTH_FORBIDDEN \| duty=AUTH_DUTY_SEPARATION |
| H | B3-17 | 不可信输入不进入动态 SQL（仅参数绑定；作用域表达式无拼接） | PASS | SQL 全参数绑定（0 处模板插值）；常数时间比较存在且未被短路；注入式 scopeId/equipmentId 解析失败且不授权 |
| H | B3-18 | B2 Repository 仍为内部原语：无授权时不得作为生产写接口（组合入口强制先授权） | PASS | PostgreSQL：无授权 → 拒绝且零事实行；授权后组合入口放行并返回 grantId/role/scope 证据 |
| I | B3-20 | F01 recorder 自填他人 confirmedBy 提交 CONFIRMED → 拒绝且库内零事实 | PASS | PostgreSQL：CONFIRMED 直送（submit/revise）→ AUTH_CONFIRMATION_REQUIRED 且零事实；DRAFT 放行；独立确认放行；自确认拒绝 |
| I | B3-21 | F01 confirm 的 recordedBy 只信任持久化事实（客户端声明无效） | PASS | PostgreSQL：confirm 的 recordedBy 取自库内链尾（客户端声明被忽略，谎报无法绕过职责分离） |
| I | B3-22 | F02 pg 非测试库/未知环境：伪造数据库名无法获得 test:* 授权 | PASS | 非测试 PostgreSQL 库（forgepulse_p010_nontest_ad17709f）：isTestTarget=false；真实身份名不可伪造；开闸+伪造名称仍拒绝；test:* 主体认证失败（库已 DROP） |
| I | B3-23 | F02 授权时间一致性：过期 actor 不得继续执行写操作（AUTH_STALE_ACTOR） | PASS | PostgreSQL：认证时刻与判定时刻不一致 → AUTH_STALE_ACTOR；重新认证才可写；吊销后无法再认证 |
| J | B3-24 | F03 跨设备确认：仅有设备 A 权限却指向设备 B 的事实链 → 拒绝 | PASS | PostgreSQL：声明 A/目标 B → AUTH_TARGET_MISMATCH；声明一致但无权限 → AUTH_SCOPE_FORBIDDEN；伪造 recordedBy 不改结论；同设备放行 |
| J | B3-25 | F03 非法状态确认：已确认/已拒绝/已取代的链尾不得再次确认 | PASS | PostgreSQL：CONFIRMED 重复确认、REJECTED 链尾（confirm/reject）、目标不存在 全部拒绝 |
| K | B3-26 | F04 chainFactId 可为任意 factId：v1/v2/v3 均解析到链尾（不得误判不存在） | PASS | PostgreSQL：v1/v2/v3 均解析到链尾 v3（root=v1, r3）；历史 revision 不独立确认；不存在则 NOT_FOUND；事务内复用正常 |
| K | B3-27 | F03/F04 链尾摘要被篡改 → 确认 fail-closed（AUTH_CHAIN_FACT_UNREADABLE） | PASS | PostgreSQL：链尾摘要不符 / 锚点(历史 revision)摘要不符 → AUTH_CHAIN_FACT_UNREADABLE，零写入 |
| L | B3-28 | F05 Actor 不可篡改：改 subject/kind/credentialId/authenticatedAt 均无法提权 | PASS | PostgreSQL：actor 冻结（assign/赋值/defineProperty 均无效）；克隆对象 AUTH_ACTOR_UNTRUSTED；低权限不得提权；正常签发与使用不受影响 |
| L | B3-29 | F05 DatabaseIdentity 不可篡改：把非测试库改成测试身份仍被拒绝 | PASS | 非测试库（forgepulse_p010_nontest_f5c2dbfa）身份冻结（assign/赋值无效）→ gate 仍拒绝；克隆身份被拒绝；真实测试身份正常；runtime 开关不可篡改（库已 DROP） |
