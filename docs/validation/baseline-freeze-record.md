# Golden Case 基线冻结记录（Gate 1 · G1-F05）

**基线版本：** `GP-BASE-2`（工艺定义）/ `GP-OBS-2`（可观测性矩阵）
**记录性质：** 冻结案卷（人工维护 + 机器校验）
**校验命令：** `npm run verify:p005.3.1:baseline`（检查项 B05/B18）

---

## 1. 摘要能证明什么、不能证明什么

| 证据 | 能证明 | **不能**证明 |
| --- | --- | --- |
| `baselineDigest`（SHA-256） | 文件内容与登记摘要一致（可发现"改内容不更新摘要"） | **不能**单独证明未被人为修改——任何人改完内容都能重算摘要 |
| `caseVersion` + 本记录 | 冻结的是哪一版、哪些案例 | 变更理由是否成立 |
| Git 提交 SHA + `git diff` | 变更发生在哪个提交、具体改了什么 | 提交动机 |
| `golden-cases/CHANGELOG.md` | 每次变更的理由与影响面 | 理由是否被审查方接受 |
| 本记录 §3 审查确认 | 审查方在何时确认了哪一版 | 工艺事实本身（仍需 L5 现场确认） |

**结论：摘要只是内容指纹，冻结效力来自「版本 + 提交历史 + 变更记录 + 审查确认」的组合。**

---

## 2. 冻结明细

- `BASE-1` 冻结提交：`d3c7f7cca1e1f650d7540bcf420c1a7e93705534`
- `CHG-2`（G1-F01…F05 修订）冻结提交：记录于 `docs/status.md` 与 `golden-cases/CHANGELOG.md`
  的对应行（自引用问题：本文件无法包含自身所在提交的 SHA，故由清单指引）。

| caseId | caseVersion | baselineDigest | 变更引用 |
| --- | --- | --- | --- |
| PRESS-01 | v1 | `13b8e0b1b6b9ee0b2e3dd4b230534f5c7bd3478a40ce8e41d31328507b0f548c` | BASE-1 |
| PRESS-02 | v2 | `1c64ff114fd5120463ac0fa059d4388a9aa0b90a5bf24283adce29b74d7868bc` | CHG-2 |
| PRESS-03 | v1 | `1ef340ab86103302a613ed0982f67fcba21c9bfc82171e5cbe1ad1faf7a7d223` | BASE-1 |
| PRESS-04 | v1 | `b848e32bfe0b38cf1f8d8182282e8ebe3d94a2afacdacb13505a8f98e939bd99` | BASE-1 |
| PRESS-05 | v1 | `e00d73825fcb3115a7360c63e92c0fd9cdb7c9a2f9fce5f32073011de661627e` | BASE-1 |
| PRESS-06 | v1 | `0585514e3c42a76123246fa2053c786493facc8e9de59f1d94b3ff1b3a67fe11` | BASE-1 |
| PRESS-07 | v2 | `521864f768965d587eb2c1dd3d46165f49096d0f419699027acb9a913fe5a6e0` | CHG-2 |
| PRESS-08 | v1 | `45af9177f9b62cff5ce599b737357c8aedff934249f7ac5eb24fc6b73a5ff995` | BASE-1 |
| PRESS-09 | v2 | `3f06c79bc05729576f9f0b15619d4e494f698cf1621aa0f7e6ab3d6361028463` | CHG-2 |
| PRESS-10 | v2 | `dbb1e80d0fa4963b2a486e72fdc397d3aa1fa616d2708cc428af33eb67c7fba0` | CHG-2 |
| PRESS-11 | v1 | `e2b0dba29fd51ae0b3d59cbb4256cd6a4bf1a801016dce4c6698673f7927c590` | BASE-1 |
| PRESS-12 | v1 | `40c452a0cac6ccf80fb11e6ae4cf75f0a913aeae08eedc67bdf790687f44336b` | BASE-1 |
| WELD-01 | v1 | `bf7615ff2a312f5ecb7e73b003479d3c582637f4c18c996f23e2c1b7784bc850` | BASE-1 |
| WELD-02 | v1 | `c36a63da46bcc950390c889b65e2693c234fdc2a7d16913e6c46a52faeef36a5` | BASE-1 |
| WELD-03 | v1 | `60cde0dfc5ba9aa387fde915a00396069e2cd679cafc6a916230fb38ddc9d8aa` | BASE-1 |
| WELD-04 | v1 | `291b7b81c0b02c03c5687f53cc6d09c6148045d3a723d77cb9c7bae92f8414de` | BASE-1 |
| WELD-05 | v2 | `68558a295fbae5675560e0a28433a94360df7cd1623d9a1996c5acea2b49e379` | CHG-2 |
| WELD-06 | v1 | `5a0bc6aa0fc87ee1c427c74e61734cbedc777ee1a8cc199be4e7e8fba15328d7` | BASE-1 |
| WELD-07 | v1 | `47552714700dd83fb5c7b9e773d4734e426c872d914d51053016a381beece296` | BASE-1 |
| WELD-08 | v1 | `f5188febf3314c9e19c274713407f95822ae34a425b1e128457b2affea3b3dd4` | BASE-1 |

## 3. 审查确认

| 版本 | 审查方结论 | 确认内容 | 状态 |
| --- | --- | --- | --- |
| `BASE-1`（v1，20 案例） | 结构、L3/L5 分层获得认可；要求定点修订 G1-F01…F05 | 20 案例基本结构 / 独立工艺定义 / 证据分层 | ✅ 已确认 |
| `BASE-2`（v2，修订后） | 待审 | 矩阵统计口径、电平连续性、抖动分层、术语、冻结证据 | ⏳ 待确认 |

> 未经审查确认的版本不得进入 Gate 2。

## 4. 修订摘要（v1 → v2）

| 项 | 变更 | 影响案例 |
| --- | --- | --- |
| G1-F01 | 矩阵真实行数 18（P1–P10 / W1–W8），分类改为 直接观测 7 / 推断 2 / 不可判断 9；新增机器校验 B15 | —（文档） |
| G1-F02 | 补齐 DI-01 复位边沿（3200ms falling），使输入成为物理合法的电平变化流；新增机器校验 B16 | PRESS-02 / PRESS-09 / PRESS-10 |
| G1-F03 | 新增事件层/采集层分层：100ms 轮询通常不捕获 10–20ms 回跳；`SIGNAL_FLICKER` 由派生层产生、采用原始边沿时刻；案例内新增 `flickerLayer` 标注 | PRESS-07 / WELD-05 |
| G1-F04 | 术语：`bottom` falling = 可观测动作区间终点（非产品完成）；`returning` = 推断混合区间；新增与正式字段兼容映射表 | —（文档） |
| G1-F05 | 本冻结记录 + 摘要局限说明；新增机器校验 B18 | —（文档+校验） |

**预期值（expectedCycles / expectedPhases / expectedAnomalies / expectedQuality）
在 v1 → v2 之间没有任何数值变化**：F02 只补复位边沿（不改变区间边界），
F03 只补分层标注与假设文本。修改的是"输入合法性与证据说明"，不是"结论"。
