# P010 W5-B3 验证记录（主体 / 凭据 / 角色 / 作用域 / 职责分离）

- 执行时间：2026-12-01T12:51:36.004Z
- 命令：`npm run verify:p010.b3`
- 结果：**18/18 通过，0 失败**
- 范围：`server/src/business/identity.ts`（IdentityRepository、认证、授权、作用域展开、职责分离、test:* 双闸门）
- 数据库：PG `forgepulse_test`（隔离 schema `b3_iso_8f13a8`，结束销毁）+ 临时 SQLite；**未触碰生产库、未清空共享 public**

## 入口护栏（沿用 B1-F02 / B2 契约）

```
① pgProbeDatabaseName()          只读 SELECT current_database()（不建表/不建 schema/不迁移）
② assertIsolatedTestDatabase()   严格 === 'forgepulse_test'，否则抛错（此前零写操作）
③ CREATE SCHEMA（隔离）/ openDatabase(migrate:false) / 显式 runMigrations
```

探测计数 1、建 schema 1、迁移 2（均在护栏之后）。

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
| A | B3-1 | 合法 Token：创建 → 验证成功（CSPRNG ≥128 位，库内只存摘要） | PASS | 双方言：256 位 CSPRNG Token 验证通过；库内仅存 SHA-256 摘要，无明文 |
| A | B3-2 | Token 过期 / 吊销 / 未知 / 空 Token 一律 fail-closed | PASS | 双方言：过期（含边界）/吊销/未知/空 Token 均 fail-closed |
| A | B3-3 | 弱凭据拒绝（<128 位）；库内不出现该凭据行 | PASS | 双方言：服务层拒绝 + 数据库 CHECK 拒绝，弱凭据零落库 |
| A | B3-4 | Token/摘要不进入日志与错误信息（源码 + 运行期双重检查） | PASS | 源码无 token/digest 拼接；错误信息既不含明文也不含摘要 |
| A | B3-5 | DISABLED 主体：验证与授权均拒绝（fail-closed） | PASS | 双方言：DISABLED 主体认证/授权/签发凭据全部拒绝 |
| B | B3-6 | 角色权限矩阵正反例（8 个操作 × 4 角色，逐格验证） | PASS | 双方言：8×4 = 32 格逐格匹配冻结矩阵 |
| C | B3-7 | EQUIPMENT scope 严格匹配；LINE scope 按数据库归属展开（不信任客户端 lineId） | PASS | 双方言：EQUIPMENT 严格等值；LINE 按 equipment_assignment 半开区间展开；幽灵产线/过期归属均拒绝 |
| C | B3-8 | PLANT scope 默认拒绝（D-07），不自动扩大为全厂 | PASS | 双方言：PLANT scope 拒绝且不展开为任何设备集合 |
| C | B3-9 | 撤销角色后立即失去授权（时间边界 + 数据库状态） | PASS | 双方言：撤销后立即失权；授权行保留（revoked_at_ms 置位，不删除审计链） |
| D | B3-10 | 录入人确认自己事实必须拒绝；多角色不构成豁免 | PASS | 双方言：recorder+confirmer 同主体仍被 AUTH_DUTY_SEPARATION 拒绝（非角色缺失） |
| D | B3-11 | 客户端冒充 recordedBy / confirmedBy 必须拒绝（身份必须与认证主体一致） | PASS | 双方言：冒充录入/确认均 AUTH_ACTOR_MISMATCH；合规录入→确认链可写入；Repository 仅在授权后使用 |
| D | B3-12 | 周期确认职责分离能力（W4 契约对接，B6 实施业务） | PASS | 双方言：周期确认的 approval≠confirmation 与身份一致判定可用；本阶段不落库、不实现 B6 业务 |
| E | B3-13 | test:* 双闸门负例（缺任一条件即 fail-closed） | PASS | 双方言：test:* 需 env 开关 + 库名双条件；缺一/缺失配置/库名不符均拒绝；普通主体不受影响 |
| F | B3-14 | 身份/角色变更事务失败 → 整体回滚（不出现部分授权/部分撤销） | PASS | 双方言：撤销+新建+失败 → 授权行数/撤销时间/新授权全部回滚，旧授权仍生效 |
| F | B3-15 | 双连接并发：吊销与授权状态被另一方立即可见（无缓存漂移） | PASS | 双连接：吊销凭据/撤销角色在另一连接立即可见（每次判定都读库，无进程内授权缓存） |
| G | B3-16 | PG 与 SQLite 授权语义逐项一致（矩阵/作用域/职责分离/闸门） | PASS | 双方言逐项一致：fact.submit/b3-eq-a1=allow \| fact.submit/b3-eq-a2=AUTH_SCOPE_FORBIDDEN \| fact.confirm/b3-eq-a1=AUTH_FORBIDDEN \| line/b3-eq-a1=allow \| line/b3-eq-b1=AUTH_SCOPE_FORBIDDEN \| plant=AUTH_SCOPE_FORBIDDEN \| testgate=AUTH_FORBIDDEN \| duty=AUTH_DUTY_SEPARATION |
| H | B3-17 | 不可信输入不进入动态 SQL（仅参数绑定；作用域表达式无拼接） | PASS | SQL 全参数绑定（0 处模板插值）；常数时间比较存在且未被短路；注入式 scopeId/equipmentId 解析失败且不授权 |
| H | B3-18 | B2 Repository 仍为内部原语：无授权时不得作为生产写接口（组合入口强制先授权） | PASS | 双方言：无授权 → 拒绝且零事实行；授权后组合入口放行并返回 grantId/role/scope 证据 |
