/**
 * Copilot 帮助内容（可维护的产品说明；与真实能力定义同源）
 *
 * 纪律：
 *  - 只描述**已实现**的功能与真实能力名称；未实现的分析引擎/管理端操作明确写"未实现/规划中"；
 *  - 不依赖外部模型：模型未配置时也返回可用帮助（服务端直接读取本文件）；
 *  - 与权限相关的说明只描述规则，不代替服务端授权判定。
 */

export interface HelpTopic {
  id: string
  title: string
  /** 命中的页面路由前缀（用于按页给出帮助） */
  pages?: readonly string[]
  keywords: readonly string[]
  body: readonly string[]
  /** 相关操作入口（真实存在的路由/能力） */
  actions?: readonly { label: string; href: string }[]
}

export const HELP_TOPICS: readonly HelpTopic[] = [
  {
    id: 'overview',
    title: '运行总览能看什么',
    pages: ['/overview'],
    keywords: ['总览', '概览', '在线', '状态', '事件', '周期', '首页'],
    body: [
      '总览展示四台设备（压力机 01–03、对焊机 01）的采集在线状态、当前可识别动作、事件与周期统计，以及最近一次正式 OEE 评价（只读）。',
      '「在线」以最近一次通信（Collector 心跳/轮询成功）为准：采集停止超过阈值会显示「通信中断 · 数据过期」，API/SSE 连得上不代表设备通信正常。',
      '顶部「数据库累计事件 / 累计周期」是服务端数据库累计（含历史）；KPI 里的「缓冲」和「观测窗口」是页面侧另外两个口径，三者不需要相等。',
    ],
    actions: [{ label: '前往设备与采集', href: '#/equipment' }],
  },
  {
    id: 'equipment',
    title: '设备与采集：字段与权限',
    pages: ['/equipment'],
    keywords: ['设备', '采集', '点位', '通信', '质量', '规则版本', '诊断', 'unitId'],
    body: [
      '设备视图展示设备身份、通信状态、数据质量、采集点位数量与规则版本；采集诊断在 /equipment/diagnostics。',
      '采集元数据来自正式采集接口；业务数据（事实/周期/OEE）需要该设备的业务读权限，无权限时页面只显示采集元数据与提示。',
      '通信状态与「最近信号变化」是两个概念：设备静止但轮询正常时通信仍为正常，只是长时间没有信号变化。',
    ],
    actions: [
      { label: '采集诊断', href: '#/equipment/diagnostics' },
      { label: '生产业务', href: '#/production' },
    ],
  },
  {
    id: 'analysis',
    title: '工艺与分析：历史、OEE 与扩展',
    pages: ['/analysis'],
    keywords: ['分析', '历史', 'OEE', '评价', 'replay', '重放', '周期', '阶段'],
    body: [
      '「工艺与分析」包含历史事件/周期查询与正式的「生产效率分析（OEE）」；OEE 指标只由服务端正式评价产出。',
      'OEE 评价区分指标结果、数据准备（事实是否齐全）、评价核验（readiness/reasonCodes/证据）与历史证据（历史评价与 Replay）。',
      '停机损失、可靠性、质量、能耗等分析引擎尚未实现，页面只展示扩展契约，不提供可点击的假模块。',
    ],
    actions: [{ label: '打开 OEE 看板', href: '#/oee' }],
  },
  {
    id: 'oee',
    title: 'OEE 指标与口径',
    pages: ['/oee'],
    keywords: ['oee', '稼动率', '可用率', '性能', '质量', '指标', 'readiness', '数据不足'],
    body: [
      'OEE = 时间稼动率 A × 性能效率 P × 质量合格率 Q，全部来自服务端正式评价（前端不做计算）。',
      'ready=READY 才能作为结论；ESTIMATED/INSUFFICIENT_DATA 会同时给出原因码，表示数据不足或估算，不是"可用结果"。',
      '性能效率偏低常见于"评价窗口远大于已确认周期覆盖"的口径效应，需结合评价窗口与已确认周期数量判断。',
    ],
  },
  {
    id: 'production',
    title: '生产业务：录入与确认',
    pages: ['/production'],
    keywords: ['生产', '事实', '录入', '确认', '周期确认', '产量', '映射'],
    body: [
      '事实需要先提交为 DRAFT，再由**另一个**具备 confirmer 角色的主体确认；正式产量只能通过「周期确认」产生（候选 + 已批准计数映射）。',
      '没有对应角色时写按钮会被禁用并说明原因；服务端仍会再次校验并拒绝越权请求。',
      '模拟采集产生的周期不会自动变成正式产量，也不会改写既有 OEE 评价。',
    ],
  },
  {
    id: 'governance',
    title: '配置与治理：草稿、审批、回滚',
    pages: ['/governance'],
    keywords: ['配置', '草稿', '审批', '生效', '回滚', '版本'],
    body: [
      '配置流程：草稿 → 校验 → 独立审批（提交者不得自审自批）→ 生效；回滚会生成新的 rollback 版本，历史版本保留。',
      '发布/回滚需要显式内容摘要与并发基线；基线过期或摘要不符会返回 409 并说明原因。',
      '无配置读权限时页面显示「权限不足（403）」，不会显示成"没有任何设备"。',
    ],
  },
  {
    id: 'copilot',
    title: '助手能做什么、不能做什么',
    keywords: ['助手', 'copilot', '帮助', '能做什么', '权限', '模型'],
    body: [
      '助手是**只读**查询与帮助入口：按你当前的 RBAC 角色与设备作用域发现可用能力，经服务端 Gateway 执行并写审计。',
      '它不写业务事实、不确认产量、不发布/回滚配置、不改权限；这些操作必须在对应工作区由具备角色的人完成。',
      '外部模型未配置时仍可使用基础帮助（页面说明、字段含义、操作步骤、常见错误）；业务分析不会伪造结果，会明确提示模型不可用。',
    ],
  },
  {
    id: 'permissions',
    title: '权限与常见拒绝',
    keywords: ['权限', '403', '拒绝', '无权', 'role', 'reader', 'recorder', 'confirmer', 'approver'],
    body: [
      '角色：reader（只读）、recorder（录入事实）、confirmer（确认事实/周期）、approver（审批配置与策略）；权限按**设备作用域**生效。',
      '常见 403：配置草稿 CONFIG_SCOPE_INSUFFICIENT、事实提交 FACT_ENTRY_AUTH_FAILED（缺 recorder）、周期确认 CYCLE_AUTH_FAILED（缺 confirmer）、越权设备 METRIC_AUTH_FAILED。',
      '界面上的按钮禁用只是提示，服务端仍会独立校验。',
    ],
  },
  {
    id: 'errors',
    title: '常见错误与处理',
    keywords: ['错误', '失败', '401', '409', '503', '超时', '不可达', '跨域'],
    body: [
      '401：会话失效，请重新登录；403：权限不足（缺少角色或设备作用域）；409：并发/版本冲突（刷新后重试）。',
      '「后端不可达」= API 未启动或端口不符；「跨域被拦截」= 页面来源不在服务端白名单，请用与服务端一致的地址打开。',
      '助手返回 503：外部模型未配置（需要服务端 COPILOT_* 环境变量）；此时基础帮助仍可用。',
    ],
  },
  {
    id: 'chain',
    title: '采集链路与数据来源',
    keywords: ['采集', 'collector', '模拟', 'modbus', '数据来源', '模拟器', '现场验证'],
    body: [
      '数据链路：Modbus TCP（模拟从站或现场 PLC）→ Collector → HTTP Ingest → 事件账本 → 规则派生 → 业务 API → 界面。',
      '页面顶部同时标注三类来源：数据库（PostgreSQL/SQLite 本地开发）、采集输入（现场设备/模拟从站）、现场验证状态（已核实/未核实）。',
      '本地联调用 `npm run start -- --with-sim`；正式环境不会自动启动模拟器。',
    ],
  },
]

export function topicsForPage(path: string): HelpTopic[] {
  const normalized = path.split('?')[0] || '/'
  return HELP_TOPICS.filter((topic) => (topic.pages ?? []).some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)))
}

/** 简单关键词命中：返回按命中数排序的主题（不调用模型） */
export function matchTopics(question: string, limit = 3): HelpTopic[] {
  const text = question.toLowerCase()
  const scored = HELP_TOPICS.map((topic) => {
    let score = 0
    for (const keyword of topic.keywords) if (text.includes(keyword.toLowerCase())) score += 1
    if (text.includes(topic.title.toLowerCase())) score += 2
    return { topic, score }
  })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map((entry) => entry.topic)
}

export function helpAnswer(topic: HelpTopic): string {
  const lines = [`${topic.title}`, ...topic.body.map((line) => `· ${line}`)]
  return lines.join('\n')
}
