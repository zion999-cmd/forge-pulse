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
      '总览展示已配置设备的采集在线状态、当前可识别动作、事件与周期统计，以及最近一次正式 OEE 评价（只读）；具体设备与数量取决于当前配置与你被授权的范围（以页面为准）。',
      '「在线」以最近一次与设备的通信为准：采集停止超过一定时间会显示「通信中断 · 数据过期」；页面连得上服务器不代表设备通信正常。',
      '顶部「数据库累计事件 / 累计周期」是数据库里的历史累计；卡片里的「缓冲」和「观测窗口」是另外两种统计范围，三者不需要相等。',
    ],
    actions: [{ label: '前往设备与采集', href: '#/equipment' }],
  },
  {
    id: 'equipment',
    title: '设备与采集：字段与权限',
    pages: ['/equipment'],
    keywords: ['设备', '采集', '点位', '通信', '质量', '规则版本', '诊断', 'unitId'],
    body: [
      '设备视图展示设备身份、通信状态、数据质量、采集点位数量与规则版本；采集诊断在「设备与采集」内。',
      '采集元数据来自正式采集服务；业务数据（事实/周期/OEE）需要该设备的业务权限，没有权限时页面只显示采集信息与提示。',
      '「通信状态」与「最近信号变化」是两件事：设备长时间没有动作但采集仍在正常进行时，通信仍是正常的。',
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
      '「工艺与分析」包含历史事件/周期查询与「生产效率分析（OEE）」；OEE 指标由系统正式评价产出，页面不自行计算。',
      'OEE 评价区分指标结果、数据准备（事实是否齐全）、评价核验（就绪状态/原因码/证据）与历史证据（历史评价与重放校验）。',
      '除 OEE 外的其它分析能力暂未在产品界面提供；请以页面实际可用功能为准。',
    ],
    actions: [{ label: '打开 OEE 看板', href: '#/oee' }],
  },
  {
    id: 'oee',
    title: 'OEE 指标与口径',
    pages: ['/oee'],
    keywords: ['oee', '稼动率', '可用率', '性能', '质量', '指标', '就绪', '数据不足'],
    body: [
      'OEE = 时间稼动率 A × 性能效率 P × 质量合格率 Q，全部来自服务端正式评价（前端不做计算）。',
      '只有状态为「已就绪」时才能作为结论；「估算」「数据不足」会同时给出原因，表示不能当作正式结果。',
      '性能效率偏低常见于"评价窗口远大于已确认周期覆盖"的口径效应，需结合评价窗口与已确认周期数量判断。',
    ],
  },
  {
    id: 'production',
    title: '生产业务：录入与确认',
    pages: ['/production'],
    keywords: ['生产', '事实', '录入', '确认', '周期确认', '产量', '映射'],
    body: [
      '事实需要先提交为草稿，再由另一个具备确认角色的账号确认；正式产量只能通过「周期确认」产生（候选 + 已批准的计数映射）。',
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
      '配置流程：草稿 → 校验 → 由他人独立审批（提交者不能自己批自己）→ 生效；回滚会生成新的回滚版本，历史版本保留。',
      '发布/回滚会校验内容未被改动、且基于最新版本；如果期间有人改过，系统会拒绝并提示刷新后重试。',
      '没有配置查看权限时，页面会明确提示「权限不足」，不会显示成"没有任何设备"。',
    ],
  },
  {
    id: 'copilot',
    title: '助手能做什么、不能做什么',
    keywords: ['助手', 'copilot', '帮助', '能做什么', '权限', '模型'],
    body: [
      '助手只做查询与帮助：它能看到和执行的，都在你当前账号的权限范围内；每次查询由系统校验权限并留下审计记录。',
      '它不写业务事实、不确认产量、不发布/回滚配置、不改权限；这些操作必须在对应工作区由具备角色的人完成。',
      '外部模型未配置时仍可使用基础帮助（页面说明、字段含义、操作步骤、常见错误）；此时不会给出业务分析结论，并会明确提示模型未配置。',
    ],
  },
  {
    id: 'permissions',
    title: '权限与常见拒绝',
    keywords: ['权限', '403', '拒绝', '无权', 'role', 'reader', 'recorder', 'confirmer', 'approver'],
    body: [
      '账号角色分为只读、录入、确认、审批四类；权限按设备范围生效——同一账号在不同设备上的权限可以不同。',
      '常见「权限不足」：没有该设备的配置写权限、缺少录入角色（提交事实）、缺少确认角色（确认周期）、或访问了没被授权的设备。',
      '界面上的按钮禁用只是提示，服务端仍会独立校验。',
    ],
  },
  {
    id: 'errors',
    title: '常见错误与处理',
    keywords: ['错误', '失败', '401', '409', '503', '超时', '不可达', '跨域'],
    body: [
      '「会话已失效」：请重新登录；「权限不足」：当前账号缺少对应角色或设备权限；「冲突」：数据已被他人改动，刷新后重试。',
      '「无法连接服务」通常是服务未启动或地址端口不一致；「跨域被拦截」说明页面地址与服务端允许的地址不一致，请换成一致的地址打开。',
      '「模型未配置」提示表示系统尚未接入外部模型；此时仍可使用基础帮助，但不会给出业务分析结论。',
    ],
  },
  {
    id: 'chain',
    title: '采集链路与数据来源',
    keywords: ['采集', 'collector', '模拟', 'modbus', '数据来源', '模拟器', '现场验证'],
    body: [
      '数据链路：设备（模拟从站或现场 PLC）→ 采集程序 → 服务端事件记录 → 规则计算 → 业务接口 → 界面。',
      '页面顶部同时标注三类来源：数据库类型、采集输入（现场设备/模拟从站）、现场验证状态（已核实/未核实）。',
      '本地联调会同时启动模拟从站与采集程序；正式环境不会自动启动模拟器。',
    ],
  },
  {
    id: 'admin',
    title: '系统管理能做什么',
    pages: ['/admin'],
    keywords: ['管理', '用户', '权限', '授权', '角色', '停用', '口令', '重置', '审计', '管理员'],
    body: [
      '系统管理页支持：查看用户与生效授权、创建账号、停用账号、重置口令（旧会话立即失效）、授予/撤销角色与设备范围，以及按主体/操作/设备/结果检索管理审计。',
      '管理权限独立于业务角色：配置审批者（approver）不自动拥有管理能力；管理角色只在受控的工厂级作用域（PLANT）内有效，设备级的同名角色不会获得管理入口。',
      '安全边界：不能给自己授权、停用或重置；已停用账号不能再授权或重置口令；管理角色（admin/auditor）只能通过受控初始化建立，不能在页面上委派。',
      '所有管理写入都与审计记录在同一事务内提交，失败不会留下半成品；审计查询只显示非敏感字段，不包含口令、令牌或摘要。',
    ],
    actions: [{ label: '前往系统管理', href: '#/admin' }],
  },
]

/**
 * 管理页面上下文（P014）：只为**当前身份已授权**的只读管理能力提供解释，
 * 不新增任何写工具；授权裁定仍在服务端 Gateway/B3。
 */
export const ADMIN_PAGE_CONTEXT = '系统管理（用户与权限、管理审计）——仅解释现有管理能力与权限边界'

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
