# P004.1 审查修复验证记录（R01–R04）

- 执行时间：2026-11-28T05:08:42.612Z
- 结果：**9/9 项通过**
- 复现命令：`npm run verify:p004.1`

| ID | 用例 | 结果 | 证据 |
| --- | --- | --- | --- |
| R01-1 | 迁移按设备声明的产线回填：压力机 → A 线，对焊机 → B 线 | 通过 | 冲压线 A(press01,press02,press03) / 焊接单元 B(welder01) |
| R01-2 | 迁移幂等：重复执行不产生重复产线或归属 | 通过 | 产线 2 条、归属 4 条，二次迁移不变 |
| R02-1 | 有规则类型的设备缺规则绑定 → 编译错误，严格加载抛错 | 通过 | press01 缺绑定 → compile.rule_binding_missing；strict 抛错，诊断模式保留 issues |
| R02-2 | 有意声明的无规则设备（conveyor）→ 仅 warning，可正常加载 | 通过 | conveyor01 仅 warning（intentionalUnruled），其余 4 台有规则 |
| R02-3 | CLI activate 与 server 启动均拒绝带编译错误的配置 | 通过 | CLI 退出码 1、server 退出码 1，均打印 compile.rule_binding_missing |
| R03-1 | 既有 Repository/IngestionService 原样跑在异步驱动上，结果与同步一致 | 通过 | 同一 Repository 在同步/异步驱动上结果一致（事件 4、周期 1，900ms） |
| R03-2 | 跨异步边界的事务回滚：不留半成品 | 通过 | 事务内写入 + 抛错 → 回滚干净（0 行） |
| R04-1 | 未分类设备：kind=unclassified，权威身份为 equipmentTypeId | 通过 | conveyor01: kind=unclassified / type=type-conveyor；press01=press；welder01=welder |
| R04-2 | 旧库迁移放宽 kind 约束后可写入未分类设备，且事实不变 | 通过 | 旧 CHECK → 重建放行 unclassified；外键 0 违规；事实 1 条不变；二次迁移不重建 |
