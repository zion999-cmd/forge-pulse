/**
 * 错误分类（P005.3 工作包 A3）
 *
 * 每个错误码都有稳定语义：
 *  - retryable：是否可自动重试（采集端队列会保留重投）
 *  - affectsData：是否影响事实/派生数据的完整性
 *  - needsHuman：是否需要人工介入（而不是自动恢复）
 *
 * 约定：日志里只写 `errorCode` 与短消息，敏感细节（连接串、令牌）不进日志。
 */

export type ErrorDomain =
  | 'acquisition.comm'
  | 'acquisition.data'
  | 'queue'
  | 'database'
  | 'rule'
  | 'config'
  | 'replay'
  | 'process'
  | 'business'
  | 'lifecycle'
  | 'api'

export interface ErrorDefinition {
  domain: ErrorDomain
  retryable: boolean
  affectsData: boolean
  needsHuman: boolean
  description: string
}

export const ERROR_CATALOG = {
  // 采集通信
  ACQ_COMM_TIMEOUT: { domain: 'acquisition.comm', retryable: true, affectsData: true, needsHuman: false, description: 'Modbus 读取超时' },
  ACQ_COMM_REFUSED: { domain: 'acquisition.comm', retryable: true, affectsData: true, needsHuman: false, description: '端点拒绝连接' },
  ACQ_COMM_EXCEPTION: { domain: 'acquisition.comm', retryable: true, affectsData: true, needsHuman: false, description: '从站返回异常响应' },
  ACQ_COMM_OFFLINE: { domain: 'acquisition.comm', retryable: true, affectsData: true, needsHuman: true, description: '连续失败判定为通信中断' },
  ACQ_SIGNAL_FLICKER: { domain: 'acquisition.data', retryable: false, affectsData: true, needsHuman: false, description: '信号抖动（已去抖）' },
  ACQ_SIGNAL_UNBOUND: { domain: 'acquisition.data', retryable: false, affectsData: true, needsHuman: true, description: '点位缺少活动绑定' },

  // 队列
  QUEUE_CORRUPTED: { domain: 'queue', retryable: false, affectsData: true, needsHuman: true, description: '队列文件损坏（已隔离）' },
  QUEUE_PERSIST_FAILED: { domain: 'queue', retryable: true, affectsData: true, needsHuman: true, description: '队列写盘失败' },
  QUEUE_OVERFLOW: { domain: 'queue', retryable: false, affectsData: true, needsHuman: true, description: '队列容量溢出丢弃事件' },
  QUEUE_FLUSH_FAILED: { domain: 'queue', retryable: true, affectsData: true, needsHuman: false, description: '批次投递失败（保留重试）' },
  QUEUE_ACK_MISSING: { domain: 'queue', retryable: true, affectsData: true, needsHuman: false, description: '服务端未返回逐条确认' },
  QUEUE_OWNER_CONFLICT: { domain: 'queue', retryable: false, affectsData: true, needsHuman: true, description: '同一队列文件已被其他 collector 进程持有（本进程只读，避免覆盖未投递事件）' },
  QUEUE_OWNER_STALE_LOCK: { domain: 'queue', retryable: false, affectsData: true, needsHuman: true, description: '队列所有权锁的持有进程已不存在：拒绝启动，由受控运维流程确认后人工清理锁文件（不自动接管）' },
  QUEUE_OWNER_LOCK_UNREADABLE: { domain: 'queue', retryable: false, affectsData: true, needsHuman: true, description: '队列所有权锁存在但无法读取持有者 PID（拒绝启动，不删除锁文件）' },
  QUEUE_OWNER_LOCK_FAILED: { domain: 'queue', retryable: true, affectsData: false, needsHuman: true, description: '队列所有权锁获取失败（进入只读保护）' },

  // 数据库
  DB_UNAVAILABLE: { domain: 'database', retryable: true, affectsData: true, needsHuman: true, description: '数据库不可用' },
  DB_TX_FAILED: { domain: 'database', retryable: true, affectsData: true, needsHuman: false, description: '事务提交/回滚失败' },
  DB_CONSTRAINT: { domain: 'database', retryable: false, affectsData: false, needsHuman: false, description: '唯一/外键约束冲突（幂等或配置错误）' },
  DB_MIGRATION_FAILED: { domain: 'database', retryable: false, affectsData: false, needsHuman: true, description: '迁移执行失败' },

  // 规则
  RULE_BUILD_FAILED: { domain: 'rule', retryable: false, affectsData: false, needsHuman: true, description: '规则构造失败（配置不可用）' },
  RULE_EXEC_FAILED: { domain: 'rule', retryable: false, affectsData: true, needsHuman: true, description: '规则计算异常' },

  // 配置
  CONFIG_INVALID: { domain: 'config', retryable: false, affectsData: false, needsHuman: true, description: '配置校验失败' },
  CONFIG_ACTIVATE_FAILED: { domain: 'config', retryable: false, affectsData: false, needsHuman: true, description: '配置生效失败' },
  CONFIG_AUDIT_FAILED: { domain: 'config', retryable: false, affectsData: false, needsHuman: true, description: '配置审计写入失败（已阻止生效）' },

  // Replay
  REPLAY_INVALID_REQUEST: { domain: 'replay', retryable: false, affectsData: false, needsHuman: false, description: 'Replay 参数非法' },
  REPLAY_NOT_FOUND: { domain: 'replay', retryable: false, affectsData: false, needsHuman: false, description: 'Replay 不存在' },
  REPLAY_RANGE_TOO_LARGE: { domain: 'replay', retryable: false, affectsData: false, needsHuman: false, description: 'Replay 事件范围超出上限' },
  REPLAY_ISOLATION_BROKEN: { domain: 'replay', retryable: false, affectsData: true, needsHuman: true, description: 'Replay 试图写入生产数据（已阻断）' },
  REPLAY_NOT_REPRODUCIBLE: { domain: 'replay', retryable: false, affectsData: false, needsHuman: true, description: 'Manifest 缺少重跑所需参数（不猜测）' },
  REPLAY_REQUEST_MISMATCH: { domain: 'replay', retryable: false, affectsData: false, needsHuman: true, description: 'Replay 请求与原记录不一致（区间/水位/版本/策略）' },
  REPLAY_REQUEST_UNVERIFIABLE: { domain: 'replay', retryable: false, affectsData: false, needsHuman: true, description: '历史 Replay 缺少请求签名且无法完整重建，拒绝复用' },
  REPLAY_SNAPSHOT_UNAVAILABLE: { domain: 'replay', retryable: false, affectsData: false, needsHuman: true, description: 'Manifest 未建立输入快照，无法判定漂移' },
  PROCESS_SHADOW_INPUT_MISMATCH: { domain: 'process', retryable: false, affectsData: false, needsHuman: true, description: '影子任务恢复证据与任务身份(inputDigest)不一致' },
  PROCESS_SHADOW_NEEDS_ATTENTION: { domain: 'process', retryable: false, affectsData: false, needsHuman: true, description: '影子任务重试耗尽，需人工恢复' },
  REPLAY_INPUT_DRIFT: { domain: 'replay', retryable: false, affectsData: false, needsHuman: true, description: 'Replay 输入事件与 Manifest 不一致（已保留原记录）' },
  REPLAY_EXEC_FAILED: { domain: 'replay', retryable: true, affectsData: false, needsHuman: true, description: 'Replay 执行失败' },

  // 业务事实账本（P010 W5-B2：提交/修订链/幂等/CAS/分叉/完整性）
  FACT_INVALID: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '业务事实 Envelope/载荷校验失败' },
  FACT_NOT_FOUND: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '业务事实或修订链不存在' },
  FACT_IDEMPOTENCY_CONFLICT: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '同一幂等键对应不同内容' },
  FACT_REVISION_CONFLICT: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: 'expectedRevision/链尾/revision 单调性不符（并发或跳号）' },
  FACT_FORK_REJECTED: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '同一前驱被并发分叉取代（已存在后继）' },
  FACT_ID_REUSED: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '修订复用了既有 factId（必须新 factId）' },
  FACT_PREVIOUS_NOT_FOUND: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '声明的前驱事实不存在' },
  FACT_CHAIN_IDENTITY_MISMATCH: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '修订链改变了设备或事实类型（禁止借 replacesFactId 占有他设备链）' },
  FACT_WRITE_REQUIRES_TRANSACTION: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '事实写入未在受控事务内执行（编程错误，禁止绕过 withFactTransaction）' },
  AUTH_UNAUTHENTICATED: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '缺少/无效/过期/吊销的 Bearer 凭据（fail-closed）' },
  AUTH_PRINCIPAL_DISABLED: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '主体已禁用' },
  AUTH_CREDENTIAL_EXPIRED: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '凭据已过期' },
  AUTH_CREDENTIAL_REVOKED: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '凭据已吊销' },
  AUTH_CREDENTIAL_WEAK: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '凭据熵低于 128 位（拒绝创建）' },
  AUTH_FORBIDDEN: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '角色/操作不被允许' },
  AUTH_SCOPE_FORBIDDEN: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '作用域不包含目标设备' },
  AUTH_SCOPE_UNRESOLVABLE: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '作用域无法从数据库解析（缺失/歧义/PLANT 默认拒绝）' },
  AUTH_ACTOR_MISMATCH: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '事实身份字段与认证主体不一致（禁止冒充）' },
  AUTH_ACTOR_UNTRUSTED: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: 'actor 未由 authenticate() 签发（禁止伪造 actor 绕过认证）' },
  AUTH_STALE_ACTOR: { domain: 'business', retryable: true, affectsData: false, needsHuman: false, description: '认证时刻与判定时刻不一致（需重新认证，禁止凭过期判断写入）' },
  AUTH_CONFIRMATION_REQUIRED: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '提交/修订试图直接产生 CONFIRMED 事实（必须走独立确认流程）' },
  AUTH_CHAIN_FACT_NOT_FOUND: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '确认/拒绝缺少链上事实或链不存在' },
  AUTH_TEST_GATE_INVALID: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: 'test:* 闸门使用非真实连接派生的数据库身份（伪造 gate）' },
  AUTH_CHAIN_FACT_UNREADABLE: { domain: 'business', retryable: false, affectsData: true, needsHuman: true, description: '确认目标事实链内容不可读/摘要校验失败（fail-closed）' },
  AUTH_TARGET_MISMATCH: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '声明设备与事实链真实设备不一致（授权以库内真值为准）' },
  AUTH_TARGET_STATE_INVALID: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '目标链尾状态不允许确认/拒绝（如已确认、已拒绝、已取代）' },
  BUSINESS_AUDIT_FAILED: { domain: 'business', retryable: true, affectsData: true, needsHuman: true, description: '业务审计写入失败（成功写入必须整体回滚）' },
  AUTH_DUTY_SEPARATION: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '违反职责分离（录入≠确认 / 批准≠确认）' },
  FACT_WRITE_INTEGRITY_FAILED: { domain: 'business', retryable: false, affectsData: true, needsHuman: true, description: '写入已发生但回读缺失/内容不一致（事务整体回滚，禁止半提交）' },
  FACT_CONTENT_TAMPERED: { domain: 'business', retryable: false, affectsData: true, needsHuman: true, description: '历史事实内容与固化摘要不一致（禁止静默信任）' },
  CYCLE_AUTH_FAILED: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '周期确认认证/授权/职责分离失败' },
  CYCLE_CANDIDATE_NOT_FOUND: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '候选引用在持久化派生数据中不存在' },
  CYCLE_CANDIDATE_INVALID: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '候选不满足契约（非 cycle/设备不符/状态不可用/数量非法）' },
  CYCLE_CANDIDATE_DIGEST_MISSING: { domain: 'business', retryable: false, affectsData: true, needsHuman: true, description: '候选缺少内容摘要（无法证明派生内容未被改写）' },
  CYCLE_CANDIDATE_DIGEST_MALFORMED: { domain: 'business', retryable: false, affectsData: true, needsHuman: true, description: '候选摘要畸形（非 64 位小写十六进制）' },
  CYCLE_CANDIDATE_DIGEST_MISMATCH: { domain: 'business', retryable: false, affectsData: true, needsHuman: true, description: '候选内容与 P009 固化摘要不一致（payload 被改写）' },
  CYCLE_CANDIDATE_PAYLOAD_UNREADABLE: { domain: 'business', retryable: false, affectsData: true, needsHuman: true, description: '候选 payload 无法反序列化' },
  CYCLE_CANDIDATE_IDENTITY_MISMATCH: { domain: 'business', retryable: false, affectsData: true, needsHuman: true, description: '候选身份字段与 payload/derived_key 不一致' },
  CYCLE_CANDIDATE_STALE_REVISION: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '引用的不是最新 revision（历史 revision 不得作为当前候选）' },
  CYCLE_CANDIDATE_OUT_OF_WINDOW: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '候选不在本次确认窗口内' },
  CYCLE_CANDIDATE_ALREADY_CONFIRMED: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '同一物理周期已被另一份正式产量确认（跨请求防重）' },
  CYCLE_CORRECTION_REQUIRED: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '同一候选身份已被正式计入（claim 唯一约束）：需要走正式更正流程，不得重新计数' },
  COUNT_MAPPING_AUTH_FAILED: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '计数映射发布认证/授权失败（需 approver + 设备 scope）' },
  COUNT_MAPPING_INVALID: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '计数映射内容非法（数量/单位/槽位/批准证据缺失）' },
  COUNT_MAPPING_PUBLISH_CONFLICT: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '计数映射版本不可变：同 (mappingId,version) 内容不同' },
  CYCLE_MAPPING_SOURCE_UNAVAILABLE: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '未配置持久化计数映射来源（生产默认 fail-closed）' },
  CYCLE_MAPPING_NOT_FOUND: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '计数映射不存在或引用不符' },
  CYCLE_MAPPING_NOT_APPROVED: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '计数映射未批准（缺批准人或批准时间）' },
  CYCLE_MAPPING_INVALID: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '计数映射数量/单位/槽位/版本非法' },
  CYCLE_MAPPING_NOT_APPLICABLE: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '计数映射不适用于本设备或本次候选范围' },
  CYCLE_MAPPING_CONTENT_MISMATCH: { domain: 'business', retryable: false, affectsData: true, needsHuman: true, description: '计数映射内容与其固化摘要不一致（拒绝被篡改的映射）' },
  CYCLE_DUTY_SEPARATION: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '周期确认人不得是映射批准人或冒称他人' },
  CYCLE_CONFIRMATION_REJECTED: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: 'W4 周期确认契约拒绝（候选/映射/确认要素不满足）' },
  CYCLE_WRITE_CONFLICT: { domain: 'business', retryable: false, affectsData: false, needsHuman: true, description: '周期确认事实写入冲突（幂等键异内容/修订/分叉）' },
  CYCLE_WINDOW_INVALID: { domain: 'business', retryable: false, affectsData: false, needsHuman: false, description: '确认窗口非法' },
  FACT_SUPERSESSION_MISSING: { domain: 'business', retryable: false, affectsData: true, needsHuman: true, description: '修订链缺少 supersession 元数据（前驱未标记为被取代，禁止静默按当前有效采用）' },

  // 生命周期 / API
  LIFE_SHUTDOWN: { domain: 'lifecycle', retryable: false, affectsData: false, needsHuman: false, description: '进程收到退出信号' },
  LIFE_DEPENDENCY_UNHEALTHY: { domain: 'lifecycle', retryable: true, affectsData: false, needsHuman: true, description: '启动依赖检查失败' },
  API_INVALID_REQUEST: { domain: 'api', retryable: false, affectsData: false, needsHuman: false, description: '请求参数非法' },
} as const satisfies Record<string, ErrorDefinition>

export type ErrorCode = keyof typeof ERROR_CATALOG

export function describeError(code: ErrorCode): ErrorDefinition {
  return ERROR_CATALOG[code]
}

/** 从驱动异常推断稳定错误码（只做保守映射，未知一律 DB_TX_FAILED / ACQ_COMM_TIMEOUT） */
export function classifyDatabaseError(err: unknown): ErrorCode {
  const text = String((err as Error)?.message ?? err).toLowerCase()
  const pgCode = (err as { code?: string })?.code
  if (pgCode === '23505' || pgCode === '23503' || pgCode === '23514') return 'DB_CONSTRAINT'
  if (text.includes('econnrefused') || text.includes('connection terminated') || text.includes('timeout') || text.includes('server closed')) {
    return 'DB_UNAVAILABLE'
  }
  if (text.includes('password authentication') || text.includes('does not exist')) return 'DB_UNAVAILABLE'
  return 'DB_TX_FAILED'
}

export function classifyModbusError(err: unknown): ErrorCode {
  const text = String((err as Error)?.message ?? err).toLowerCase()
  if (text.includes('exception')) return 'ACQ_COMM_EXCEPTION'
  if (text.includes('econnrefused') || text.includes('refused')) return 'ACQ_COMM_REFUSED'
  if (text.includes('timeout') || text.includes('timed out')) return 'ACQ_COMM_TIMEOUT'
  return 'ACQ_COMM_TIMEOUT'
}
