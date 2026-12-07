# UI 一致性与可用性整改报告（P012 收口）

基线：`0f39a55`（UI 取证基线）。整改后按同一脚本、同一数据库、同一账号重新取证，见
`docs/screenshots/ui-review-after/`（基线：`docs/screenshots/ui-review/`）。

## 1. 公共状态与权限呈现

| 变更 | 文件 | 说明 |
| --- | --- | --- |
| 新增授权判定（只读镜像 B3） | `src/auth/useAuthz.ts` | 输入只来自 `/api/v1/auth/session` 的角色与作用域；`LINE` 等无法在前端安全展开的作用域 **fail-closed**；会话未就绪一律不放行。角色→动作映射与 `server/src/business/identity.ts` 的 `ACTION_ROLES` 对齐（服务端仍是唯一裁决者）。 |
| 写按钮按真实授权禁用 | `src/components/business/BusinessPanels.tsx` | 事实提交（`fact.submit`）、事实确认/拒绝（`fact.confirm`）、周期确认（`cycle.confirm`）在无权时禁用并显示原因；服务端 B3 校验不变。 |
| 403 不再降级为空/离线 | `src/pages/ConfigWorkbench/index.tsx`、`src/components/config/StructuredConfigEditor.tsx` | 版本/运行态查询按 `loadState` 区分 `ok / forbidden / error`；403 显示「权限不足（403）…」，不再显示「配置中没有任何设备 / 尚未加载版本」。 |
| 设备清单加载态 | `src/pages/Equipment/index.tsx` | 区分 `loading`（正在加载，不是离线）/ `offline`（明确报错并带 `lastError`）/ `empty`（已连接但无设备）。 |

## 2. 设备与生产页面一致性

- **设备 ID 一致性（真实缺陷修复）**：`src/pages/PressDetail/index.tsx` 原先用
  `snapshot.equipment.find(kind==='press')?.config.id ?? 'press01'`，在 `/equipment/press02`、`/press/press02`
  上可能展示 **press01** 的事实。现改为使用**当前路由解析出的设备**，实测：
  `/equipment/press02 → /business/equipment/press02/facts`、`/press/press02 → …/press02/facts`。
- `src/pages/Overview/index.tsx` 的 OEE 面板不再回落到 `press01`（无设备时不查询）。
- **采集元数据 vs 业务数据**：`/equipment/:id` 详情保留旧采集 API 的元数据（按现有契约不按作用域过滤），
  但当账号在该设备无 `fact.read` 时显示
  「本页的采集元数据（通信状态/数据质量/点位数/规则版本）来自正式采集 API；业务数据（事实/周期/OEE）对当前账号不可读」。
  **未修改旧采集 API 的授权范围**（契约变更需先做冲突与影响分析，见 §5）。
- 「生产业务」设备下拉仍列出全部 4 台（现状记录），越权设备上的写操作按钮按授权禁用、服务端仍 403。

## 3. 运行状态与数据来源语义

- 新增 `src/app/runtimeInfo.ts`：读取 `dist/fp-runtime.json`（`apiBase / dbKind / dbTarget`，由 `scripts/start.sh` 写入）。
- 新增 `src/components/ui/DataSourceChips.tsx`：**分开**呈现「数据库来源 / 采集输入来源 / 现场验证」三件事，
  任一未知即显示"未知"，不再因为连 PostgreSQL 就暗示真实 PLC，也不因为用模拟从站就把正式 API 数据统称"演示数据"。
- 替换 `演示数据 / 均为模拟数据` 文案：`Overview`、`History`、`PressDetail`、`WelderDetail`、`Diagnostics`、`ConfigWorkbench`。
- `scripts/start.sh` 的 `fp-runtime.json` 增加 `dbKind/dbTarget`（页面据此显示数据库来源，不再猜测）。
- 视频/趋势图为空时：`Overview` 增加空态判据（窗口内事件合计为 0 时显示「最近 5 分钟窗口内没有采集事件…不绘制推测曲线」）。
  当前验收库窗口内有事件，故该空态未触发（见 §5 剩余项）。

## 4. 页面与导航

- **运行总览**：移除「生产业务数据准备」「周期确认」两个写操作面板（能力保留在「生产业务」工作区），
  改为摘要 + 跳转入口（`data-testid=overview-production-link`）；`OeePanel` 保留（只读）。
- **导航失效目标**：`LEGACY_ROUTES` 中「采集诊断」指向 `/equipment/diagnostics`，`EquipmentDetailRoute` 内部已处理
  `id === 'diagnostics'`；本轮**新增该路由的取证**（`02-equipment-detail/d5-equipment-diagnostics.png`），确认不是 404。
- **Markdown 原始语法**：`src/pages/Migration/index.tsx` 去除 `**`；`Copilot` 页面的 `**只**` 文案改为正文样式。
- **顶栏菜单**：`src/components/AppShell.tsx` 增加点击外部关闭、`Escape` 关闭、路由变化自动收起，并提升 `z-index`。
  取证：`i2-header-dropdown-close` 由基线的「未关闭」变为「正常」。
- **Copilot**：Registry 与业务能力目录收进 `details[data-testid=copilot-advanced]`「高级（工程诊断）」，默认收起；
  自然语言入口与手动 Gateway 调用保持不变（工程诊断能力未删除）。

## 5. 响应式

- 新增全局约束（`src/styles/index.css`）：`.panel select/input/textarea { max-width: 100% }`，修复 390px 下 `<select>`
  撑出视口的问题。
- 顶栏导航在 <640px 改为换行（原为隐藏滚动条横向滚动）：390px 下 **7/7 入口可见**。
- 整改后实测（`scrollWidth`）：`/overview`、`/equipment`、`/production`、`/copilot` 在 390×844 均为 `390`（无横向溢出）。

## 6. 整改映射（O1–O14）

| 编号 | 结论 | 处理 |
| --- | --- | --- |
| O1 配置治理 403 显示成"无设备" | **已修复** | `loadState` 区分 403/错误/空；`StructuredConfigEditor` 增加 `forbidden` |
| O2 只读账号可见启用态写按钮 | **已修复** | `useAuthz` + 三个写面板按授权禁用并说明；总览写入口移除 |
| O3 总览「演示数据」徽标与 PG 数据源矛盾 | **已修复** | 改为 `DataSourceChips`（数据库/输入/验证三要素） |
| O4 旧页面声明"均为模拟数据" | **已修复** | `PressDetail/WelderDetail/History/Diagnostics` 文案与徽标改为三要素 |
| O5 迁移页显示 `**` | **已修复** | 去除 Markdown 星号 |
| O6 下拉点击外部不关闭 | **已修复** | 外部点击 / Escape / 路由变化关闭 |
| O7 390 总览横向溢出 | **已修复** | 控件 `max-width:100%`；实测 `scrollWidth=390` |
| O8 390 导航仅 3/7 | **已修复** | 小屏换行；实测 7/7 可见 |
| O9 越权设备采集元数据可见 | **保留现状 + 明确说明**（业务 403 不变） | 未改旧采集 API 授权（契约变更需决策）；详情页增加"业务数据不可读"说明 |
| O10 生产设备下拉列出全部设备 | **保留现状**（写操作按授权禁用） | 下拉过滤需产品决策（是否隐藏 vs 明确标注不可操作） |
| O11 水合期误报"离线/设备不存在" | **已修复** | 加载态与离线/空态分离 |
| O12 OEE 403 有说明（对照） | **保持** | 未改动 |
| O13 无评价窗口 404 + 提示 | **保持** | 未改动 |
| O14 趋势图空白无占位 | **部分修复（待复核）** | 已加空态判据；当前库窗口内事件非 0，空态未触发，图表仍显示为平坦空白 —— 需确认 ECharts 轴范围/采样口径 |

## 7. 回归

```
npx tsc -b                           PASS
npx tsc -p server/tsconfig.json      PASS
npm run lint                         PASS（无新增 error）
npm run build                        PASS
capture-ui-review（整改后）           48 张 / 22 路由；控制台错误 0；静态资源失败 0
verify:login.closure reader          6/6（登录 200 / Cookie / 刷新恢复 / press02 与写 403）
verify:login.closure confirmer       5/6（A4 "写 403" 断言面向只读账号；confirmer 的 press02 读为 404=无评价，
                                         事实提交仍 403=缺 recorder，属预期，非缺陷）
```

## 8. 剩余阻断与影响

1. **O14 趋势图空白**：空态判据已加，但当前数据下未触发；需要确认图表 x 轴窗口与 `trend` 采样口径（可能为窗口外数据）。
2. **O9/O10 契约决策**：旧采集 API（`/api/v1/equipment*`）按现有契约不按设备作用域过滤，前端只做如实标注；
   若要收紧需评估对既有集成与诊断能力的破坏性影响（本轮未改）。
3. **写操作合法路径的浏览器取证**：只读账号下写操作均为禁用/403；具备写权限账号（`acct:confirmer`）的完整写流程
   本轮未做页面级取证（登录闭环已验证会话与读权限路径）。
4. 真实模型 Copilot、现场 PLC 仍为环境限制（未采购 / 未联调）。
