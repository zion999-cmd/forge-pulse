/**
 * P010 W5-B7 · 设备运营业务 HTTP API
 *
 * 职责边界（**严格薄层**）：
 *  - 只做 HTTP 适配：参数解析/校验、B3 认证与设备 scope 授权、DTO 组织、错误码→HTTP 状态映射；
 *  - **不复制任何业务规则**：读走 `BusinessOperationsViewService`（B5），
 *    写走 `CycleConfirmationService`（B6，V2 生产契约 + claim 唯一约束 + 同事务审计）；
 *  - 不提供任何"绕过业务服务直写数据库"的入口；
 *  - 响应携带业务原因（`issues`）、证据引用（`evidence`/`facts[].contentDigest`）与稳定 DTO，
 *    供 Dashboard 与未来 AI Copilot 复用同一业务入口（能力清单见 `/api/v1/business/capabilities`）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { CopilotError, copilotConfigFromEnv, requestPlan } from '../copilot/model'
import { auditPlanRejection, composeAnswer, discoverCapabilities, executePlan, validatePlanCalls } from '../copilot/agent'
import { HELP_TOPICS, helpAnswer, matchTopics, topicsForPage } from '../copilot/help'
import type { SqlDatabase } from '../db/database'
import type { BusinessAction } from './../business/identity'
import { IdentityRepository, type AuthenticatedActor } from '../business/identity'
import { checkOriginAndCsrf, resolveCredential, sessionTokenFromRequest, type AuthHttpDeps } from '../auth/http'
import { AdminService } from '../business/admin'
import { SessionService } from '../auth/session'
import { verifyProcessDerivedRevision } from '../process/derivedIntegrity'
import {
  BusinessOperationsViewService,
  type OperationsQuery,
  type OperationsViewBase,
  type OperationsViewsBundle,
} from '../business/operationsView'
import { CycleConfirmationService, type CycleCandidateRef, type CycleConfirmationErrorCode } from '../business/cycleConfirmation'
import { MetricEvaluationService, type MetricEvaluationErrorCode, type OeeEvaluationRequest } from '../business/metricEvaluation'
import type { EvaluationPolicyRefs } from '../business/evaluationInputs'
import { MetricReplayService, type ReplayErrorCode } from '../business/metricReplay'
import { CapabilityGateway, type GatewayErrorCode } from '../capabilities/gateway'
import { BusinessAuditService } from '../business/audit'
import { currentContext } from '../observability/logger'
import { BusinessFactEntryService, ENTRY_FACT_KINDS, type FactEntryErrorCode } from '../business/factEntry'
import { ConfigWorkbenchService, type ConfigWorkbenchErrorCode } from '../config/workbench'
import { ConfigReleaseService, type ConfigReleaseErrorCode } from '../config/release'
import { ConfigSimulationService } from '../config/simulate'
import { PolicyReleaseService } from '../business/policyRelease'
import { IntegrationService } from '../integrations/service'
import type { RuntimeConfigSink } from '../config/runtime'
import { CountMappingPublisher } from '../business/countMapping'
import { SnapshotStore, type PublishSnapshotInput } from '../process/store'
import type { CapabilityRegistry } from '../capabilities/registry'

import { CONTRACT_VERSION } from '../../../src/models/contract'
import type { ApiErrorCode } from '../../../src/models/contract'

/* ------------------------------------------------------------------ */
/* 能力清单（Dashboard / Copilot 共用的调用契约）                      */
/* ------------------------------------------------------------------ */

export interface BusinessCapability {
  /** 稳定能力名（不得随实现改名） */
  name: string
  method: 'GET' | 'POST'
  path: string
  mutation: boolean
  /** 所需 B3 动作与 scope 类型 */
  permission: { action: BusinessAction; scope: 'EQUIPMENT' }
  /** 输入契约（字段 + 必填 + 说明） */
  input: readonly { field: string; required: boolean; type: string; note: string }[]
  /** 输出契约（关键字段） */
  output: readonly string[]
  /** 可能返回的业务错误码（HTTP 状态由 `businessErrorStatus()` 映射） */
  errorCodes: readonly string[]
}

export const BUSINESS_CAPABILITIES: readonly BusinessCapability[] = [
  {
    name: 'equipment.operations.describeAll',
    method: 'GET',
    path: '/api/v1/business/equipment/:equipmentId/operations',
    mutation: false,
    permission: { action: 'fact.read', scope: 'EQUIPMENT' },
    input: [
      { field: 'from', required: true, type: 'epochMs', note: '半开窗口起点 [from, to)' },
      { field: 'to', required: true, type: 'epochMs', note: '半开窗口终点' },
      { field: 'at', required: false, type: 'epochMs', note: '授权判定时刻（默认服务端当前时刻）' },
    ],
    output: ['views.operatingState', 'views.downtime', 'views.shifts', 'views.productionContext', 'views.idealCycle'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'not_found', 'integrity_failed'],
  },
  {
    name: 'equipment.operations.state',
    method: 'GET',
    path: '/api/v1/business/equipment/:equipmentId/operations/state',
    mutation: false,
    permission: { action: 'fact.read', scope: 'EQUIPMENT' },
    input: [
      { field: 'from', required: true, type: 'epochMs', note: '半开窗口起点' },
      { field: 'to', required: true, type: 'epochMs', note: '半开窗口终点' },
    ],
    output: ['status', 'intervals', 'unresolved', 'verifiedRunningMs', 'unverifiedIntervals', 'facts', 'excluded'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'not_found', 'integrity_failed'],
  },
  {
    name: 'equipment.operations.downtime',
    method: 'GET',
    path: '/api/v1/business/equipment/:equipmentId/operations/downtime',
    mutation: false,
    permission: { action: 'fact.read', scope: 'EQUIPMENT' },
    input: [
      { field: 'from', required: true, type: 'epochMs', note: '半开窗口起点' },
      { field: 'to', required: true, type: 'epochMs', note: '半开窗口终点' },
    ],
    output: ['status', 'candidates', 'confirmed', 'conflicts', 'unresolved', 'reasonIntegrity'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'not_found', 'integrity_failed'],
  },
  {
    name: 'equipment.operations.shifts',
    method: 'GET',
    path: '/api/v1/business/equipment/:equipmentId/operations/shifts',
    mutation: false,
    permission: { action: 'fact.read', scope: 'EQUIPMENT' },
    input: [
      { field: 'from', required: true, type: 'epochMs', note: '半开窗口起点' },
      { field: 'to', required: true, type: 'epochMs', note: '半开窗口终点' },
    ],
    output: ['status', 'occurrences', 'plannedStops', 'plannedProduction', 'overlapDiagnostics'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'not_found', 'integrity_failed'],
  },
  {
    name: 'equipment.operations.context',
    method: 'GET',
    path: '/api/v1/business/equipment/:equipmentId/operations/context',
    mutation: false,
    permission: { action: 'fact.read', scope: 'EQUIPMENT' },
    input: [
      { field: 'from', required: true, type: 'epochMs', note: '半开窗口起点' },
      { field: 'to', required: true, type: 'epochMs', note: '半开窗口终点' },
    ],
    output: ['status', 'segments', 'hasConflict'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'not_found', 'integrity_failed'],
  },
  {
    name: 'equipment.operations.idealCycle',
    method: 'GET',
    path: '/api/v1/business/equipment/:equipmentId/operations/ideal-cycle',
    mutation: false,
    permission: { action: 'fact.read', scope: 'EQUIPMENT' },
    input: [
      { field: 'from', required: true, type: 'epochMs', note: '半开窗口起点' },
      { field: 'to', required: true, type: 'epochMs', note: '半开窗口终点' },
      { field: 'approvalPolicyId', required: false, type: 'string', note: '标准节拍批准策略 ID（缺省则视为未批准）' },
      { field: 'approvalPolicyVersion', required: false, type: 'string', note: '标准节拍批准策略版本' },
    ],
    output: ['status', 'segments', 'facts', 'excluded'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'not_found', 'integrity_failed'],
  },
  {
    name: 'oee.evaluation.evaluate',
    method: 'POST',
    path: '/api/v1/business/oee-evaluations',
    mutation: true,
    permission: { action: 'metric.persist', scope: 'EQUIPMENT' },
    input: [
      { field: 'equipmentId', required: true, type: 'string', note: '评价设备（须与认证主体 scope 匹配）' },
      { field: 'window.from / window.to', required: true, type: 'epochMs', note: '评价窗口 [from, to)' },
      { field: 'evaluationAt', required: true, type: 'epochMs', note: '显式评价时刻（Replay 纪律：不接受当前时间默认值）' },
      { field: 'policyRefs.{state,downtime,context,cycle,approval}', required: false, type: '{policyId, version}', note: '策略**引用**；内容/批准状态由 business_policy / business_approval_policy 加载并核验（不接受客户端声明内容）' },
      { field: 'requestEstimation', required: false, type: 'boolean', note: '请求估算；正式路径无估算策略持久化来源 → 503 METRIC_INPUT_SOURCE_UNAVAILABLE' },
    ],
    output: ['metrics (A/P/Q/OEE readiness+value+reasons)', 'evaluatedFacts', 'identity', 'persisted[]', 'idempotentReplay', 'audit'],
    // 权威输入来源：策略=business_policy/business_approval_policy，班次=shift.occurrence 事实，缺口=data_gap
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'business_rejected', 'business_conflict', 'internal'],
  },
  {
    name: 'oee.evaluation.latest',
    method: 'GET',
    path: '/api/v1/business/equipment/:equipmentId/oee-evaluations',
    mutation: false,
    permission: { action: 'fact.read', scope: 'EQUIPMENT' },
    input: [
      { field: 'from', required: true, type: 'epochMs', note: '窗口起点' },
      { field: 'to', required: true, type: 'epochMs', note: '窗口终点' },
    ],
    output: ['metrics[] (每 metric 最新 revision)', 'identityDigest', 'factSetDigest', 'resultDigest'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'not_found'],
  },
  {
    name: 'oee.evaluation.history',
    method: 'GET',
    path: '/api/v1/business/equipment/:equipmentId/oee-evaluations/history',
    mutation: false,
    permission: { action: 'fact.read', scope: 'EQUIPMENT' },
    input: [
      { field: 'from', required: true, type: 'epochMs', note: '窗口起点' },
      { field: 'to', required: true, type: 'epochMs', note: '窗口终点' },
    ],
    output: ['history[] (全部 revision，含 basisMode/replayability)'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'not_found'],
  },
  {
    name: 'oee.evaluation.replay',
    method: 'POST',
    path: '/api/v1/business/oee-evaluations/:evaluationId/replay',
    mutation: false,
    permission: { action: 'fact.read', scope: 'EQUIPMENT' },
    input: [{ field: 'evaluationId', required: true, type: 'string', note: '历史评价 ID（按版本精确恢复受检集合）' }],
    output: ['verdict (REPRODUCED/DIVERGED/IRRECOVERABLE)', 'metrics[] (expected vs actual)', 'differing[]', 'unrecoverable[]', 'restored', 'audit'],
    errorCodes: ['unauthenticated', 'forbidden', 'not_found', 'business_conflict', 'internal'],
  },
  {
    name: 'oee.evaluation.re-evaluate',
    method: 'POST',
    path: '/api/v1/business/oee-evaluations/re-evaluate',
    mutation: true,
    permission: { action: 'metric.persist', scope: 'EQUIPMENT' },
    input: [
      { field: 'equipmentId', required: true, type: 'string', note: '评价设备' },
      { field: 'window.from / window.to', required: true, type: 'epochMs', note: '评价窗口' },
      { field: 'evaluationAt', required: true, type: 'epochMs', note: '显式评价时刻' },
      { field: 'policyRefs', required: false, type: '{policyId, version} 引用', note: '同正式评价：只接受引用' },
    ],
    output: ['persisted[] (新 revision，basisMode=CURRENT)', 'previous (原始评价 revision/结果)', 'idempotentReplay', 'audit'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'business_rejected', 'business_conflict', 'internal'],
  },
  {
    name: 'business.fact.submit',
    method: 'POST',
    path: '/api/v1/business/facts',
    mutation: true,
    permission: { action: 'fact.submit', scope: 'EQUIPMENT' },
    input: [
      { field: 'equipmentId', required: true, type: 'string', note: '目标设备（授权按该设备判定）' },
      { field: 'kind', required: true, type: `enum(${ENTRY_FACT_KINDS.join('|')})`, note: '事实类型；production.count 必须走周期确认' },
      { field: 'effectiveFrom / effectiveTo', required: true, type: 'epochMs|null', note: '半开生效区间' },
      { field: 'payload', required: true, type: 'object', note: 'W1 载荷契约' },
      { field: 'reason', required: true, type: 'string', note: '录入理由' },
    ],
    output: ['factId', 'rootFactId', 'revision', 'status (DRAFT)', 'recordedBy', 'idempotencyKey', 'audit'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'business_conflict', 'business_rejected'],
  },
  {
    name: 'business.fact.revise',
    method: 'POST',
    path: '/api/v1/business/facts/:factId/revise',
    mutation: true,
    permission: { action: 'fact.revise', scope: 'EQUIPMENT' },
    input: [
      { field: 'expectedRevision', required: true, type: 'integer', note: 'CAS：期望链尾 revision' },
      { field: 'payload / effectiveFrom / effectiveTo', required: false, type: 'partial', note: '未提供则沿用链尾内容' },
      { field: 'reason', required: true, type: 'string', note: '修订理由' },
    ],
    output: ['factId', 'revision (r+1)', 'status (DRAFT)', 'audit'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'business_conflict', 'business_rejected'],
  },
  {
    name: 'business.fact.confirm',
    method: 'POST',
    path: '/api/v1/business/facts/:factId/confirm',
    mutation: true,
    permission: { action: 'fact.confirm', scope: 'EQUIPMENT' },
    input: [{ field: 'reason', required: true, type: 'string', note: '确认理由；确认人不得等于录入人' }],
    output: ['factId', 'revision (r+1)', 'status (CONFIRMED)', 'confirmedBy', 'audit'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'business_conflict', 'business_rejected'],
  },
  {
    name: 'business.fact.reject',
    method: 'POST',
    path: '/api/v1/business/facts/:factId/reject',
    mutation: true,
    permission: { action: 'fact.reject', scope: 'EQUIPMENT' },
    input: [{ field: 'reason', required: true, type: 'string', note: '拒绝理由' }],
    output: ['factId', 'revision (r+1)', 'status (REJECTED)', 'confirmedBy', 'audit'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument', 'business_conflict', 'business_rejected'],
  },
  {
    name: 'business.fact.query',
    method: 'GET',
    path: '/api/v1/business/equipment/:equipmentId/facts',
    mutation: false,
    permission: { action: 'fact.read', scope: 'EQUIPMENT' },
    input: [
      { field: 'from / to', required: true, type: 'epochMs', note: '半开查询窗口' },
      { field: 'kinds', required: false, type: 'csv', note: '事实类型过滤（缺省为可录入类型）' },
    ],
    output: ['facts[] (factId/revision/status/recordedBy/confirmedBy/contentDigest/supersededByRevision/payload)'],
    errorCodes: ['unauthenticated', 'forbidden', 'invalid_argument'],
  },
  {
    name: 'production.count.confirm',
    method: 'POST',
    path: '/api/v1/business/cycle-confirmations',
    mutation: true,
    permission: { action: 'cycle.confirm', scope: 'EQUIPMENT' },
    input: [
      { field: 'equipmentId', required: true, type: 'string', note: '确认目标设备（须与认证主体 scope 匹配）' },
      { field: 'window.from / window.to', required: true, type: 'epochMs', note: '确认窗口 [from, to)' },
      { field: 'candidateRefs[]', required: true, type: '{derivedKey, revision}[]', note: '候选引用（服务端从 P009 持久化读取，不接受客户端数量）' },
      { field: 'mappingRef', required: true, type: '{mappingId, version, countSlotId}', note: '已批准计数映射引用' },
      { field: 'reason', required: true, type: 'string', note: '确认理由（写入事实与审计）' },
      { field: 'at', required: false, type: 'epochMs', note: '确认时刻（默认服务端当前时刻）' },
    ],
    output: ['factId', 'quantity', 'idempotentReplay', 'candidateIds', 'evidence', 'identity', 'audit'],
    errorCodes: [
      'unauthenticated',
      'forbidden',
      'invalid_argument',
      'not_found',
      'business_conflict',
      'business_rejected',
      'internal',
    ],
  },
]

/* ------------------------------------------------------------------ */
/* 依赖与挂载                                                          */
/* ------------------------------------------------------------------ */

export interface BusinessApiDeps {
  admin?: AdminService
  /** P012/W2-2：认证依赖（Bearer/Cookie 分离 + CSRF/Origin）；未提供时业务仍为 Bearer-only */
  auth?: AuthHttpDeps
  db: SqlDatabase
  identity?: IdentityRepository
  operations?: BusinessOperationsViewService
  cycles?: CycleConfirmationService
  metrics?: MetricEvaluationService
  replays?: MetricReplayService
  /** W7-R01 受控业务事实录入服务（未注入时按默认依赖构建） */
  factEntry?: BusinessFactEntryService
  /** W6 只读能力 Gateway（未注入时按默认 Registry 构建） */
  capabilityGateway?: CapabilityGateway
  capabilityRegistry?: CapabilityRegistry
  /** P011 W1 配置工作台（草稿/验证/查询） */
  configWorkbench?: ConfigWorkbenchService
  /** P011 W2 受控发布（审批/生效/回滚） */
  configRelease?: ConfigReleaseService
  /** P011 W2 历史仿真（只读、确定性） */
  configSimulation?: ConfigSimulationService
  /** P011 W2 运行配置状态（发布是否真正影响运行） */
  configRuntime?: RuntimeConfigSink
  /** P011 W2 D-C-1 既有业务策略最小受控发布 */
  policyRelease?: PolicyReleaseService
  /** P011 W4 外部集成（MES/QMS/ERPNext 来源中立 Adapter） */
  integration?: IntegrationService
  /** P012/W1 计数映射正式发布（复用 CountMappingPublisher；仅发布） */
  countMappings?: CountMappingPublisher
  /** P012/W1 P009 工艺快照受控发布（复用 SnapshotStore；与配置发布解耦） */
  processSnapshots?: {
    publish: (db: SqlDatabase, input: PublishSnapshotInput) => Promise<{ ok: boolean; errorCode?: string; message?: string; snapshot?: { snapshotId?: string; contentDigest?: string } | null }>
    effectiveAt: (db: SqlDatabase, equipmentId: string, at: number) => Promise<unknown | null>
  }
  /** 服务端当前时刻（测试可注入；不得用于业务计算的时间语义） */
  now?: () => number
}

const PREFIX = '/api/v1/business'

function meta(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { contractVersion: CONTRACT_VERSION, generatedAt: new Date().toISOString(), ...extra }
}

/**
 * 成功响应。
 *
 * **响应头必须在 `writeHead()`/`end()` 之前一次写全**（R01 修复）：
 * 之前成功分支在 `sendOk()` 之后调用 `res.setHeader()`，一旦 `auditDegraded=true` 就会
 * 抛出 `ERR_HTTP_HEADERS_SENT` 并让"成功且已提交"的响应变成本地异常。
 * 现在统一通过 `headers` 参数合并进 `writeHead()`，不提供任何写后再设头的能力。
 */
function sendOk(
  res: ServerResponse,
  status: number,
  data: unknown,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(JSON.stringify({ data, meta: meta(extra) }))
}

function sendError(
  res: ServerResponse,
  status: number,
  code: ApiErrorCode,
  message: string,
  details?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders })
  res.end(JSON.stringify({ error: { code, message, ...(details ? { details } : {}) }, meta: meta() }))
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify({ ...(payload as Record<string, unknown>), meta: meta() }))
}

async function readJson(req: IncomingMessage, limit = 512 * 1024): Promise<{ ok: true; body: unknown } | { ok: false; reason: string }> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) return { ok: false, reason: '请求体过大' }
    chunks.push(chunk as Buffer)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim().length === 0) return { ok: true, body: {} }
  try {
    return { ok: true, body: JSON.parse(raw) }
  } catch {
    return { ok: false, reason: '请求体不是合法 JSON' }
  }
}

/** 统一凭据解析：优先使用装配好的 auth（Bearer/Cookie 分离 + CSRF/Origin），否则保留 Bearer-only */
async function resolveBusinessCredential(
  deps: HandlerDeps,
  req: IncomingMessage,
  at: number,
): Promise<
  | { ok: true; actor: AuthenticatedActor; kind: 'bearer' | 'session'; sessionId?: string; authAt: number }
  | { ok: false; status: 401 | 403; issues: readonly { code: string; path: string; message: string }[] }
> {
  // **服务端可信认证时刻**：Cookie 的会话有效性、主体状态与权限判定只能用它；
  // 客户端提供的时间（businessAt）只用于业务事实窗口/Replay，绝不能影响认证。
  const authAt = deps.now ? deps.now() : Date.now()
  if (!deps.auth) {
    const token = bearerToken(req)
    if (token === null) {
      return { ok: false, status: 401, issues: [{ code: 'AUTH_UNAUTHENTICATED', path: 'authorization', message: '缺少 Bearer Token' }] }
    }
    const auth = await deps.identity.authenticate(deps.db, { token, at })
    if (!auth.actor) return { ok: false, status: authStatus(auth.issues), issues: auth.issues }
    return { ok: true, actor: auth.actor, kind: 'bearer', authAt: auth.actor.authenticatedAt }
  }
  const resolved = await resolveCredential(
    {
      db: deps.db,
      identity: deps.identity,
      sessions: deps.auth.sessions ?? new SessionService({ identity: deps.identity }),
      cookieAuthEnabled: deps.auth.config.cookieAuthEnabled,
    },
    req,
    authAt,
  )
  if (!resolved.actor) return { ok: false, status: resolved.status === 401 ? 401 : 403, issues: resolved.issues }
  // Cookie 来源的**写请求**必须通过 CSRF/Origin 防护
  if (resolved.kind === 'session' && req.method !== undefined && !['GET', 'HEAD', 'OPTIONS'].includes(String(req.method).toUpperCase())) {
    const guard = checkOriginAndCsrf(req, deps.auth.config)
    if (!guard.ok) return { ok: false, status: 403, issues: [{ code: guard.code, path: 'origin', message: guard.message }] }
  }
  return {
    ok: true,
    actor: resolved.actor,
    kind: resolved.kind === 'session' ? 'session' : 'bearer',
    authAt: resolved.actor.authenticatedAt,
    ...(resolved.sessionId ? { sessionId: resolved.sessionId } : {}),
  }
}

function bearerToken(req: IncomingMessage): string | null {
  const header = String(req.headers.authorization ?? '')
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? match[1].trim() : null
}

/** 认证失败码 → HTTP 语义（凭据问题 401；权限/scope 问题 403） */
function authStatus(issues: readonly { code: string }[]): 401 | 403 {
  const unauthenticated = issues.some((issue) =>
    ['AUTH_UNAUTHENTICATED', 'AUTH_CREDENTIAL_EXPIRED', 'AUTH_CREDENTIAL_REVOKED', 'AUTH_PRINCIPAL_DISABLED', 'AUTH_TEST_GATE_INVALID'].includes(
      issue.code,
    ),
  )
  return unauthenticated ? 401 : 403
}

/**
 * P010 语义：`CYCLE_AUTH_FAILED` 可能来自①认证失败（缺/无效凭据 → 401）或②授权失败（角色/作用域/职责分离 → 403）。
 * 仅依据结构化 issue codes 区分，不放宽任何判定。
 */
export function businessAuthFailureStatus(issues: readonly { code: string }[]): { status: 401 | 403; errorCode: ApiErrorCode } {
  const authorization = issues.some((issue) => ['AUTH_FORBIDDEN', 'AUTH_SCOPE_FORBIDDEN', 'AUTH_SCOPE_UNRESOLVABLE', 'AUTH_ROLE_AMBIGUOUS', 'AUTH_DUTY_SEPARATION', 'AUTH_ACTOR_MISMATCH', 'AUTH_TARGET_MISMATCH', 'AUTH_TARGET_STATE_INVALID'].includes(issue.code))
  return authorization ? { status: 403, errorCode: 'forbidden' } : { status: 401, errorCode: 'unauthenticated' }
}

/** 业务确认错误码 → HTTP 状态（稳定映射，供 Dashboard/Copilot 复用） */
export function businessErrorStatus(code: CycleConfirmationErrorCode): { status: number; errorCode: ApiErrorCode } {
  switch (code) {
    case 'CYCLE_AUTH_FAILED':
      return { status: 401, errorCode: 'unauthenticated' }
    case 'CYCLE_WINDOW_INVALID':
      return { status: 400, errorCode: 'invalid_argument' }
    case 'CYCLE_CANDIDATE_NOT_FOUND':
    case 'CYCLE_MAPPING_NOT_FOUND':
      return { status: 404, errorCode: 'not_found' }
    case 'CYCLE_CANDIDATE_INVALID':
    case 'CYCLE_CANDIDATE_OUT_OF_WINDOW':
    case 'CYCLE_CANDIDATE_DIGEST_MISSING':
    case 'CYCLE_CANDIDATE_DIGEST_MALFORMED':
    case 'CYCLE_CANDIDATE_DIGEST_MISMATCH':
    case 'CYCLE_CANDIDATE_PAYLOAD_UNREADABLE':
    case 'CYCLE_CANDIDATE_IDENTITY_MISMATCH':
    case 'CYCLE_CANDIDATE_STALE_REVISION':
    case 'CYCLE_MAPPING_NOT_APPROVED':
    case 'CYCLE_MAPPING_INVALID':
    case 'CYCLE_MAPPING_NOT_APPLICABLE':
    case 'CYCLE_MAPPING_CONTENT_MISMATCH':
    case 'CYCLE_CONFIRMATION_REJECTED':
      return { status: 422, errorCode: 'business_rejected' }
    case 'CYCLE_CANDIDATE_ALREADY_CONFIRMED':
    case 'CYCLE_CORRECTION_REQUIRED':
    case 'CYCLE_WRITE_CONFLICT':
    case 'CYCLE_DUTY_SEPARATION':
      return { status: 409, errorCode: 'business_conflict' }
    case 'CYCLE_MAPPING_SOURCE_UNAVAILABLE':
    case 'BUSINESS_AUDIT_FAILED':
      return { status: 503, errorCode: 'internal' }
  }
}

/** OEE 评价错误码 → HTTP 状态（稳定映射） */

/**
 * P010 语义：`METRIC_AUTH_FAILED` 可能来自①认证失败（缺/无效凭据 → 401）或②授权失败（角色/作用域 → 403）。
 * 只按 **issue codes** 区分，不改变服务层判定。
 */
export function metricAuthFailureStatus(issues: readonly { code: string }[]): { status: 401 | 403; errorCode: ApiErrorCode } {
  const authorization = issues.some((issue) =>
    ['AUTH_FORBIDDEN', 'AUTH_SCOPE_FORBIDDEN', 'AUTH_SCOPE_UNRESOLVABLE', 'AUTH_ROLE_AMBIGUOUS', 'AUTH_DUTY_SEPARATION'].includes(issue.code),
  )
  return authorization ? { status: 403, errorCode: 'forbidden' } : { status: 401, errorCode: 'unauthenticated' }
}

export function metricErrorStatus(code: MetricEvaluationErrorCode): { status: number; errorCode: ApiErrorCode } {
  switch (code) {
    case 'METRIC_AUTH_FAILED':
      return { status: 401, errorCode: 'unauthenticated' }
    case 'METRIC_WINDOW_INVALID':
      return { status: 400, errorCode: 'invalid_argument' }
    case 'METRIC_EVALUATION_NOT_FOUND':
      return { status: 404, errorCode: 'not_found' }
    case 'METRIC_IDENTITY_RESULT_MISMATCH':
      return { status: 409, errorCode: 'business_conflict' }
    case 'METRIC_INPUT_CLIENT_DECLARED':
      return { status: 400, errorCode: 'invalid_argument' }
    case 'METRIC_NOT_COMPUTABLE':
    case 'METRIC_FACT_SET_INCOMPLETE':
    case 'METRIC_POLICY_REJECTED':
    case 'METRIC_SHIFT_FACT_INVALID':
      return { status: 422, errorCode: 'business_rejected' }
    case 'METRIC_INPUT_SOURCE_UNAVAILABLE':
      // 权威来源缺失（如无估算策略持久化来源）：503（服务端尚未具备该能力，不是客户端参数问题）
      return { status: 503, errorCode: 'internal' }
    case 'METRIC_FACT_INTEGRITY_FAILED':
    case 'BUSINESS_AUDIT_FAILED':
      return { status: 503, errorCode: 'internal' }
  }
}

/** Replay 错误码 → HTTP 状态（稳定映射） */
export function replayErrorStatus(code: ReplayErrorCode): { status: number; errorCode: ApiErrorCode } {
  switch (code) {
    case 'METRIC_AUTH_FAILED':
      return { status: 401, errorCode: 'unauthenticated' }
    case 'METRIC_EVALUATION_NOT_FOUND':
      return { status: 404, errorCode: 'not_found' }
    case 'METRIC_REPLAY_INPUT_UNAVAILABLE':
    case 'METRIC_REPLAY_VERSION_INCOMPATIBLE':
    case 'METRIC_COMPARE_MISMATCH':
    case 'METRIC_NOT_COMPUTABLE':
    case 'METRIC_IDENTITY_RESULT_MISMATCH':
      return { status: 409, errorCode: 'business_conflict' }
    case 'BUSINESS_AUDIT_FAILED':
      return { status: 503, errorCode: 'internal' }
  }
}

/** P011 W1 配置工作台错误码 → HTTP 状态 */
export function configWorkbenchErrorStatus(code: ConfigWorkbenchErrorCode): { status: number; errorCode: ApiErrorCode } {
  switch (code) {
    case 'CONFIG_AUTH_FAILED':
      return { status: 403, errorCode: 'forbidden' }
    case 'CONFIG_SCOPE_INSUFFICIENT':
      return { status: 403, errorCode: 'forbidden' }
    case 'CONFIG_INVALID':
    case 'CONFIG_PROCESS_PROFILE_INVALID':
      return { status: 400, errorCode: 'invalid_argument' }
    case 'CONFIG_VERSION_NOT_FOUND':
      return { status: 404, errorCode: 'not_found' }
    case 'CONFIG_DRAFT_STALE_BASE':
      return { status: 409, errorCode: 'business_conflict' }
    case 'CONFIG_AUDIT_FAILED':
      return { status: 503, errorCode: 'internal' }
  }
}

/** P011 W2 配置发布错误码 → HTTP 状态 */
export function configReleaseErrorStatus(code: ConfigReleaseErrorCode): { status: number; errorCode: ApiErrorCode } {
  switch (code) {
    case 'CONFIG_AUTH_FAILED':
      return { status: 401, errorCode: 'unauthenticated' }
    case 'CONFIG_SCOPE_INSUFFICIENT':
    case 'CONFIG_DUTY_SEPARATION':
      return { status: 403, errorCode: 'forbidden' }
    case 'CONFIG_VERSION_NOT_FOUND':
      return { status: 404, errorCode: 'not_found' }
    case 'CONFIG_STATUS_INVALID':
    case 'CONFIG_EFFECTIVE_INTERVAL_INVALID':
      return { status: 400, errorCode: 'invalid_argument' }
    case 'CONFIG_DIGEST_MISMATCH':
    case 'CONFIG_APPROVAL_MISSING':
    case 'CONFIG_EFFECTIVE_OVERLAP':
    case 'CONFIG_RELEASE_STALE_BASE':
    case 'CONFIG_RELEASE_CONFLICT':
    case 'CONFIG_NOT_EFFECTIVE_YET':
      return { status: 409, errorCode: 'business_conflict' }
    case 'CONFIG_AUDIT_FAILED':
      return { status: 503, errorCode: 'internal' }
  }
}

/** 未注入运行宿主时的兜底（只读描述；`apply` 明确失败，绝不静默假装生效） */
function unboundRuntime(): RuntimeConfigSink {
  const state = {
    status: 'SKIPPED' as const,
    source: 'NONE' as const,
    configVersionId: null,
    message: '未装配运行宿主（仅 HTTP 层测试场景）',
    collector: { status: 'NOT_APPLICABLE' as const },
  }
  return {
    async apply() {
      return { ...state, status: 'FAILED', message: '未装配运行宿主：拒绝声称配置已投入运行' }
    },
    registerPlan: () => undefined,
    markApplyFailure: () => undefined,
    describeOutcome: () => state,
    describe: () => ({
      source: 'NONE',
      configVersionId: null,
      version: null,
      contentDigest: null,
      approval: 'NONE',
      dataSource: null,
      effectiveFromMs: null,
      effectiveToMs: null,
      appliedAtMs: null,
      pendingEffectiveAtMs: null,
      pendingPlan: null,
      failure: null,
      equipmentIds: [],
      collector: { status: 'NOT_APPLICABLE' },
      ruleVersions: [],
    }),
  }
}

function finishRelease(
  res: ServerResponse,
  outcome: Awaited<ReturnType<ConfigReleaseService['activate']>>,
  successStatus: number,
  action: 'activate' | 'rollback' = 'activate',
): true {
  if (outcome.ok) {
    sendOk(res, successStatus, {
      capability: action === 'activate' ? 'config.version.activate' : 'config.version.rollback',
      ok: true,
      version: outcome.version,
      runtime: outcome.runtime,
      warnings: outcome.warnings,
    })
    return true
  }
  const mapped = configReleaseErrorStatus((outcome.code ?? 'CONFIG_AUDIT_FAILED') as ConfigReleaseErrorCode)
  sendError(res, mapped.status, mapped.errorCode, outcome.issues[0]?.message ?? '配置发布被拒绝', {
    businessCode: outcome.code,
    codes: outcome.issues.map((issue) => issue.code),
    paths: outcome.issues.map((issue) => issue.path ?? ''),
    warnings: outcome.warnings,
  })
  return true
}

/** W7-R01 事实录入错误码 → HTTP 状态 */
export function factEntryErrorStatus(code: FactEntryErrorCode): { status: number; errorCode: ApiErrorCode } {
  switch (code) {
    case 'FACT_ENTRY_AUTH_FAILED':
      return { status: 403, errorCode: 'forbidden' }
    case 'FACT_ENTRY_KIND_NOT_ALLOWED':
    case 'FACT_ENTRY_INVALID':
      return { status: 400, errorCode: 'invalid_argument' }
    case 'FACT_ENTRY_NOT_FOUND':
      return { status: 404, errorCode: 'not_found' }
    case 'FACT_ENTRY_CONFLICT':
      return { status: 409, errorCode: 'business_conflict' }
    case 'FACT_ENTRY_STATE_INVALID':
      return { status: 409, errorCode: 'business_rejected' }
    case 'BUSINESS_AUDIT_FAILED':
      return { status: 503, errorCode: 'internal' }
  }
}

/** W6 Gateway 错误码 → HTTP 状态 */
/**
 * P010 语义：`CAPABILITY_AUTH_FAILED` 可能是①认证失败（401）或②授权失败（角色/作用域 → 403）。
 * 仅依据结构化 issue codes 区分，不放宽任何判定。
 */
export function capabilityAuthFailureStatus(issues: readonly { code: string }[]): { status: 401 | 403; errorCode: ApiErrorCode } {
  const authorization = issues.some((issue) =>
    ['AUTH_FORBIDDEN', 'AUTH_SCOPE_FORBIDDEN', 'AUTH_SCOPE_UNRESOLVABLE', 'AUTH_ROLE_AMBIGUOUS'].includes(issue.code))
  return authorization ? { status: 403, errorCode: 'forbidden' } : { status: 401, errorCode: 'unauthenticated' }
}

export function capabilityErrorStatus(code: GatewayErrorCode): { status: number; errorCode: ApiErrorCode } {
  switch (code) {
    case 'CAPABILITY_NOT_FOUND':
      return { status: 404, errorCode: 'not_found' }
    case 'CAPABILITY_EFFECT_FORBIDDEN':
      return { status: 403, errorCode: 'forbidden' }
    case 'CAPABILITY_INPUT_INVALID':
      return { status: 400, errorCode: 'invalid_argument' }
    case 'CAPABILITY_AUTH_FAILED':
      return { status: 401, errorCode: 'unauthenticated' }
    case 'CAPABILITY_TARGET_NOT_FOUND':
      return { status: 404, errorCode: 'not_found' }
    case 'CAPABILITY_EXECUTION_FAILED':
      return { status: 503, errorCode: 'internal' }
  }
}

/* ------------------------------------------------------------------ */
/* 参数解析                                                            */
/* ------------------------------------------------------------------ */

type ParseResult<T> = { ok: true; value: T } | { ok: false; reason: string }

function parseWindow(url: URL): ParseResult<{ from: number; to: number }> {
  const fromRaw = url.searchParams.get('from')
  const toRaw = url.searchParams.get('to')
  if (fromRaw === null || toRaw === null) return { ok: false, reason: '必须提供 from 与 to（epoch 毫秒）' }
  const from = Number(fromRaw)
  const to = Number(toRaw)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return { ok: false, reason: 'from/to 必须是有限数值（epoch 毫秒）' }
  if (to <= from) return { ok: false, reason: '窗口必须满足 to > from（半开区间 [from, to)）' }
  return { ok: true, value: { from, to } }
}

function parseAt(url: URL, now: () => number): ParseResult<number> {
  const raw = url.searchParams.get('at')
  if (raw === null) return { ok: true, value: now() }
  const at = Number(raw)
  return Number.isFinite(at) ? { ok: true, value: at } : { ok: false, reason: 'at 必须是有限数值（epoch 毫秒）' }
}

/** 运营视图的稳定 DTO：保留业务语义 + 显式证据引用，不做语义裁剪 */
function viewDto(capability: string, view: OperationsViewBase & Record<string, unknown>): Record<string, unknown> {
  return {
    capability,
    equipmentId: view.equipmentId,
    window: view.window,
    status: view.status,
    issues: view.issues,
    readConsistency: view.readConsistency,
    readStatementCount: view.readStatementCount,
    facts: view.facts,
    excluded: view.excluded,
    ...Object.fromEntries(Object.entries(view).filter(([key]) => !['equipmentId', 'window', 'status', 'issues', 'readConsistency', 'readStatementCount', 'facts', 'excluded'].includes(key))),
  }
}

function bundleDto(bundle: OperationsViewsBundle): Record<string, unknown> {
  const views = {
    operatingState: viewDto(BUSINESS_CAPABILITIES[1].name, bundle.operatingState as never),
    downtime: viewDto(BUSINESS_CAPABILITIES[2].name, bundle.downtime as never),
    shifts: viewDto(BUSINESS_CAPABILITIES[3].name, bundle.shifts as never),
    productionContext: viewDto(BUSINESS_CAPABILITIES[4].name, bundle.productionContext as never),
    idealCycle: viewDto(BUSINESS_CAPABILITIES[5].name, bundle.idealCycle as never),
  }
  return { views, readConsistency: bundle.readConsistency, readStatementCount: bundle.readStatementCount }
}

/* ------------------------------------------------------------------ */
/* 处理器                                                              */
/* ------------------------------------------------------------------ */

interface HandlerDeps {
  db: SqlDatabase
  identity: IdentityRepository
  operations: BusinessOperationsViewService
  cycles: CycleConfirmationService
  metrics: MetricEvaluationService
  replays: MetricReplayService
  factEntry: BusinessFactEntryService
  admin?: AdminService
  configWorkbench: ConfigWorkbenchService
  configRelease: ConfigReleaseService
  configSimulation: ConfigSimulationService
  configRuntime: RuntimeConfigSink
  policyRelease: PolicyReleaseService
  integration: IntegrationService
  /** P012/W1：计数映射正式发布（复用既有 CountMappingService，不新建策略后台） */
  countMappings: { publish: (db: SqlDatabase, input: never) => Promise<{ ok: boolean; code?: string | null; mapping?: unknown; idempotentReplay?: boolean; issues?: readonly { code: string; path: string; message: string }[]; auditId?: string | null; auditDegraded?: boolean }> }
  /** P012/W1：P009 工艺快照受控发布（复用既有 SnapshotStore.publish） */
  processSnapshots: {
    publish: (db: SqlDatabase, input: PublishSnapshotInput) => Promise<{ ok: boolean; errorCode?: string; message?: string; snapshot?: { snapshotId?: string; contentDigest?: string } | null }>
    effectiveAt: (db: SqlDatabase, equipmentId: string, at: number) => Promise<unknown | null>
  }
  now: () => number
  /** P012/W2-2：统一凭据解析（Bearer/Cookie 严格分离）。未提供时退化为原 Bearer-only 行为 */
  auth?: AuthHttpDeps
}

async function authorizeRead(
  deps: HandlerDeps,
  input: { req: IncomingMessage; equipmentId: string; at: number },
): Promise<{ ok: true; actor: AuthenticatedActor } | { ok: false; status: 401 | 403; issues: readonly { code: string; path: string; message: string }[] }> {
  const resolved = await resolveBusinessCredential(deps, input.req, input.at)
  if (!resolved.ok) return { ok: false, status: resolved.status, issues: resolved.issues }
  const decision = await deps.identity.authorize(deps.db, {
    actor: resolved.actor,
    action: 'fact.read',
    equipmentId: input.equipmentId,
    // P010 要求 authenticatedAt 与判定时刻一致；Cookie 会话用服务端可信 authAt
    at: resolved.kind === 'session' ? resolved.authAt : input.at,
  })
  if (!decision.ok) return { ok: false, status: authStatus(decision.issues), issues: decision.issues }
  return { ok: true, actor: resolved.actor }
}

const READ_ROUTES: readonly { suffix: string; capability: (typeof BUSINESS_CAPABILITIES)[number]; run: (deps: HandlerDeps, query: OperationsQuery) => Promise<Record<string, unknown>> }[] = [
  {
    suffix: '/operations/state',
    capability: BUSINESS_CAPABILITIES[1],
    run: async (deps, query) => viewDto(BUSINESS_CAPABILITIES[1].name, (await deps.operations.operatingState(deps.db, query)) as never),
  },
  {
    suffix: '/operations/downtime',
    capability: BUSINESS_CAPABILITIES[2],
    run: async (deps, query) => viewDto(BUSINESS_CAPABILITIES[2].name, (await deps.operations.downtime(deps.db, query)) as never),
  },
  {
    suffix: '/operations/shifts',
    capability: BUSINESS_CAPABILITIES[3],
    run: async (deps, query) => viewDto(BUSINESS_CAPABILITIES[3].name, (await deps.operations.shifts(deps.db, query)) as never),
  },
  {
    suffix: '/operations/context',
    capability: BUSINESS_CAPABILITIES[4],
    run: async (deps, query) => viewDto(BUSINESS_CAPABILITIES[4].name, (await deps.operations.productionContext(deps.db, query)) as never),
  },
  {
    suffix: '/operations/ideal-cycle',
    capability: BUSINESS_CAPABILITIES[5],
    run: async (deps, query) => viewDto(BUSINESS_CAPABILITIES[5].name, (await deps.operations.idealCycle(deps.db, query)) as never),
  },
]

function cycleConfirmationDto(result: Awaited<ReturnType<CycleConfirmationService['confirm']>>): Record<string, unknown> {
  return {
    capability: 'production.count.confirm',
    status: result.ok ? (result.idempotentReplay ? 'IDEMPOTENT_REPLAY' : 'CONFIRMED') : 'REJECTED',
    factId: result.factId,
    quantity: result.quantity,
    idempotentReplay: result.idempotentReplay,
    candidateIds: result.candidateIds,
    identity: result.identity,
    evidence: result.evidence,
    audit: result.audit,
    issues: result.issues,
  }
}


/**
 * P012/W2-2：受保护写路由的统一前置。
 * 返回 `null` 表示**已写出错误响应**（调用方直接 return true）；
 * 否则返回凭据结果：Cookie 路径带受控 actor 与服务端 authAt，Bearer 路径等价于原行为。
 */
function handlersNow(deps: HandlerDeps): number {
  return (deps.now ?? (() => Date.now()))()
}

async function guardWriteCredential(
  deps: HandlerDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<
  | null
  | { kind: 'bearer'; token: string; actor?: never; authAt: number }
  | { kind: 'session'; token: ''; actor: AuthenticatedActor; authAt: number }
> {
  if (deps.auth && sessionTokenFromRequest(req) !== null) {
    const guard = checkOriginAndCsrf(req, deps.auth.config)
    if (!guard.ok) {
      sendError(res, guard.status, 'forbidden', guard.message, { businessCode: guard.code })
      return null
    }
  }
  const credential = await resolveBusinessCredential(deps, req, handlersNow(deps))
  if (!credential.ok) {
    sendError(res, credential.status, 'unauthenticated', credential.issues[0]?.message ?? '必须经真实用户授权', {
      businessCode: credential.issues[0]?.code,
    })
    return null
  }
  if (credential.kind === 'session') {
    return { kind: 'session', token: '', actor: credential.actor, authAt: credential.authAt }
  }
  return { kind: 'bearer', token: bearerToken(req) ?? '', authAt: credential.authAt }
}


/** P012/W2-2：只读路由的统一凭据参数（Cookie → actor + authAt；Bearer → token + 业务 at） */
async function readCredentialParams(
  deps: HandlerDeps,
  req: IncomingMessage,
  res: ServerResponse,
  businessAt: number,
): Promise<{ ok: false } | { ok: true; params: { token: string; at: number; actor?: AuthenticatedActor } }> {
  const credential = await resolveBusinessCredential(deps, req, businessAt)
  if (!credential.ok) {
    sendError(res, credential.status, 'unauthenticated', credential.issues[0]?.message ?? '必须经真实用户授权', {
      businessCode: credential.issues[0]?.code,
    })
    return { ok: false }
  }
  if (credential.kind === 'session') {
    return { ok: true, params: { token: '', at: credential.authAt, actor: credential.actor } }
  }
  return { ok: true, params: { token: bearerToken(req) ?? '', at: businessAt } }
}

/**
 * 业务路由入口。返回 `true` 表示已处理（含错误响应），`false` 表示非业务路由。
 */
export async function handleBusinessRequest(req: IncomingMessage, res: ServerResponse, deps: BusinessApiDeps): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname.replace(/\/+$/, '') || '/'
  // W6 只读能力路径与 B7 业务路径共用同一处理器
  if (
    !path.startsWith(PREFIX) &&
    !path.startsWith('/api/v1/capabilities') &&
    !path.startsWith('/api/v1/config') &&
    !path.startsWith('/api/v1/integrations') &&
    !path.startsWith('/api/v1/admin')
  ) {
    return false
  }

  const identity = deps.identity ?? new IdentityRepository()
  const now = deps.now ?? (() => Date.now())
  const handlers: HandlerDeps = {
    db: deps.db,
    identity,
    ...(deps.auth ? { auth: deps.auth } : {}),
    operations: deps.operations ?? new BusinessOperationsViewService(),
    cycles: deps.cycles ?? new CycleConfirmationService({ identity }),
    metrics: deps.metrics ?? new MetricEvaluationService({ identity }),
    replays: deps.replays ?? new MetricReplayService({ identity }),
    factEntry: deps.factEntry ?? new BusinessFactEntryService({ identity }),
    admin: deps.admin ?? new AdminService({ identity, sessions: new SessionService({ identity }), audit: new BusinessAuditService() }),
    configWorkbench: deps.configWorkbench ?? new ConfigWorkbenchService({ identity }),
    configRelease: deps.configRelease ?? new ConfigReleaseService(unboundRuntime(), { identity }),
    configSimulation: deps.configSimulation ?? new ConfigSimulationService({ identity }),
    configRuntime: deps.configRuntime ?? unboundRuntime(),
    policyRelease: deps.policyRelease ?? new PolicyReleaseService({ identity }),
    integration: deps.integration ?? new IntegrationService({ identity }),
    countMappings: deps.countMappings ?? new CountMappingPublisher({ identity, digest: { sha256: () => '' } as never }),
    processSnapshots:
      deps.processSnapshots ??
      {
        publish: (db: SqlDatabase, input: Parameters<SnapshotStore['publish']>[0]) => new SnapshotStore(db).publish(input),
        effectiveAt: (db: SqlDatabase, equipmentId: string, at: number) => new SnapshotStore(db).effectiveAt(equipmentId, at),
      },
    now,
  }


  // ---------------- P014：系统管理后台（用户与权限管理 + 管理审计查询） ----------------
  if (path.startsWith('/api/v1/admin')) {
    if (handlers.auth && sessionTokenFromRequest(req) !== null && req.method !== 'GET') {
      const guard = checkOriginAndCsrf(req, handlers.auth.config)
      if (!guard.ok) {
        sendError(res, guard.status, 'forbidden', guard.message, { businessCode: guard.code })
        return true
      }
    }
    const at = handlers.now()
    const credential = await resolveBusinessCredential(handlers, req, at)
    if (!credential.ok) {
      sendError(res, credential.status, 'unauthenticated', credential.issues[0]?.message ?? '管理操作必须经真实用户授权', {
        businessCode: credential.issues[0]?.code,
      })
      return true
    }
    const adminService = handlers.admin as AdminService
    const mapAdminError = (code: string): { status: number; errorCode: ApiErrorCode } => {
      switch (code) {
        case 'ADMIN_UNAUTHENTICATED':
          return { status: 401, errorCode: 'unauthenticated' }
        case 'ADMIN_FORBIDDEN':
        case 'ADMIN_SELF_ESCALATION':
        case 'ADMIN_SCOPE_INVALID':
        case 'ADMIN_GRANT_RESERVED':
          return { status: 403, errorCode: 'forbidden' }
        case 'ADMIN_SUBJECT_NOT_FOUND':
        case 'ADMIN_GRANT_NOT_FOUND':
          return { status: 404, errorCode: 'not_found' }
        case 'ADMIN_SUBJECT_DISABLED':
        case 'ADMIN_SCOPE_UNRESOLVABLE':
        case 'ADMIN_ROLE_UNKNOWN':
        case 'ADMIN_CONFLICT':
          return { status: 409, errorCode: 'business_conflict' }
        default:
          return { status: 500, errorCode: 'internal' }
      }
    }
    const guardResult = async <T>(result: { ok: true; value: T } | { ok: false; code: string; issues?: readonly { code: string; message: string }[] }): Promise<T | null> => {
      if (result.ok) return result.value
      const mapped = mapAdminError(result.code)
      sendError(res, mapped.status, mapped.errorCode, result.issues?.[0]?.message ?? result.code, { businessCode: result.code })
      return null
    }

    if (path === '/api/v1/admin/users' && req.method === 'GET') {
      const value = await guardResult(await adminService.listUsers(handlers.db, { actor: credential.actor, at }))
      if (value === null) return true
      sendJson(res, 200, { data: value })
      return true
    }
    if (path === '/api/v1/admin/users' && req.method === 'POST') {
      const body = await readJson(req)
      if (!body.ok) {
        sendError(res, 400, 'invalid_argument', body.reason)
        return true
      }
      const payload = (body.body ?? {}) as { subject?: unknown; displayName?: unknown }
      if (typeof payload.subject !== 'string' || payload.subject.trim().length === 0) {
        sendError(res, 400, 'invalid_argument', 'subject 必填')
        return true
      }
      const value = await guardResult(
        await adminService.createUser(handlers.db, {
          actor: credential.actor,
          at,
          subject: payload.subject,
          ...(typeof payload.displayName === 'string' ? { displayName: payload.displayName } : {}),
        }),
      )
      if (value === null) return true
      sendJson(res, 201, { data: value })
      return true
    }
    const adminUserMatch = /^\/api\/v1\/admin\/users\/([^/]+)(\/disable|\/password|\/grants(?:\/([^/]+)\/revoke)?)?$/.exec(path)
    if (adminUserMatch) {
      const subject = decodeURIComponent(adminUserMatch[1])
      const action = adminUserMatch[2] ?? ''
      if (action === '/disable' && req.method === 'POST') {
        const value = await guardResult(await adminService.disableUser(handlers.db, { actor: credential.actor, at, subject }))
        if (value === null) return true
        sendJson(res, 200, { data: value })
        return true
      }
      if (action === '/password' && req.method === 'POST') {
        const body = await readJson(req)
        if (!body.ok) {
          sendError(res, 400, 'invalid_argument', body.reason)
          return true
        }
        const password = (body.body as { password?: unknown })?.password
        if (typeof password !== 'string') {
          sendError(res, 400, 'invalid_argument', 'password 必填')
          return true
        }
        const value = await guardResult(await adminService.resetPassword(handlers.db, { actor: credential.actor, at, subject, password }))
        if (value === null) return true
        sendJson(res, 200, { data: value })
        return true
      }
      if (action.startsWith('/grants') && req.method === 'POST') {
        if (action.endsWith('/revoke')) {
          const grantId = decodeURIComponent(adminUserMatch[3] ?? '')
          const value = await guardResult(await adminService.revokeGrant(handlers.db, { actor: credential.actor, at, subject, grantId }))
          if (value === null) return true
          sendJson(res, 200, { data: value })
          return true
        }
        const body = await readJson(req)
        if (!body.ok) {
          sendError(res, 400, 'invalid_argument', body.reason)
          return true
        }
        const payload = (body.body ?? {}) as { role?: unknown; scopeKind?: unknown; scopeId?: unknown; grantId?: unknown }
        if (typeof payload.role !== 'string' || typeof payload.scopeKind !== 'string' || typeof payload.scopeId !== 'string') {
          sendError(res, 400, 'invalid_argument', 'role / scopeKind / scopeId 必填')
          return true
        }
        const grantId = typeof payload.grantId === 'string' && payload.grantId.length > 0 ? payload.grantId : `grant-${subject}-${payload.role}-${payload.scopeId}-${at}`
        const value = await guardResult(
          await adminService.grantRole(handlers.db, {
            actor: credential.actor,
            at,
            subject,
            role: payload.role as never,
            scopeKind: payload.scopeKind as never,
            scopeId: payload.scopeId,
            grantId,
          }),
        )
        if (value === null) return true
        sendJson(res, 201, { data: value })
        return true
      }
      sendError(res, 405, 'invalid_argument', '不支持的管理操作')
      return true
    }
    if (path === '/api/v1/admin/audit' && req.method === 'GET') {
      const query = url.searchParams
      const numeric = (key: string): number | undefined => {
        const raw = query.get(key)
        if (raw === null || raw.length === 0) return undefined
        const parsed = Number(raw)
        return Number.isFinite(parsed) ? parsed : undefined
      }
      const value = await guardResult(
        await adminService.listAudit(handlers.db, {
          actor: credential.actor,
          at,
          filter: {
            ...(query.get('subject') ? { subject: String(query.get('subject')) } : {}),
            ...(query.get('operation') ? { operation: String(query.get('operation')) } : {}),
            ...(query.get('targetKind') ? { targetKind: String(query.get('targetKind')) } : {}),
            ...(query.get('targetId') ? { targetId: String(query.get('targetId')) } : {}),
            ...(query.get('equipmentId') ? { equipmentId: String(query.get('equipmentId')) } : {}),
            ...(query.get('result') === 'success' || query.get('result') === 'failure' ? { result: query.get('result') as 'success' | 'failure' } : {}),
            ...(numeric('from') !== undefined ? { from: numeric('from') as number } : {}),
            ...(numeric('to') !== undefined ? { to: numeric('to') as number } : {}),
            ...(numeric('limit') !== undefined ? { limit: numeric('limit') as number } : {}),
            ...(numeric('offset') !== undefined ? { offset: numeric('offset') as number } : {}),
          },
        }),
      )
      if (value === null) return true
      sendJson(res, 200, { data: value })
      return true
    }
    sendError(res, 404, 'not_found', '未知的管理接口')
    return true
  }

  // ---------------- W7-R01：受控业务事实录入（提交 / 修订 / 确认 / 拒绝 / 查询） ----------------
  if (path === `${PREFIX}/facts` && req.method === 'POST') {
    // Cookie 写请求：CSRF/Origin 必须先于任何请求体解析/校验（401/403 优先，且不消费业务逻辑）
    if (sessionTokenFromRequest(req) !== null && handlers.auth) {
      const guard = checkOriginAndCsrf(req, handlers.auth.config)
      if (!guard.ok) {
        sendError(res, guard.status, 'forbidden', guard.message, { businessCode: guard.code })
        return true
      }
    }
    const parsedEarly = await readJson(req)
    if (!parsedEarly.ok) {
      sendError(res, 400, 'invalid_argument', parsedEarly.reason)
      return true
    }
    const shapeEarly = validateFactSubmitPayload((parsedEarly.body ?? {}) as Record<string, unknown>)
    if (!shapeEarly.ok) {
      sendError(res, 400, 'invalid_argument', shapeEarly.reason)
      return true
    }
    // P010 要求 actor.authenticatedAt 与判定时刻一致：认证必须使用**与业务操作相同的 at**
    const atEarly = shapeEarly.value.at === null ? handlers.now() : shapeEarly.value.at
    const credential = await resolveBusinessCredential(handlers, req, atEarly)
    if (!credential.ok) {
      sendError(res, credential.status, 'unauthenticated', credential.issues[0]?.message ?? '业务录入必须经真实用户授权', {
        businessCode: credential.issues[0]?.code,
      })
      return true
    }
    const shape = shapeEarly
    const at = atEarly
    const result = await handlers.factEntry.submit(handlers.db, { token: bearerToken(req) ?? '', ...(credential.kind === 'session' && credential.actor ? { actor: credential.actor } : {}), at, authAt: credential.authAt, fact: shape.value.fact })
    return finishFactEntry(res, result, result.idempotentReplay ? 200 : 201)
  }

  if (path.startsWith(`${PREFIX}/facts/`) && (path.endsWith('/revise') || path.endsWith('/confirm') || path.endsWith('/reject'))) {
    if (req.method !== 'POST') {
      sendError(res, 405, 'invalid_argument', '事实操作仅支持 POST')
      return true
    }
    // 先解析请求体取得业务 at：P010 要求 actor.authenticatedAt 与之保持一致
    const earlyBody = await readJson(req)
    if (!earlyBody.ok) {
      sendError(res, 400, 'invalid_argument', earlyBody.reason)
      return true
    }
    const rawEarly = (earlyBody.body ?? {}) as Record<string, unknown>
    const atEarlyRaw = Number(rawEarly.at)
    const atForAuth = Number.isFinite(atEarlyRaw) && atEarlyRaw > 0 ? atEarlyRaw : handlers.now()
    const credential = await resolveBusinessCredential(handlers, req, atForAuth)
    if (!credential.ok) {
      sendError(res, credential.status, 'unauthenticated', credential.issues[0]?.message ?? '事实操作必须经真实用户授权', {
        businessCode: credential.issues[0]?.code,
      })
      return true
    }
    const action = path.endsWith('/revise') ? 'revise' : path.endsWith('/confirm') ? 'confirm' : 'reject'
    const suffix = `/${action}`
    const factId = decodeURIComponent(path.slice(`${PREFIX}/facts/`.length, path.length - suffix.length))
    if (factId.length === 0 || factId.includes('/')) {
      sendError(res, 400, 'invalid_argument', '缺少 factId')
      return true
    }
    const body = earlyBody
    const raw = (body.body ?? {}) as Record<string, unknown>
    const at = raw.at === undefined ? handlers.now() : Number(raw.at)
    if (!Number.isFinite(at)) {
      sendError(res, 400, 'invalid_argument', 'at 必须是有限数值（epoch 毫秒）')
      return true
    }
    if (action === 'revise') {
      const expectedRevision = Number(raw.expectedRevision)
      if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
        sendError(res, 400, 'invalid_argument', 'expectedRevision 必须是 ≥1 的整数（修订采用 CAS）')
        return true
      }
      if (typeof raw.reason !== 'string' || raw.reason.trim().length === 0) {
        sendError(res, 400, 'invalid_argument', 'reason 必须是非空字符串')
        return true
      }
      const result = await handlers.factEntry.revise(handlers.db, {
        token: bearerToken(req) ?? '',
        ...(credential.kind === 'session' && credential.actor ? { actor: credential.actor } : {}),
        authAt: credential.authAt,
        at,
        chainFactId: factId,
        expectedRevision,
        payload: raw.payload === undefined ? undefined : (raw.payload as Record<string, unknown>),
        effectiveFrom: raw.effectiveFrom === undefined ? undefined : Number(raw.effectiveFrom),
        effectiveTo: raw.effectiveTo === undefined ? undefined : raw.effectiveTo === null ? null : Number(raw.effectiveTo),
        reason: raw.reason,
        evidenceRefs: Array.isArray(raw.evidenceRefs) ? (raw.evidenceRefs as string[]) : undefined,
      })
      return finishFactEntry(res, result, 201)
    }
    if (typeof raw.reason !== 'string' || raw.reason.trim().length === 0) {
      sendError(res, 400, 'invalid_argument', 'reason 必须是非空字符串')
      return true
    }
    const result = await handlers.factEntry.decide(handlers.db, {
      token: bearerToken(req) ?? '',
      ...(credential.kind === 'session' && credential.actor ? { actor: credential.actor } : {}),
      at,
      chainFactId: factId,
      reason: raw.reason,
      decision: action === 'confirm' ? 'CONFIRMED' : 'REJECTED',
    })
    return finishFactEntry(res, result, 200)
  }

  if (path.startsWith(`${PREFIX}/equipment/`) && path.endsWith('/facts') && req.method === 'GET') {
    const equipmentId = path.slice(PREFIX.length + '/equipment/'.length, path.length - '/facts'.length)
    if (equipmentId.length === 0 || equipmentId.includes('/')) {
      sendError(res, 400, 'invalid_argument', '缺少设备 ID')
      return true
    }
    const window = parseWindow(url)
    if (!window.ok) {
      sendError(res, 400, 'invalid_argument', window.reason)
      return true
    }
    const at = parseAt(url, handlers.now)
    if (!at.ok) {
      sendError(res, 400, 'invalid_argument', at.reason)
      return true
    }
    const listCredential = await resolveBusinessCredential(handlers, req, at.value)
    if (!listCredential.ok) {
      sendError(res, listCredential.status, 'unauthenticated', listCredential.issues[0]?.message ?? '事实查询必须经真实用户授权', {
        businessCode: listCredential.issues[0]?.code,
      })
      return true
    }
    const kindsParam = url.searchParams.get('kinds')
    const kinds = kindsParam === null || kindsParam.length === 0 ? undefined : kindsParam.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0)
    const result = await handlers.factEntry.listIn(handlers.db, {
      equipmentId,
      window: window.value,
      at: at.value,
      token: bearerToken(req) ?? '',
      ...(listCredential.ok && listCredential.kind === 'session' ? { actor: listCredential.actor } : {}),
      ...(listCredential.ok ? { authAt: listCredential.authAt } : {}),
      ...(kinds === undefined ? {} : { kinds: kinds as never }),
    })
    if (!result.ok) {
      const mapped = factEntryErrorStatus((result.code ?? 'FACT_ENTRY_INVALID') as FactEntryErrorCode)
      sendError(res, mapped.status, mapped.errorCode, result.issues[0]?.message ?? '事实查询被拒绝', {
        businessCode: result.code,
        codes: result.issues.map((issue) => issue.code),
        reasons: result.issues.map((issue) => issue.message),
      })
      return true
    }
    sendOk(res, 200, { capability: 'business.fact.query', equipmentId, window: window.value, facts: result.facts }, { count: result.facts.length })
    return true
  }

  /**
   * P012/W1：**P009 工艺快照受控发布**（最小接线，复用既有 `SnapshotStore.publish()`）。
   *
   * 与配置发布**解耦**（独立端点、独立事务）：配置生效成功 ≠ 工艺快照已发布，
   * 因此这里显式返回发布结果，失败时不得被解释为"工艺已生效"。
   *
   * 约束：
   *  - 只允许对 `approved` / `active` 且审批证据为 `SIGNED` 的配置版本发布；
   *  - 生效区间取自**版本自身**（不信任客户端），保证与配置生效区间一致；
   *  - 版本必须携带已编译的 process profile（`process_profile_json`），否则明确拒绝；
   *  - 幂等：snapshotId = `snap-<equipmentId>-<configVersionId>`（同 ID 同内容幂等、不同内容拒绝覆盖）。
   */
  const snapshotMatch = /^\/api\/v1\/config\/versions\/([^/]+)\/process-snapshot$/.exec(path)
  if (snapshotMatch && req.method === 'POST') {
    const configVersionId = decodeURIComponent(snapshotMatch[1])
    const credential = await guardWriteCredential(handlers, req, res)
    if (credential === null) return true
    const token = credential.token
    // Cookie 会话的授权判定必须用它自己的认证时刻（authAt），否则 authorize 会判 AUTH_STALE_ACTOR
    const at = credential.kind === 'session' ? credential.authAt : handlers.now()
    const version = await handlers.configRelease.getVersion(handlers.db, configVersionId)
    if (!version) {
      sendError(res, 404, 'not_found', `配置版本 ${configVersionId} 不存在`)
      return true
    }
    // P012/W1-R03：只有**当前 active 且运行态确认为该版本**才允许发布"当前可执行快照"。
    // 已批准但未生效（approved / 未来计划）不得提前成为可执行快照。
    if (version.status !== 'active') {
      sendError(res, 400, 'invalid_argument', `只有当前生效（active）版本可以发布可执行工艺快照（当前 ${version.status}）；已批准/未来计划不得提前发布`, {
        businessCode: 'PROCESS_SNAPSHOT_VERSION_NOT_ACTIVE',
      })
      return true
    }
    const runtimeView = handlers.configRuntime.describe()
    if (runtimeView.configVersionId !== configVersionId) {
      sendError(res, 409, 'business_conflict', `运行态尚未切换到该版本（运行 ${String(runtimeView.configVersionId ?? '(无)')}）`, {
        businessCode: 'PROCESS_SNAPSHOT_RUNTIME_MISMATCH',
      })
      return true
    }
    if (runtimeView.failure !== null && runtimeView.failure !== undefined) {
      sendError(res, 409, 'business_conflict', `运行态存在应用失败诊断（${runtimeView.failure.code}），不得发布工艺快照`, {
        businessCode: 'PROCESS_SNAPSHOT_RUNTIME_FAILED',
      })
      return true
    }
    if (version.approval !== 'SIGNED') {
      sendError(res, 400, 'invalid_argument', '该版本缺少可验证的审批证据（SIGNED），不得发布工艺快照', {
        businessCode: 'PROCESS_SNAPSHOT_APPROVAL_MISSING',
      })
      return true
    }
    const profile = version.processProfile as Record<string, unknown> | null
    if (!profile || typeof profile !== 'object') {
      sendError(res, 400, 'invalid_argument', '该配置版本未携带 P007 工艺 Profile（process_profile_json 为空），无法发布工艺快照', {
        businessCode: 'PROCESS_PROFILE_MISSING',
      })
      return true
    }
    // 正式身份来源有两种：Cookie 会话（已在 guardWriteCredential 内验证并签发受控 actor）
    // 或显式 Bearer。此前这里只用 Bearer 认证，导致 Cookie 登录的审批人发布快照恒 401。
    const actor = 'actor' in credential && credential.actor ? credential.actor : (await handlers.identity.authenticate(handlers.db, { token, at })).actor
    if (!actor) {
      sendError(res, 401, 'unauthenticated', '认证失败：主体无效或已禁用')
      return true
    }
    // 设备集合来自 profile 的绑定声明（每个绑定显式声明 equipmentId），不猜测
    const bindingEquipmentIds = Array.isArray(profile.roleBindings)
      ? (profile.roleBindings as { equipmentId?: string }[]).map((b) => b?.equipmentId).filter((id): id is string => typeof id === 'string')
      : []
    const equipmentIds = [...new Set(bindingEquipmentIds.length > 0 ? bindingEquipmentIds : ((profile.equipmentIds as string[] | undefined) ?? []))]
    const results: { equipmentId: string; ok: boolean; snapshotId: string; errorCode?: string; message?: string }[] = []
    for (const equipmentId of equipmentIds) {
      const decision = await handlers.identity.authorize(handlers.db, { actor, action: 'policy.publish', equipmentId, at })
      if (!decision.ok) {
        results.push({ equipmentId, ok: false, snapshotId: '', errorCode: 'PROCESS_SNAPSHOT_SCOPE_FORBIDDEN', message: `主体 ${actor.subject} 无权发布设备 ${equipmentId} 的工艺快照` })
        continue
      }
      const snapshotId = `snap-${equipmentId}-${configVersionId}`
      const published = await handlers.processSnapshots.publish(handlers.db, {
        equipmentId,
        approvedBy: version.approvedBy ?? null,
        effectiveFrom: Number(version.effectiveFromMs ?? at),
        effectiveTo: version.effectiveToMs ?? null,
        profile: (profile.profile ?? profile) as never,
        roleBindings: (profile.roleBindings ?? []) as never,
        signalCapabilities: (profile.signalCapabilities ?? []) as never,
        policy: (profile.policy ??
          {
            policyVersion: 'process-exec@1',
            allowedLatenessMs: 0,
            staleAfterMs: 3_600_000,
            timestampPolicy: 'raw-observed',
            timeQuality: { clockDomain: 'collector-monotonic', calibrated: false, maxErrorMs: null },
            // 每个逻辑点位的解释策略：由 profile 的 signalCapabilities 显式给出（缺失不猜默认值）
            points: Object.fromEntries(
              (Array.isArray(profile.signalCapabilities) ? (profile.signalCapabilities as { pointId?: string; sampleMode?: string }[]) : [])
                .filter((capability) => typeof capability?.pointId === 'string')
                .map((capability) => [
                  String(capability.pointId),
                  { debounceMs: 0, activeLevel: 1, sampleMode: capability.sampleMode === 'edge-interrupt' ? 'edge-interrupt' : 'polling' },
                ]),
            ),
          }) as never,
        snapshotId,
        publishedAt: at,
      })
      results.push({
        equipmentId,
        ok: published.ok,
        snapshotId,
        ...(published.errorCode === undefined ? {} : { errorCode: published.errorCode }),
        ...(published.message === undefined ? {} : { message: published.message }),
      })
    }
    const allOk = results.length > 0 && results.every((entry) => entry.ok)
    // 跨设备部分成功必须显式可见：逐设备结果 + allPublished=false，调用方不得当作整体成功
    sendOk(
      res,
      allOk ? 200 : 422,
      {
        capability: 'process.snapshot.publish',
        configVersionId,
        published: results,
        allPublished: allOk,
        partial: !allOk && results.some((entry) => entry.ok),
        effectiveFromMs: Number(version.effectiveFromMs ?? at),
        effectiveToMs: version.effectiveToMs ?? null,
      },
      { persisted: allOk },
    )
    return true
  }

  // ---------------- P011 W1：配置工作台（草稿 / 校验 / 查询；无 activate/rollback） ----------------
  if (path === '/api/v1/config/validate' && req.method === 'POST') {
    const body = await readJson(req)
    if (!body.ok) {
      sendError(res, 400, 'invalid_argument', body.reason)
      return true
    }
    const raw = (body.body ?? {}) as Record<string, unknown>
    const outcome = handlers.configWorkbench.validate({
      config: raw.config,
      ...(raw.processProfile === undefined ? {} : { processProfile: raw.processProfile as never }),
    })
    sendOk(
      res,
      outcome.ok ? 200 : 400,
      {
        ok: outcome.ok,
        issues: outcome.issues,
        warnings: outcome.warnings,
        dataSource: outcome.dataSource,
        identity: outcome.identity,
        ...(outcome.compiled ? { compiled: outcome.compiled } : {}),
      },
      { capability: 'config.validate' },
    )
    if (!outcome.ok) res.statusCode = 400
    return true
  }

  if (path === '/api/v1/config/drafts' && req.method === 'POST') {
    const credential = await guardWriteCredential(handlers, req, res)
    if (credential === null) return true
    const token = credential.token
    const body = await readJson(req)
    if (!body.ok) {
      sendError(res, 400, 'invalid_argument', body.reason)
      return true
    }
    const raw = (body.body ?? {}) as Record<string, unknown>
    const at = raw.at === undefined ? handlers.now() : Number(raw.at)
    if (!Number.isFinite(at)) {
      sendError(res, 400, 'invalid_argument', 'at 必须是有限数值（epoch 毫秒）')
      return true
    }
    if (typeof raw.note !== 'string' || raw.note.trim().length === 0) {
      sendError(res, 400, 'invalid_argument', 'note 必须是非空字符串（草稿说明）')
      return true
    }
    if (!('baseActiveConfigVersionId' in raw)) {
      sendError(res, 400, 'invalid_argument', '必须声明 baseActiveConfigVersionId（并发保护；无生效版本传 null）')
      return true
    }
    const baseActiveConfigVersionId = raw.baseActiveConfigVersionId === null ? null : String(raw.baseActiveConfigVersionId)
    const outcome = await handlers.configWorkbench.saveDraft(handlers.db, {
      token,
      // Cookie 会话：把受控 actor 与真实业务 at 一起下传（服务层用 actor.authenticatedAt 认证/授权）
      ...(credential.kind === 'session' ? { actor: credential.actor, authAt: credential.authAt } : {}),
      at,
      config: raw.config as never,
      note: raw.note,
      baseActiveConfigVersionId,
      ...(raw.processProfile === undefined ? {} : { processProfile: raw.processProfile as never }),
    })
    if (outcome.ok) {
      sendOk(res, 201, { ...outcome, capability: 'config.draft.create' }, { capability: 'config.draft.create' })
      return true
    }
    const mapped = configWorkbenchErrorStatus((outcome.code ?? 'CONFIG_INVALID') as ConfigWorkbenchErrorCode)
    sendError(res, mapped.status, mapped.errorCode, outcome.issues[0]?.message ?? '配置草稿被拒绝', {
      businessCode: outcome.code,
      codes: outcome.issues.map((issue) => issue.code),
      paths: outcome.issues.map((issue) => issue.path ?? ''),
      reasons: outcome.issues.map((issue) => issue.message),
      warnings: outcome.warnings,
    })
    return true
  }

  if (path === '/api/v1/config/versions' && req.method === 'GET') {
    const at = parseAt(url, handlers.now)
    if (!at.ok) {
      sendError(res, 400, 'invalid_argument', at.reason)
      return true
    }
    const readParams = await readCredentialParams(handlers, req, res, at.value)
    if (!readParams.ok) return true
    const outcome = await handlers.configWorkbench.listVersions(handlers.db, {
      ...readParams.params,
      kind: url.searchParams.get('kind') ?? 'plant',
    } as never)
    if (!outcome.ok) {
      const mapped = configWorkbenchErrorStatus((outcome.code ?? 'CONFIG_AUTH_FAILED') as ConfigWorkbenchErrorCode)
      sendError(res, mapped.status, mapped.errorCode, outcome.issues[0]?.message ?? '配置版本查询被拒绝', {
        businessCode: outcome.code,
        codes: outcome.issues.map((issue) => issue.code),
      })
      return true
    }
    sendOk(res, 200, { capability: 'config.version.list', versions: outcome.versions }, { count: outcome.versions.length })
    return true
  }

  if (path.startsWith('/api/v1/config/versions/') && req.method === 'GET') {
    const configVersionId = decodeURIComponent(path.slice('/api/v1/config/versions/'.length))
    const at = parseAt(url, handlers.now)
    if (!at.ok) {
      sendError(res, 400, 'invalid_argument', at.reason)
      return true
    }
    const readParams = await readCredentialParams(handlers, req, res, at.value)
    if (!readParams.ok) return true
    const outcome = await handlers.configWorkbench.getVersion(handlers.db, {
      ...readParams.params,
      configVersionId,
    } as never)
    if (!outcome.ok) {
      const mapped = configWorkbenchErrorStatus((outcome.code ?? 'CONFIG_VERSION_NOT_FOUND') as ConfigWorkbenchErrorCode)
      sendError(res, mapped.status, mapped.errorCode, outcome.issues[0]?.message ?? '配置版本不可读', {
        businessCode: outcome.code,
        codes: outcome.issues.map((issue) => issue.code),
      })
      return true
    }
    sendOk(res, 200, { capability: 'config.version.get', version: outcome.version })
    return true
  }

  // ---------------- P011 W4：外部集成（来源中立 Adapter；不绕过 B3/B4/确认） ----------------
  const integrationMatch = /^\/api\/v1\/integrations\/([^/]+)\/(health|events)$/.exec(path)
  if (integrationMatch) {
    const source = decodeURIComponent(integrationMatch[1])
    const action = integrationMatch[2]
    const credential = await guardWriteCredential(handlers, req, res)
    if (credential === null) return true
    const token = credential.token
    const at = parseAt(url, handlers.now)
    if (!at.ok) {
      sendError(res, 400, 'invalid_argument', at.reason)
      return true
    }
    if (action === 'health' && req.method === 'GET') {
      const outcome = await handlers.integration.health(handlers.db, { source, token, at: at.value })
      if (!outcome.ok || outcome.health === null) {
        const status = outcome.code === 'INTEGRATION_AUTH_FAILED' ? 401 : outcome.code === 'INTEGRATION_SOURCE_UNKNOWN' ? 404 : 403
        sendError(res, status, status === 401 ? 'unauthenticated' : status === 404 ? 'not_found' : 'forbidden', outcome.issues[0]?.message ?? '来源不可用', {
          businessCode: outcome.code,
          codes: outcome.issues.map((issue) => issue.code),
        })
        return true
      }
      sendOk(res, 200, { capability: 'integration.health', health: outcome.health })
      return true
    }
    if (action === 'events' && req.method === 'POST') {
      const body = await readJson(req)
      if (!body.ok) {
        sendError(res, 400, 'invalid_argument', body.reason)
        return true
      }
      const raw = (body.body ?? {}) as Record<string, unknown>
      const records = Array.isArray(raw.records) ? (raw.records as Record<string, unknown>[]) : null
      if (records === null || records.length === 0) {
        sendError(res, 400, 'invalid_argument', 'records 必须是非空数组（每条外部记录）')
        return true
      }
      if (records.length > 500) {
        sendError(res, 400, 'invalid_argument', '单次推送不得超过 500 条外部记录')
        return true
      }
      const outcome = await handlers.integration.ingest(handlers.db, {
        source,
        token,
        at: at.value,
        records: records as never,
        ...(typeof raw.correlationId === 'string' ? { correlationId: raw.correlationId } : {}),
        ...(Number.isFinite(Number(raw.attempts)) ? { attempts: Number(raw.attempts) } : {}),
      })
      const allRejected = outcome.results.length > 0 && outcome.results.every((entry) => entry.result === 'REJECTED' || entry.result === 'FAILED')
      if (!outcome.ok && (outcome.code === 'INTEGRATION_AUTH_FAILED' || outcome.code === 'INTEGRATION_SOURCE_FORBIDDEN' || outcome.code === 'INTEGRATION_SOURCE_DISABLED')) {
        const status = outcome.code === 'INTEGRATION_AUTH_FAILED' ? 401 : 403
        sendError(res, status, status === 401 ? 'unauthenticated' : 'forbidden', outcome.issues[0]?.message ?? '集成被拒绝', {
          businessCode: outcome.code,
          codes: outcome.issues.map((issue) => issue.code),
        })
        return true
      }
      const hasConflict = outcome.results.some((entry) => entry.result === 'CONFLICT')
      const status = allRejected ? 400 : hasConflict ? 409 : 200
      sendOk(
        res,
        status,
        {
          capability: 'integration.ingest',
          source,
          correlationId: outcome.correlationId,
          results: outcome.results,
          receiptIds: outcome.receiptIds,
          ok: outcome.ok,
          issues: outcome.issues,
        },
        { ingested: outcome.results.filter((entry) => entry.result === 'IMPORTED').length },
      )
      if (status !== 200) res.statusCode = status
      return true
    }
    sendError(res, 405, 'invalid_argument', '外部集成仅支持 GET /health 与 POST /events')
    return true
  }

  if (path === '/api/v1/integrations/reconcile' && req.method === 'POST') {
    const credential = await guardWriteCredential(handlers, req, res)
    if (credential === null) return true
    const token = credential.token
    const body = await readJson(req)
    if (!body.ok) {
      sendError(res, 400, 'invalid_argument', body.reason)
      return true
    }
    const raw = (body.body ?? {}) as Record<string, unknown>
    const source = typeof raw.source === 'string' ? raw.source : ''
    const records = Array.isArray(raw.records) ? (raw.records as Record<string, unknown>[]) : []
    const at = raw.at === undefined ? handlers.now() : Number(raw.at)
    if (source.length === 0 || !Number.isFinite(at)) {
      sendError(res, 400, 'invalid_argument', '对账需要显式 source 与 at（epoch 毫秒）')
      return true
    }
    const outcome = await handlers.integration.reconcile(handlers.db, {
      source,
      token,
      at,
      records: records as never,
      persist: raw.persist === false ? false : true,
    })
    if (!outcome.ok || outcome.report === null) {
      const status = outcome.code === 'INTEGRATION_AUTH_FAILED' ? 401 : outcome.code === 'INTEGRATION_SOURCE_UNKNOWN' ? 404 : 403
      sendError(res, status, status === 401 ? 'unauthenticated' : status === 404 ? 'not_found' : 'forbidden', outcome.issues[0]?.message ?? '对账被拒绝', {
        businessCode: outcome.code,
        codes: outcome.issues.map((issue) => issue.code),
      })
      return true
    }
    sendOk(res, 200, { capability: 'integration.reconcile', report: outcome.report })
    return true
  }

  // ---------------- P011 W2 · D-C-1：既有业务策略最小受控发布 ----------------
  if (path === `${PREFIX}/policies/publish` && req.method === 'POST') {
    const credential = await guardWriteCredential(handlers, req, res)
    if (credential === null) return true
    const token = credential.token
    const body = await readJson(req)
    if (!body.ok) {
      sendError(res, 400, 'invalid_argument', body.reason)
      return true
    }
    const raw = (body.body ?? {}) as Record<string, unknown>
    const at = raw.at === undefined ? handlers.now() : Number(raw.at)
    if (!Number.isFinite(at)) {
      sendError(res, 400, 'invalid_argument', 'at 必须是有限数值（epoch 毫秒）')
      return true
    }
    const kind = typeof raw.kind === 'string' ? raw.kind : 'conflict_policy'
    // Cookie 会话：传受控 actor + 会话认证时刻（authorize 要求 actor.authenticatedAt === at）
    const policyAt = credential.kind === 'session' ? credential.authAt : at
    const sessionAuth = credential.kind === 'session' ? { actor: credential.actor, authAt: credential.authAt } : {}
    const result =
      kind === 'approval_policy'
        ? await handlers.policyRelease.publishApprovalPolicy(handlers.db, {
            token,
            ...sessionAuth,
            at: policyAt,
            policy: raw as never,
          })
        : await handlers.policyRelease.publishConflictPolicy(handlers.db, { token, ...sessionAuth, at: policyAt, policy: raw as never })
    if (!result.ok) {
      const status = result.code === 'POLICY_AUTH_FAILED' ? 401 : result.code === 'POLICY_SCOPE_INSUFFICIENT' ? 403 : result.code === 'POLICY_VERSION_CONFLICT' ? 409 : 400
      sendError(res, status, status === 409 ? 'business_conflict' : status === 403 ? 'forbidden' : status === 401 ? 'unauthenticated' : 'invalid_argument', result.issues[0]?.message ?? '策略发布被拒绝', {
        businessCode: result.code,
        codes: result.issues.map((issue) => issue.code),
      })
      return true
    }
    sendOk(res, result.idempotentReplay ? 200 : 201, { capability: 'business.policy.publish', ...result })
    return true
  }

  if (path === `${PREFIX}/policies` && req.method === 'GET') {
    const at = parseAt(url, handlers.now)
    if (!at.ok) {
      sendError(res, 400, 'invalid_argument', at.reason)
      return true
    }
    const readParams = await readCredentialParams(handlers, req, res, at.value)
    if (!readParams.ok) return true
    const result = await handlers.policyRelease.list(handlers.db, {
      ...readParams.params,
      ...(url.searchParams.get('policyId') === null ? {} : { policyId: url.searchParams.get('policyId') as string }),
    })
    if (!result.ok) {
      sendError(res, 401, 'unauthenticated', '策略历史查询需要认证')
      return true
    }
    sendOk(res, 200, { capability: 'business.policy.history', policies: result.policies }, { count: result.policies.length })
    return true
  }

  // ---------------- P011 W2：运行配置状态（发布是否真正影响运行） ----------------
  if (path === '/api/v1/config/runtime' && req.method === 'GET') {
    const at = parseAt(url, handlers.now)
    if (!at.ok) {
      sendError(res, 400, 'invalid_argument', at.reason)
      return true
    }
    const readParams = await readCredentialParams(handlers, req, res, at.value)
    if (!readParams.ok) return true
    // Cookie：使用受控 actor（认证时刻=服务端 authAt）；Bearer：按原语义用 token 认证
    let actor = readParams.params.actor ?? null
    if (!actor) {
      const auth = await identity.authenticate(handlers.db, { token: readParams.params.token, at: at.value })
      if (!auth.actor) {
        sendError(res, 401, 'unauthenticated', '缺少 Bearer Token：运行配置状态需要认证')
        return true
      }
      actor = auth.actor
    }
    const authAt = actor.authenticatedAt
    const state = handlers.configRuntime.describe()
    // 读取权限：当前运行配置涉及每台设备的 fact.read（**整份返回**语义保持不变：任一设备无权即整体 403）
    for (const equipmentId of state.equipmentIds) {
      const decision = await identity.authorize(handlers.db, {
        actor,
        action: 'fact.read',
        equipmentId,
        at: authAt,
      })
      if (!decision.ok) {
        sendError(res, 403, 'forbidden', `主体 ${actor?.subject ?? ''} 无权读取设备 ${equipmentId} 的运行配置`)
        return true
      }
    }
    sendOk(res, 200, { capability: 'config.runtime.describe', runtime: state, at: at.value })
    return true
  }

  // ---------------- P011 W2：受控发布（simulate / approve / activate / rollback） ----------------
  const releaseMatch = /^\/api\/v1\/config\/versions\/([^/]+)\/(simulate|approve|activate|rollback)$/.exec(path)
  if (releaseMatch && req.method === 'POST') {
    const configVersionId = decodeURIComponent(releaseMatch[1])
    const action = releaseMatch[2]
    const credential = await guardWriteCredential(handlers, req, res)
    if (credential === null) return true
    const token = credential.token
    if (action === 'simulate' && url.searchParams.get('fromMs') === null) {
      const body = await readJson(req)
      if (!body.ok) {
        sendError(res, 400, 'invalid_argument', body.reason)
        return true
      }
      const raw = (body.body ?? {}) as Record<string, unknown>
      const fromMs = Number(raw.fromMs)
      const toMs = Number(raw.toMs)
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
        sendError(res, 400, 'invalid_argument', '仿真窗口非法：需要显式 fromMs < toMs')
        return true
      }
      const version = await handlers.configRelease.getVersion(handlers.db, configVersionId)
      if (!version) {
        sendError(res, 404, 'not_found', `配置版本 ${configVersionId} 不存在`)
        return true
      }
      const at = raw.at === undefined ? handlers.now() : Number(raw.at)
      if (!Number.isFinite(at)) {
        sendError(res, 400, 'invalid_argument', 'at 必须是有限数值（epoch 毫秒）')
        return true
      }
      const result = await handlers.configSimulation.simulate(handlers.db, {
        token,
        ...(credential.kind === 'session' ? { actor: credential.actor } : {}),
        at,
        version,
        fromMs,
        toMs,
        ...(raw.evaluationAt === undefined ? {} : { evaluationAt: Number(raw.evaluationAt) }),
        ...(raw.watermarkMs === undefined ? {} : { watermarkMs: raw.watermarkMs === null ? null : Number(raw.watermarkMs) }),
      })
      if (!result.ok) {
        const mapped = configReleaseErrorStatus((result.code ?? 'CONFIG_STATUS_INVALID') as ConfigReleaseErrorCode)
        sendError(res, mapped.status, mapped.errorCode, result.issues[0]?.message ?? '仿真被拒绝', {
          businessCode: result.code,
          codes: result.issues.map((issue) => issue.code),
        })
        return true
      }
      sendOk(res, 200, { capability: 'config.version.simulate', simulation: result }, { persisted: false })
      return true
    }
    const body = await readJson(req)
    if (!body.ok) {
      sendError(res, 400, 'invalid_argument', body.reason)
      return true
    }
    const raw = (body.body ?? {}) as Record<string, unknown>
    // 安全约束：审批/生效/回滚的时间基准只能来自服务端（生产请求不得伪造请求时刻绕过区间校验）。
    // 测试需要可控时钟时，通过服务端 handlers.now 注入（不开放 HTTP 入口）。
    if (raw.at !== undefined) {
      sendError(res, 400, 'invalid_argument', '发布类请求不得声明 at：时间基准由服务端决定（不得伪造请求时刻）', {
        businessCode: 'CONFIG_TIME_CLIENT_DECLARED',
      })
      return true
    }
    const at = handlers.now()
    if (!Number.isFinite(at)) {
      sendError(res, 400, 'invalid_argument', '服务端时钟不可用')
      return true
    }
    if (action === 'approve') {
      const expectedContentDigest = typeof raw.expectedContentDigest === 'string' ? raw.expectedContentDigest : ''
      // P012/W1：effectiveFromMs 可省略 → 服务端使用本次请求的权威时间 at（不在客户端推算时间）
      const effectiveFromOmitted = raw.effectiveFromMs === undefined || raw.effectiveFromMs === null
      const effectiveFromMs = effectiveFromOmitted ? undefined : Number(raw.effectiveFromMs)
      const effectiveToMs = raw.effectiveToMs === undefined || raw.effectiveToMs === null ? null : Number(raw.effectiveToMs)
      if (expectedContentDigest.length === 0 || (effectiveFromMs !== undefined && !Number.isFinite(effectiveFromMs))) {
        sendError(
          res,
          400,
          'invalid_argument',
          '审批需要显式 expectedContentDigest；effectiveFromMs 可省略（服务端取本次请求时刻），给出时必须是有限数值',
        )
        return true
      }
      const outcome = await handlers.configRelease.approve(handlers.db, {
        token,
        ...(credential.kind === 'session' ? { actor: credential.actor } : {}),
        at,
        configVersionId,
        expectedContentDigest,
        ...(effectiveFromMs === undefined ? {} : { effectiveFromMs }),
        effectiveToMs,
        ...(typeof raw.note === 'string' ? { note: raw.note } : {}),
      })
      return finishRelease(res, outcome, 200)
    }
    if (action === 'activate' || action === 'rollback') {
      const expectedContentDigest = typeof raw.expectedContentDigest === 'string' ? raw.expectedContentDigest : ''
      if (expectedContentDigest.length === 0) {
        sendError(res, 400, 'invalid_argument', '发布需要显式 expectedContentDigest（防止审后改内容）')
        return true
      }
      if (!('expectedActiveConfigVersionId' in raw)) {
        sendError(res, 400, 'invalid_argument', '发布需要显式 expectedActiveConfigVersionId（并发基线；无生效版本传 null）')
        return true
      }
      const expectedActiveConfigVersionId = raw.expectedActiveConfigVersionId === null ? null : String(raw.expectedActiveConfigVersionId)
      const idempotencyKey = typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey : (req.headers['idempotency-key'] as string | undefined)
      const common = {
        token,
        ...(credential.kind === 'session' ? { actor: credential.actor } : {}),
        at,
        configVersionId,
        expectedContentDigest,
        expectedActiveConfigVersionId,
        ...(raw.effectiveFromMs === undefined ? {} : { effectiveFromMs: Number(raw.effectiveFromMs) }),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }
      const outcome =
        action === 'activate'
          ? await handlers.configRelease.activate(handlers.db, common)
          : await handlers.configRelease.rollback(handlers.db, {
              ...common,
              targetConfigVersionId: configVersionId,
            })
      return finishRelease(res, outcome, 200, action)
    }
    sendError(res, 405, 'invalid_argument', '不支持的配置发布操作')
    return true
  }

  // ---------------- W6：只读能力发现（无需认证；不含业务数据） ----------------
  const gateway = deps.capabilityGateway ?? new CapabilityGateway({ db: deps.db, identity })
  if (path === '/api/v1/capabilities' && req.method === 'GET') {
    const list = gateway.discover().map((capability) => ({
      id: capability.id,
      version: capability.version,
      title: capability.title,
      description: capability.description,
      effect: capability.effect,
      permission: capability.permission,
      inputSchema: capability.inputSchema,
      outputSchema: capability.outputSchema,
      audit: capability.audit,
      evidence: capability.evidence,
    }))
    sendOk(res, 200, { capabilities: list, effectPolicy: 'READ_ONLY_ONLY' }, { count: list.length })
    return true
  }

  // ---------------- W6：统一只读调用（POST 固定 JSON） ----------------
  if (path.startsWith('/api/v1/capabilities/') && path.endsWith(':invoke')) {
    if (req.method !== 'POST') {
      sendError(res, 405, 'invalid_argument', '能力调用仅支持 POST（固定 JSON 输入）')
      return true
    }
    const capabilityId = decodeURIComponent(path.slice('/api/v1/capabilities/'.length, path.length - ':invoke'.length))
    const body = await readJson(req)
    if (!body.ok) {
      sendError(res, 400, 'invalid_argument', body.reason)
      return true
    }
    const raw = (body.body ?? {}) as Record<string, unknown>
    // 统一凭据：Cookie 会话 → 受控 actor；Bearer → 原 token（严格分离，不混用）
    const credential = await guardWriteCredential(handlers, req, res)
    if (credential === null) return true
    const response = await gateway.invoke({
      capabilityId,
      input: raw.input ?? null,
      token: credential.token,
      ...(credential.kind === 'session' ? { actor: credential.actor } : {}),
    })
    const headers: Record<string, string> = response.audit.auditDegraded ? { 'x-audit-degraded': '1' } : {}
    if (response.ok && response.result !== null) {
      sendOk(res, 200, { ...response.result, audit: response.audit }, { capability: response.result.capabilityId, effect: 'READ_ONLY' }, headers)
      return true
    }
    const mapped = response.code === 'CAPABILITY_AUTH_FAILED'
      ? capabilityAuthFailureStatus(response.issues ?? [])
      : capabilityErrorStatus(response.code as GatewayErrorCode)
    sendError(
      res,
      mapped.status,
      mapped.errorCode,
      response.issues[0]?.message ?? '能力调用被拒绝',
      {
        businessCode: response.code,
        codes: response.issues.map((issue) => issue.code),
        paths: response.issues.map((issue) => issue.path),
        reasons: response.issues.map((issue) => issue.message),
        audit: response.audit,
      },
      headers,
    )
    return true
  }

  // ---------------- Copilot 帮助（不需要外部模型；内容来自可维护的产品说明） ----------------
  if (path === `${PREFIX}/copilot/help` && req.method === 'GET') {
    const at = now()
    const credential = await resolveBusinessCredential(handlers, req, at)
    if (!credential.ok) {
      sendError(res, 401, 'unauthenticated', '帮助需要登录会话')
      return true
    }
    const question = (url.searchParams.get('q') ?? '').trim()
    const page = (url.searchParams.get('page') ?? '').trim()
    const pageTopics = page.length > 0 ? topicsForPage(page) : []
    const matched = question.length > 0 ? matchTopics(question) : []
    const topics = matched.length > 0 ? matched : pageTopics.length > 0 ? pageTopics : HELP_TOPICS.slice(0, 3)
    // 动态事实：帮助文本本身不写死设备数量/ID，这里按当前主体的真实授权计算（只读）
    let readableEquipmentIds: string[] = []
    if (credential.ok && credential.actor) {
      const candidates = [...new Set(handlers.configRuntime.describe().equipmentIds ?? [])]
      for (const equipmentId of candidates) {
        const decision = await identity.authorize(handlers.db, {
          actor: credential.actor,
          action: 'fact.read',
          equipmentId,
          at: credential.authAt,
        })
        if (decision.ok) readableEquipmentIds.push(equipmentId)
      }
    }
    const dynamicLine =
      readableEquipmentIds.length > 0
        ? `· 当前账号可读取业务数据的设备：${readableEquipmentIds.join('、')}（共 ${readableEquipmentIds.length} 台，按设备作用域授权）`
        : '· 当前账号没有任何设备的业务读授权：可查看采集元数据，但业务数据/查询会被服务端拒绝。'
    sendOk(
      res,
      200,
      {
        // 模型是否可用：不可用时前端据此提示"当前为内置帮助"
        modelConfigured: copilotConfigFromEnv().enabled && (process.env.COPILOT_BASE_URL ?? '').trim().length > 0,
        topics: topics.map((topic) => ({ id: topic.id, title: topic.title, body: topic.body, actions: topic.actions ?? [] })),
        facts: { readableEquipmentIds, workspaceCount: 7 },
        answer:
          (topics.length > 0 ? helpAnswer(topics[0]) : '暂无匹配的帮助主题，可换一种问法或在对应工作区查看页面说明。') +
          `\n${dynamicLine}`,
        allTopics: HELP_TOPICS.map((topic) => ({ id: topic.id, title: topic.title })),
      },
      { count: topics.length },
    )
    return true
  }

  // ---------------- Copilot（只读；模型只产出计划，执行一律经 Gateway） ----------------
  if (path === `${PREFIX}/copilot/ask` && req.method === 'POST') {
    const at = now()
    const credential = await resolveBusinessCredential(handlers, req, at)
    if (!credential.ok || !credential.actor) {
      sendError(res, 401, 'unauthenticated', 'Copilot 需要有效的登录会话')
      return true
    }
    const body = await readJson(req)
    if (!body.ok) {
      sendError(res, 400, 'invalid_argument', body.reason)
      return true
    }
    const raw = (body.body ?? {}) as Record<string, unknown>
    const question = typeof raw.question === 'string' ? raw.question.trim() : ''
    if (question.length === 0 || question.length > 2000) {
      sendError(res, 400, 'invalid_argument', 'question 必填且不超过 2000 字')
      return true
    }
    // ① 权限化能力发现：注册表 × 当前主体 B3 授权（设备作用域），不另建白名单
    const actor = credential.actor
    const candidateEquipmentIds = [...new Set(handlers.configRuntime.describe().equipmentIds ?? [])]
    const discovered = await discoverCapabilities({
      identity,
      db: handlers.db,
      actor,
      at: credential.authAt,
      candidateEquipmentIds,
    })
    if (discovered.length === 0) {
      sendError(res, 403, 'forbidden', '当前主体在任何设备上都没有只读能力授权，Copilot 无可执行能力', {
        businessCode: 'COPILOT_NO_CAPABILITY',
      })
      return true
    }
    const allowed = discovered.map((entry) => ({
      id: entry.id,
      description: `${entry.title}｜${entry.description}；可用设备：${entry.equipmentIds.join(',')}`,
      // 把真实输入 Schema 交给模型（提示用），校验仍以注册表为准
      inputSchema: (entry as { inputSchema?: unknown }).inputSchema,
    }))
    const audit = new BusinessAuditService()
    const context = currentContext()
    const reject = async (status: number, apiCode: string, code: string, message: string, extra: Record<string, unknown> = {}) => {
      // 计划/参数被拒绝 → B4 审计（可追溯主体、能力与原因；不含模型原文与密钥）
      const recorded = await auditPlanRejection({
        audit,
        db: handlers.db,
        actor,
        requestId: context?.requestId ?? null,
        traceId: context?.traceId ?? null,
        code,
        message,
        discovered,
        rejections: Array.isArray(extra.rejections) ? (extra.rejections as never) : [],
      })
      sendError(res, status, apiCode as never, message, { businessCode: code, ...extra, audit: recorded })
    }
    try {
      const plan = await requestPlan(copilotConfigFromEnv(), {
        question,
        actor,
        allowedCapabilities: allowed,
        nowMs: handlers.now(),
      })
      // ② 计划严格校验（未知能力/未知字段/类型/必填/作用域）→ 不合规则整份拒绝
      const validation = validatePlanCalls(plan.toolCalls, discovered)
      if (!validation.ok) {
        await reject(400, 'invalid_argument', validation.rejections[0]?.code ?? 'COPILOT_PLAN_INVALID', validation.rejections[0]?.message ?? 'Copilot 计划校验失败', {
          rejections: validation.rejections,
          discovered: discovered.map((entry) => entry.id),
        })
        return true
      }
      // ③ 经 Gateway 真实执行（Gateway 内部重新鉴权/授权 + 正式业务服务 + B4 调用审计）
      const executions = await executePlan({
        gateway,
        accepted: validation.accepted,
        credentials: { actor },
      })
      // ④ 结果驱动解释：只依据 Gateway 真实返回（data/readiness/reasonCodes），不使用模型措辞
      const answer = composeAnswer(executions)
      sendOk(res, 200, {
        explanation: plan.explanation,
        answer,
        discovered: discovered.map((entry) => ({ id: entry.id, equipmentIds: entry.equipmentIds })),
        executions,
        rejections: [],
      }, { executed: executions.length, failed: executions.filter((entry) => !entry.ok).length })
      return true
    } catch (error) {
      const code = error instanceof CopilotError ? error.code : 'COPILOT_MODEL_ERROR'
      const status = code === 'COPILOT_NOT_CONFIGURED' ? 503 : code === 'COPILOT_TOOL_NOT_ALLOWED' ? 403 : code === 'COPILOT_PLAN_INVALID' ? 400 : 502
      const apiCode = code === 'COPILOT_TOOL_NOT_ALLOWED' ? 'forbidden' : code === 'COPILOT_PLAN_INVALID' ? 'invalid_argument' : 'internal'
      const message = error instanceof Error ? error.message : 'Copilot 调用失败'
      if (code === 'COPILOT_TOOL_NOT_ALLOWED' || code === 'COPILOT_PLAN_INVALID') {
        await reject(status, apiCode, code, message)
        return true
      }
      sendError(res, status, apiCode as never, message, { businessCode: code })
      return true
    }
  }

  // 能力清单（公开的自描述契约；不含业务数据）
  if (path === `${PREFIX}/capabilities` && req.method === 'GET') {
    sendOk(res, 200, { capabilities: BUSINESS_CAPABILITIES }, { count: BUSINESS_CAPABILITIES.length })
    return true
  }

  // ---------------- 只读：五类运营视图 ----------------
  for (const route of READ_ROUTES) {
    if (!path.endsWith(route.suffix) || req.method !== 'GET') continue
    const equipmentId = path.slice(PREFIX.length + '/equipment/'.length, path.length - route.suffix.length)
    if (equipmentId.length === 0 || equipmentId.includes('/')) {
      sendError(res, 400, 'invalid_argument', '缺少设备 ID')
      return true
    }
    const window = parseWindow(url)
    if (!window.ok) {
      sendError(res, 400, 'invalid_argument', window.reason)
      return true
    }
    const at = parseAt(url, now)
    if (!at.ok) {
      sendError(res, 400, 'invalid_argument', at.reason)
      return true
    }
    const auth = await authorizeRead(handlers, { req, equipmentId, at: at.value })
    if (!auth.ok) {
      sendError(res, auth.status, auth.status === 401 ? 'unauthenticated' : 'forbidden', '认证或授权失败（read 需 fact.read 权限与设备 scope）', {
        codes: auth.issues.map((issue) => issue.code),
        paths: auth.issues.map((issue) => issue.path),
        reasons: auth.issues.map((issue) => issue.message),
      })
      return true
    }
    const query: OperationsQuery = { equipmentId, window: window.value }
    if (route.capability.name === 'equipment.operations.idealCycle') {
      const policyId = url.searchParams.get('approvalPolicyId')
      const policyVersion = url.searchParams.get('approvalPolicyVersion')
      if (policyId !== null && policyVersion !== null) {
        query.cycleApprovalPolicy = {
          policyId,
          version: policyVersion,
          status: 'APPROVED',
          approvedBy: null,
          approvedAt: null,
          bindings: [],
        }
      }
    }
    const data = await route.run(handlers, query)
    sendOk(res, 200, data, { capability: route.capability.name })
    return true
  }

  // 聚合（describeAll）
  if (path.startsWith(`${PREFIX}/equipment/`) && path.endsWith('/operations') && req.method === 'GET') {
    const equipmentId = path.slice(PREFIX.length + '/equipment/'.length, path.length - '/operations'.length)
    if (equipmentId.length === 0 || equipmentId.includes('/')) {
      sendError(res, 400, 'invalid_argument', '缺少设备 ID')
      return true
    }
    const window = parseWindow(url)
    if (!window.ok) {
      sendError(res, 400, 'invalid_argument', window.reason)
      return true
    }
    const at = parseAt(url, now)
    if (!at.ok) {
      sendError(res, 400, 'invalid_argument', at.reason)
      return true
    }
    const auth = await authorizeRead(handlers, { req, equipmentId, at: at.value })
    if (!auth.ok) {
      sendError(res, auth.status, auth.status === 401 ? 'unauthenticated' : 'forbidden', '认证或授权失败（read 需 fact.read 权限与设备 scope）', {
        codes: auth.issues.map((issue) => issue.code),
      })
      return true
    }
    const bundle = await handlers.operations.describeAll(handlers.db, { equipmentId, window: window.value })
    sendOk(res, 200, { capability: BUSINESS_CAPABILITIES[0].name, equipmentId, window: window.value, ...bundleDto(bundle) }, {
      capability: BUSINESS_CAPABILITIES[0].name,
    })
    return true
  }

  // ---------------- 写：正式生产计数确认（V2） ----------------
  /**
   * P012/W1：**只读**生产候选与计数映射发现（让"周期确认"在界面上可操作）。
   *
   * 为什么需要：写路径 `POST /business/cycle-confirmations` 要求客户端只提交
   * `candidateRefs[{derivedKey,revision}]` 与 `mappingRef{mappingId,version,countSlotId}`，
   * 但此前没有任何只读端点可以列出"已持久化候选"和"已批准映射"，界面无法构造合法请求。
   *
   * 纪律：
   *  - 只读：不写事实、不写派生、不触发确认；
   *  - 候选只取 `process_derived_revision` 中每个派生键的**最新 revision** 且 `kind='cycle'`，
   *    经过 P009 `verifyProcessDerivedRevision` 完整性校验后才返回（被篡改的候选不返回）；
   *  - 计数只返回持久化的 `count_candidate`（不计算、不接受客户端声明）；
   *  - 映射只返回 `status='APPROVED'` 且适用本设备的记录（含批准证据摘要）。
   */
  if (path.startsWith(`${PREFIX}/equipment/`) && path.endsWith('/cycle-candidates') && req.method === 'GET') {
    const equipmentId = path.slice(PREFIX.length + '/equipment/'.length, path.length - '/cycle-candidates'.length)
    if (equipmentId.length === 0 || equipmentId.includes('/')) {
      sendError(res, 400, 'invalid_argument', '缺少设备 ID')
      return true
    }
    const windowParsed = parseWindow(url)
    if (!windowParsed.ok) {
      sendError(res, 400, 'invalid_argument', windowParsed.reason)
      return true
    }
    const at = parseAt(url, handlers.now)
    if (!at.ok) {
      sendError(res, 400, 'invalid_argument', at.reason)
      return true
    }
    // 只读接口：不得走写请求守卫（CSRF/Origin 只针对 Cookie 写请求）
    const readParams = await readCredentialParams(handlers, req, res, at.value)
    if (!readParams.ok) return true
    const token = readParams.params.token
    const auth = readParams.params.actor
      ? { actor: readParams.params.actor, issues: [] as const }
      : await handlers.identity.authenticate(handlers.db, { token, at: at.value })
    if (!auth.actor) {
      sendError(res, 401, 'unauthenticated', '认证失败：主体无效或已禁用', {
        businessCode: 'AUTH_UNAUTHENTICATED',
      })
      return true
    }
    // P010 一致：Cookie 会话用服务端可信 authAt 授权；Bearer 保持原查询时刻语义
    const authAt = readParams.params.actor ? readParams.params.actor.authenticatedAt : at.value
    const decision = await handlers.identity.authorize(handlers.db, {
      actor: auth.actor,
      action: 'fact.read',
      equipmentId,
      at: authAt,
    })
    if (!decision.ok) {
      // 记录结构化原因（便于定位"角色/作用域/时刻不一致"），不回显敏感信息
      sendError(res, 403, 'forbidden', `主体 ${auth.actor.subject} 无权读取设备 ${equipmentId} 的生产候选`, {
        businessCode: 'AUTH_FORBIDDEN',
        codes: decision.issues.map((issue) => issue.code),
        paths: decision.issues.map((issue) => issue.path),
        reasons: decision.issues.map((issue) => issue.message),
      })
      return true
    }

    const rows = await handlers.db.all<Record<string, unknown>>(
      `SELECT d.derived_key, d.revision, d.equipment_id, d.profile_version_id, d.policy_digest, d.engine_version, d.kind,
              d.definition_id, d.start_at_ms, d.end_at_ms, d.lifecycle_status, d.evaluation_status, d.count_candidate,
              d.content_digest, d.payload_json
         FROM process_derived_revision d
         JOIN (SELECT derived_key, MAX(revision) AS latest FROM process_derived_revision GROUP BY derived_key) m
           ON m.derived_key = d.derived_key AND m.latest = d.revision
        WHERE d.equipment_id = ? AND d.kind = 'cycle'
          AND d.start_at_ms >= ? AND d.start_at_ms < ?
        ORDER BY d.start_at_ms ASC`,
      [equipmentId, windowParsed.value.from, windowParsed.value.to],
    )
    const candidates: Record<string, unknown>[] = []
    const rejected: { derivedKey: string; revision: number; code: string }[] = []
    for (const row of rows) {
      const integrity = verifyProcessDerivedRevision(row as never)
      if (!integrity.ok) {
        rejected.push({
          derivedKey: String(row.derived_key),
          revision: Number(row.revision),
          code: integrity.issues[0]?.code ?? 'DERIVED_INTEGRITY_FAILED',
        })
        continue
      }
      candidates.push({
        derivedKey: String(row.derived_key),
        revision: Number(row.revision),
        startAtMs: Number(row.start_at_ms),
        endAtMs: Number(row.end_at_ms),
        lifecycleStatus: String(row.lifecycle_status),
        evaluationStatus: String(row.evaluation_status),
        /** 持久化计数值（仅 complete 且无缺口时非空）；界面不得自行推算 */
        countCandidate: row.count_candidate === null || row.count_candidate === undefined ? null : Number(row.count_candidate),
        contentDigest: String(row.content_digest),
        definitionId: row.definition_id === null ? null : String(row.definition_id),
      })
    }

    const mappingRows = await handlers.db.all<Record<string, unknown>>(
      `SELECT mapping_id, version, quantity_per_candidate, unit, count_slot_id, status, approved_by, approved_at_ms,
              approval_ref, equipment_ids_json, candidate_scope_json, content_digest
         FROM business_count_mapping
        WHERE status = 'APPROVED'
        ORDER BY mapping_id ASC, version ASC`,
    )
    const mappings = mappingRows
      .filter((row) => {
        const scope = String(row.equipment_ids_json ?? '[]')
        try {
          const parsed = JSON.parse(scope) as unknown
          return Array.isArray(parsed) && parsed.map(String).includes(equipmentId)
        } catch {
          return false
        }
      })
      .map((row) => ({
        mappingId: String(row.mapping_id),
        version: String(row.version),
        quantityPerCandidate: Number(row.quantity_per_candidate),
        unit: String(row.unit),
        countSlotId: String(row.count_slot_id),
        approvedBy: row.approved_by === null ? null : String(row.approved_by),
        approvedAtMs: row.approved_at_ms === null ? null : Number(row.approved_at_ms),
        approvalRef: String(row.approval_ref),
        contentDigest: String(row.content_digest),
      }))

    sendOk(
      res,
      200,
      { capability: 'business.cycle.candidates', equipmentId, window: windowParsed.value, candidates, mappings, rejected },
      { count: candidates.length, mappingCount: mappings.length },
    )
    return true
  }

  /**
   * P012/W1：**计数映射正式发布**（最小入口，复用既有 `CountMappingService.publish()`）。
   *
   * 纪律：
   *  - 授权沿用 `policy.publish` + 设备作用域（服务内判定，不在 HTTP 层复制）；
   *  - 批准证据（approvedBy/approvedAt/approvalRef）与内容摘要由服务端校验并固化；
   *  - `status` 必须是 `APPROVED` 才可用于正式产量；`DRAFT`/`RETIRED` 会被拒绝使用；
   *  - 重复发布同一 `mappingId@version` 且内容一致 → 幂等；内容不同 → 冲突。
   * 不实现策略管理后台（列表/编辑/删除），仅发布。
   */
  if (path === `${PREFIX}/count-mappings` && req.method === 'POST') {
    const credential = await guardWriteCredential(handlers, req, res)
    if (credential === null) return true
    const token = credential.token
    const body = await readJson(req)
    if (!body.ok) {
      sendError(res, 400, 'invalid_argument', body.reason)
      return true
    }
    const raw = (body.body ?? {}) as Record<string, unknown>
    const mapping = raw.mapping as Record<string, unknown> | undefined
    if (!mapping || typeof mapping !== 'object') {
      sendError(res, 400, 'invalid_argument', 'mapping 必须是对象（mappingId/version/quantityPerCandidate/unit/countSlotId/status/approvedBy/approvedAt/approvalRef/equipmentIds）')
      return true
    }
    // Cookie 会话：用会话认证时刻（authorize 要求 actor.authenticatedAt === at），并传受控 actor
    const at = credential.kind === 'session' ? credential.authAt : handlers.now()
    const result = await handlers.countMappings.publish(handlers.db, {
      token,
      ...(credential.kind === 'session' ? { actor: credential.actor, authAt: credential.authAt } : {}),
      at,
      mapping: {
        mappingId: String(mapping.mappingId ?? ''),
        version: String(mapping.version ?? ''),
        quantityPerCandidate: mapping.quantityPerCandidate as never,
        unit: String(mapping.unit ?? ''),
        countSlotId: String(mapping.countSlotId ?? ''),
        status: String(mapping.status ?? '') as never,
        approvedBy: (mapping.approvedBy ?? null) as string | null,
        approvedAt: (mapping.approvedAt ?? null) as number | null,
        approvalRef: (mapping.approvalRef ?? null) as string | null,
        equipmentIds: Array.isArray(mapping.equipmentIds) ? (mapping.equipmentIds as string[]).map(String) : [],
        candidateScope: Array.isArray(mapping.candidateScope) ? (mapping.candidateScope as string[]).map(String) : ['*'],
      },
    } as never)
    if (result.ok) {
      const status = result.idempotentReplay === true ? 200 : 201
      sendOk(
        res,
        status,
        { capability: 'production.count.mapping.publish', mapping: result.mapping, idempotentReplay: result.idempotentReplay === true },
        { auditId: result.auditId ?? null, auditDegraded: result.auditDegraded === true },
      )
      return true
    }
    const code = String(result.code ?? 'COUNT_MAPPING_INVALID')
    const forbiddenCodes = new Set(['COUNT_MAPPING_AUTH_FAILED', 'COUNT_MAPPING_SCOPE_FORBIDDEN', 'AUTH_FORBIDDEN'])
    // 版本不可变冲突必须是 409（此前 COUNT_MAPPING_PUBLISH_CONFLICT 未登记 → 同键异内容被当成 400）
    const conflictCodes = new Set([
      'COUNT_MAPPING_CONFLICT',
      'COUNT_MAPPING_IMMUTABLE',
      'COUNT_MAPPING_DIGEST_MISMATCH',
      'COUNT_MAPPING_PUBLISH_CONFLICT',
    ])
    const httpStatus = forbiddenCodes.has(code) ? 403 : conflictCodes.has(code) ? 409 : 400
    sendError(res, httpStatus, httpStatus === 403 ? 'forbidden' : httpStatus === 409 ? 'business_conflict' : 'invalid_argument', result.issues?.[0]?.message ?? '计数映射发布被拒绝', {
      businessCode: code,
      codes: (result.issues ?? []).map((issue) => issue.code),
      reasons: (result.issues ?? []).map((issue) => issue.message),
    })
    return true
  }

  if (path === `${PREFIX}/cycle-confirmations` && req.method === 'POST') {
    const credential = await guardWriteCredential(handlers, req, res)
    if (credential === null) return true
    const token = credential.token
    const body = await readJson(req)
    if (!body.ok) {
      sendError(res, 400, 'invalid_argument', body.reason)
      return true
    }
    const payload = (body.body ?? {}) as Record<string, unknown>
    const shape = validateConfirmationPayload(payload, now)
    if (!shape.ok) {
      sendError(res, 400, 'invalid_argument', shape.reason)
      return true
    }
    const result = await handlers.cycles.confirm(handlers.db, {
      ...shape.value,
      token,
      ...(credential.kind === 'session' ? { actor: credential.actor, authAt: credential.authAt } : {}),
    })
    // 审计降级标记（成功/失败一致）：作为 writeHead 的一部分写出，绝不写后再 setHeader
    const extraHeaders: Record<string, string> = result.audit.auditDegraded ? { 'x-audit-degraded': '1' } : {}
    if (result.ok) {
      sendOk(
        res,
        result.idempotentReplay ? 200 : 201,
        cycleConfirmationDto(result),
        {
          capability: 'production.count.confirm',
          idempotentReplay: result.idempotentReplay,
          auditDegraded: result.audit.auditDegraded,
        },
        extraHeaders,
      )
      return true
    }
    const mapped = result.code === 'CYCLE_AUTH_FAILED'
      ? businessAuthFailureStatus(result.issues ?? [])
      : businessErrorStatus(result.code as CycleConfirmationErrorCode)
    sendError(
      res,
      mapped.status,
      mapped.errorCode,
      result.issues[0]?.message ?? '周期确认被拒绝',
      {
        businessCode: result.code,
        codes: result.issues.map((issue) => issue.code),
        paths: result.issues.map((issue) => issue.path),
        reasons: result.issues.map((issue) => issue.message),
        evidence: result.evidence,
        audit: result.audit,
      },
      extraHeaders,
    )
    return true
  }

  // ---------------- OEE 正式评价（写） ----------------
  if (path === `${PREFIX}/oee-evaluations` && req.method === 'POST') {
    const credential = await guardWriteCredential(handlers, req, res)
    if (credential === null) return true
    const token = credential.token
    const body = await readJson(req)
    if (!body.ok) {
      sendError(res, 400, 'invalid_argument', body.reason)
      return true
    }
    const shape = validateOeePayload((body.body ?? {}) as Record<string, unknown>)
    if (!shape.ok) {
      sendError(res, 400, 'invalid_argument', shape.reason)
      return true
    }
    const result = await handlers.metrics.evaluate(handlers.db, {
      ...shape.value,
      token,
      ...(credential.kind === 'session' ? { actor: credential.actor, authAt: credential.authAt } : {}),
    })
    if (result.ok) {
      sendOk(
        res,
        201,
        {
          capability: 'oee.evaluation.evaluate',
          status: result.idempotentReplay ? 'IDEMPOTENT_REPLAY' : 'PERSISTED',
          equipmentId: result.equipmentId,
          window: result.window,
          evaluationAt: result.evaluationAt,
          metrics: result.metrics,
          segments: result.segments,
          diagnostics: result.diagnostics,
          basis: result.basis,
          evaluatedFacts: result.evaluatedFacts,
          identity: result.identity,
          snapshotDigest: result.snapshotDigest,
          persisted: result.persisted,
          idempotentReplay: result.idempotentReplay,
          audit: result.audit,
        },
        { capability: 'oee.evaluation.evaluate', idempotentReplay: result.idempotentReplay },
      )
      return true
    }
    const mapped0 = metricErrorStatus(result.code as MetricEvaluationErrorCode)
    const mapped = result.code === 'METRIC_AUTH_FAILED' ? metricAuthFailureStatus(result.issues) : mapped0
    sendError(res, mapped.status, mapped.errorCode, result.issues[0]?.message ?? 'OEE 评价被拒绝', {
      businessCode: result.code,
      codes: result.issues.map((issue) => issue.code),
      paths: result.issues.map((issue) => issue.path),
      reasons: result.issues.map((issue) => issue.message),
      // 未落库也必须返回四态 readiness + 原因 + 证据（不得伪造数值）
      metrics: result.metrics,
      evaluatedFacts: result.evaluatedFacts,
      snapshotDigest: result.snapshotDigest,
      audit: result.audit,
    })
    return true
  }

  // ---------------- OEE 评价查询（只读） ----------------
  if (path.startsWith(`${PREFIX}/equipment/`) && path.includes('/oee-evaluations') && req.method === 'GET') {
    const isHistory = path.endsWith('/oee-evaluations/history')
    const suffix = isHistory ? '/oee-evaluations/history' : '/oee-evaluations'
    const equipmentId = path.slice(PREFIX.length + '/equipment/'.length, path.length - suffix.length)
    if (equipmentId.length === 0 || equipmentId.includes('/')) {
      sendError(res, 400, 'invalid_argument', '缺少设备 ID')
      return true
    }
    // 未带 from/to 的 GET：按"最近一次正式评价"返回（历史趋势仍要求显式窗口）
    const hasWindowParams = isHistory || url.searchParams.has('from') || url.searchParams.has('to')
    const parsedWindow = parseWindow(url)
    if (!parsedWindow.ok && hasWindowParams) {
      sendError(res, 400, 'invalid_argument', parsedWindow.reason)
      return true
    }
    const windowValue = parsedWindow.ok ? parsedWindow.value : { from: 0, to: 0 }
    const at = parseAt(url, now)
    if (!at.ok) {
      sendError(res, 400, 'invalid_argument', at.reason)
      return true
    }
    const readCredential = await resolveBusinessCredential(handlers, req, at.value)
    if (!readCredential.ok) {
      sendError(res, readCredential.status, 'unauthenticated', readCredential.issues[0]?.message ?? '必须经真实用户授权', {
        businessCode: readCredential.issues[0]?.code,
      })
      return true
    }
    const readParams = readCredential.kind === 'session'
      ? { token: '', actor: readCredential.actor, at: readCredential.authAt }
      : { token: bearerToken(req) ?? '', at: at.value }
    const result = isHistory
      ? await handlers.metrics.history(handlers.db, { equipmentId, window: windowValue, ...readParams })
      : hasWindowParams
        ? await handlers.metrics.latest(handlers.db, { equipmentId, window: windowValue, ...readParams })
        // 未提供窗口：返回"最近一次正式评价"（如实带出其真实评价窗口）
        : await handlers.metrics.latestAny(handlers.db, { equipmentId, at: readParams.at, ...(readParams.token ? { token: readParams.token } : {}), ...('actor' in readParams ? { actor: readParams.actor } : {}) } as never)
    if (result.ok) {
      sendOk(res, 200, {
        capability: isHistory ? 'oee.evaluation.history' : 'oee.evaluation.latest',
        equipmentId,
        // 缺省窗口查询时返回服务端**实际**评价窗口（不把检索范围当成评价区间）
        window: result.window ?? windowValue,
        metrics: result.metrics,
        history: result.history,
      })
      return true
    }
    const mapped0 = metricErrorStatus(result.code as MetricEvaluationErrorCode)
    const mapped = result.code === 'METRIC_AUTH_FAILED' ? metricAuthFailureStatus(result.issues) : mapped0
    sendError(res, mapped.status, mapped.errorCode, result.issues[0]?.message ?? '查询被拒绝', {
      businessCode: result.code,
      codes: result.issues.map((issue) => issue.code),
      reasons: result.issues.map((issue) => issue.message),
    })
    return true
  }

  // ---------------- OEE 原始重放（R-C1，只读计算） ----------------
  if (path.startsWith(`${PREFIX}/oee-evaluations/`) && path.endsWith('/replay') && req.method === 'POST') {
    const evaluationId = decodeURIComponent(path.slice(`${PREFIX}/oee-evaluations/`.length, path.length - '/replay'.length))
    if (evaluationId.length === 0 || evaluationId.includes('/')) {
      sendError(res, 400, 'invalid_argument', '缺少 evaluationId')
      return true
    }
    const credential = await guardWriteCredential(handlers, req, res)
    if (credential === null) return true
    const token = credential.token
    const at = parseAt(url, now)
    if (!at.ok) {
      sendError(res, 400, 'invalid_argument', at.reason)
      return true
    }
    // ORIGINAL Replay：只读计算。Cookie 会话用服务端 authAt 认证，业务 at 语义不变（Replay 纪律）。
    const result = await handlers.replays.replayOriginal(handlers.db, {
      evaluationId,
      token,
      at: at.value,
      ...(credential.kind === 'session' ? { actor: credential.actor, authAt: credential.authAt } : {}),
    } as never)
    const payload = {
      capability: 'oee.evaluation.replay',
      evaluationId: result.evaluationId,
      equipmentId: result.equipmentId,
      metricKey: result.metricKey,
      revision: result.revision,
      evaluationAt: result.evaluationAt,
      verdict: result.verdict,
      reproduced: result.verdict === 'REPRODUCED',
      metrics: result.metrics,
      differing: result.differing,
      unrecoverable: result.unrecoverable,
      restored: result.restored,
      audit: result.audit,
    }
    const headers: Record<string, string> = result.audit.auditDegraded ? { 'x-audit-degraded': '1' } : {}
    if (result.verdict === 'IRRECOVERABLE') {
      // P010：认证失败 401，授权失败（角色/作用域/职责分离）403 —— 按 issue codes 区分，不放宽判定
      // 只依据**结构化 issue codes**（不再匹配中文消息文本）
      const authzIssues = result.issues.filter((issue) =>
        ['AUTH_FORBIDDEN', 'AUTH_SCOPE_FORBIDDEN', 'AUTH_SCOPE_UNRESOLVABLE', 'AUTH_ROLE_AMBIGUOUS', 'AUTH_DUTY_SEPARATION'].includes(issue.code))
      const mapped = (result.code === 'METRIC_AUTH_FAILED' || authzIssues.length > 0
        ? metricAuthFailureStatus(result.issues.length > 0 ? result.issues : authzIssues)
        : replayErrorStatus((result.code ?? 'METRIC_REPLAY_INPUT_UNAVAILABLE') as ReplayErrorCode))
      sendError(
        res,
        mapped.status,
        mapped.errorCode,
        result.issues[0]?.message ?? '原始重放不可恢复',
        {
          businessCode: result.code,
          verdict: result.verdict,
          codes: result.issues.map((issue) => issue.code),
          reasons: result.issues.map((issue) => issue.message),
          unrecoverable: result.unrecoverable,
          reproduced: false,
          audit: result.audit,
        },
        headers,
      )
      return true
    }
    // REPRODUCED / DIVERGED 都属于"重放已完成"：差异通过 differing 表达（DIVERGED 用 409 更明确）
    const status = result.verdict === 'DIVERGED' ? 409 : 200
    sendOk(res, status, payload, { capability: 'oee.evaluation.replay', verdict: result.verdict, auditDegraded: result.audit.auditDegraded }, headers)
    return true
  }

  // ---------------- OEE 当前重评（R-C2，追加 revision） ----------------
  if (path === `${PREFIX}/oee-evaluations/re-evaluate` && req.method === 'POST') {
    const credential = await guardWriteCredential(handlers, req, res)
    if (credential === null) return true
    const token = credential.token
    const body = await readJson(req)
    if (!body.ok) {
      sendError(res, 400, 'invalid_argument', body.reason)
      return true
    }
    const shape = validateOeePayload((body.body ?? {}) as Record<string, unknown>)
    if (!shape.ok) {
      sendError(res, 400, 'invalid_argument', shape.reason)
      return true
    }
    const result = await handlers.replays.reEvaluateCurrent(handlers.db, {
      equipmentId: shape.value.equipmentId,
      window: shape.value.window,
      evaluationAt: shape.value.evaluationAt,
      token,
      policyRefs: shape.value.policyRefs as never,
      contextRef: shape.value.contextRef ?? null,
    })
    if (result.ok) {
      sendOk(res, 201, {
        capability: 'oee.evaluation.re-evaluate',
        status: 'RE_EVALUATED',
        basisMode: result.basisMode,
        equipmentId: result.equipmentId,
        window: result.window,
        previous: result.previous,
        persisted: result.persisted,
        idempotentReplay: result.idempotentReplay,
        audit: result.audit,
      }, { capability: 'oee.evaluation.re-evaluate', basisMode: 'CURRENT' })
      return true
    }
    const mapped0 = metricErrorStatus(result.code as MetricEvaluationErrorCode)
    const mapped = result.code === 'METRIC_AUTH_FAILED' ? metricAuthFailureStatus(result.issues) : mapped0
    // Replay-R01：认证/授权失败时不得返回任何历史业务数据（数值/readiness/摘要）；
    // 仅当授权通过（previous 已按设备作用域读取）后才附带历史 revision 概览。
    const authorizedFailure = result.code !== 'METRIC_AUTH_FAILED' && result.previous !== null
    sendError(res, mapped.status, mapped.errorCode, result.issues[0]?.message ?? '当前重评被拒绝', {
      businessCode: result.code,
      basisMode: 'CURRENT',
      codes: result.issues.map((issue) => issue.code),
      reasons: result.issues.map((issue) => issue.message),
      ...(authorizedFailure ? { previousRevision: result.previous?.revision ?? null } : {}),
    })
    return true
  }

  sendError(res, 404, 'not_found', `未找到业务接口 ${req.method} ${path}`)
  return true
}

/* ------------------------------------------------------------------ */
/* 请求体校验（shape 层；不做业务判定）                                */
/* ------------------------------------------------------------------ */

interface ParsedConfirmation {
  equipmentId: string
  at: number
  window: { from: number; to: number }
  candidateRefs: readonly CycleCandidateRef[]
  mappingRef: { mappingId: string; version: string; countSlotId: string }
  reason: string
}

function finishFactEntry(res: ServerResponse, result: Awaited<ReturnType<BusinessFactEntryService['submit']>>, successStatus: number): true {
  const headers: Record<string, string> = result.audit.auditDegraded ? { 'x-audit-degraded': '1' } : {}
  if (result.ok && result.fact !== null) {
    sendOk(
      res,
      successStatus,
      {
        factId: result.fact.factId,
        rootFactId: result.fact.rootFactId,
        revision: result.fact.revision,
        kind: result.fact.kind,
        status: result.fact.status,
        equipmentId: result.fact.equipmentId,
        recordedBy: result.fact.recordedBy,
        confirmedBy: result.fact.confirmedBy,
        effectiveFrom: result.fact.effectiveFrom,
        effectiveTo: result.fact.effectiveTo,
        idempotencyKey: result.fact.idempotencyKey,
        idempotentReplay: result.idempotentReplay,
        audit: result.audit,
      },
      { idempotentReplay: result.idempotentReplay },
      headers,
    )
    return true
  }
  let mapped = factEntryErrorStatus((result.code ?? 'FACT_ENTRY_INVALID') as FactEntryErrorCode)
  if (result.code === 'FACT_ENTRY_AUTH_FAILED') {
    // 认证失败（缺/错凭据、凭据过期、主体禁用、测试闸门）→ 401；权限/职责分离/作用域 → 403
    const unauthenticated = result.issues.some((issue) =>
      ['AUTH_UNAUTHENTICATED', 'AUTH_CREDENTIAL_EXPIRED', 'AUTH_CREDENTIAL_REVOKED', 'AUTH_PRINCIPAL_DISABLED', 'AUTH_TEST_GATE_INVALID'].includes(issue.code),
    )
    mapped = unauthenticated ? { status: 401, errorCode: 'unauthenticated' } : { status: 403, errorCode: 'forbidden' }
  }
  sendError(
    res,
    mapped.status,
    mapped.errorCode,
    result.issues[0]?.message ?? '业务事实操作被拒绝',
    {
      businessCode: result.code,
      codes: result.issues.map((issue) => issue.code),
      paths: result.issues.map((issue) => issue.path),
      reasons: result.issues.map((issue) => issue.message),
      audit: result.audit,
    },
    headers,
  )
  return true
}

/** 事实提交请求体校验（shape 层；身份/状态一律由服务端决定） */
function validateFactSubmitPayload(
  payload: Record<string, unknown>,
): { ok: true; value: { at: number | null; fact: Parameters<BusinessFactEntryService['submit']>[1]['fact'] } } | { ok: false; reason: string } {
  for (const forbidden of ['status', 'recordedBy', 'confirmedBy', 'confirmedAt', 'recordedAt', 'revision', 'replacesFactId']) {
    if (payload[forbidden] !== undefined) {
      return { ok: false, reason: `不得声明 ${forbidden}：状态/身份/版本只能由服务端与仓储决定` }
    }
  }
  const equipmentId = payload.equipmentId
  if (typeof equipmentId !== 'string' || equipmentId.trim().length === 0) return { ok: false, reason: 'equipmentId 必须是非空字符串' }
  const kind = payload.kind
  if (typeof kind !== 'string' || kind.length === 0) return { ok: false, reason: 'kind 必须是非空字符串' }
  if (kind === 'production.count') {
    return { ok: false, reason: '正式产量必须经 POST /api/v1/business/cycle-confirmations（候选 + 已批准映射 + claim），不得经业务录入直接写入' }
  }
  const effectiveFrom = Number(payload.effectiveFrom)
  if (!Number.isFinite(effectiveFrom)) return { ok: false, reason: 'effectiveFrom 必须是有限数值（epoch 毫秒）' }
  const effectiveToRaw = payload.effectiveTo
  const effectiveTo = effectiveToRaw === null || effectiveToRaw === undefined ? null : Number(effectiveToRaw)
  if (effectiveTo !== null && (!Number.isFinite(effectiveTo) || effectiveTo <= effectiveFrom)) {
    return { ok: false, reason: 'effectiveTo 必须是有限数值且 > effectiveFrom（半开区间）' }
  }
  const body = payload.payload
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, reason: 'payload 必须是对象（W1 载荷契约）' }
  const reason = payload.reason
  if (typeof reason !== 'string' || reason.trim().length === 0) return { ok: false, reason: 'reason 必须是非空字符串' }
  const atRaw = payload.at === undefined ? null : Number(payload.at)
  if (atRaw !== null && !Number.isFinite(atRaw)) return { ok: false, reason: 'at 必须是有限数值（epoch 毫秒）' }
  return {
    ok: true,
    value: {
      at: atRaw,
      fact: {
        equipmentId,
        kind: kind as never,
        effectiveFrom,
        effectiveTo,
        payload: body as Record<string, unknown>,
        source: typeof payload.source === 'string' ? (payload.source as never) : 'MANUAL',
        sourceRef: typeof payload.sourceRef === 'string' ? payload.sourceRef : `manual:${equipmentId}`,
        reason,
        evidenceRefs: Array.isArray(payload.evidenceRefs) ? (payload.evidenceRefs as string[]) : [],
        ...(typeof payload.idempotencyKey === 'string' ? { idempotencyKey: payload.idempotencyKey } : {}),
      },
    },
  }
}

type OeeShape = Omit<OeeEvaluationRequest, 'token'>

/** 客户端**不得**声明的内容字段（必须来自持久化权威来源） */
const OEE_FORBIDDEN_CONTENT_KEYS = ['policies', 'estimationPolicy', 'occurrences', 'gaps'] as const

/**
 * 正式 OEE 评价请求校验（W5-C-R01）。
 *
 * 只接受"引用"：`policyRefs.{state,downtime,context,cycle,approval}` = `{policyId, version}`。
 * 明确拒绝客户端声明的策略内容、估算策略、班次与缺口（这些必须来自 `business_policy` /
 * `business_approval_policy` / `shift.occurrence` 事实 / `data_gap`）。
 */
export function validateOeePayload(payload: Record<string, unknown>): ParseResult<OeeShape> {
  const equipmentId = payload.equipmentId
  if (typeof equipmentId !== 'string' || equipmentId.trim().length === 0) return { ok: false, reason: 'equipmentId 必须是非空字符串' }
  const window = payload.window as Record<string, unknown> | undefined
  if (!window || typeof window !== 'object') return { ok: false, reason: 'window 必须是 {from, to}' }
  const from = Number(window.from)
  const to = Number(window.to)
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return { ok: false, reason: 'window 必须满足 to > from（半开区间 [from, to)）' }
  // 评价时刻必须显式给出（Replay 纪律：不得用服务端当前时间）
  const evaluationAt = Number(payload.evaluationAt)
  if (!Number.isFinite(evaluationAt)) return { ok: false, reason: 'evaluationAt 必须显式提供（epoch 毫秒；不接受默认当前时间）' }

  // ① 拒绝客户端声明"内容"（策略/估算/班次/缺口）
  for (const key of OEE_FORBIDDEN_CONTENT_KEYS) {
    if (payload[key] !== undefined) {
      return {
        ok: false,
        reason: `不得声明 ${key}：该输入必须来自持久化权威来源（策略表 / shift.occurrence 事实 / data_gap），只允许通过引用指定`,
      }
    }
  }
  // ② 拒绝客户端声明指标数值与摘要
  for (const forbidden of ['value', 'readiness', 'identityDigest', 'resultDigest', 'factSetDigest', 'adoptedFacts', 'approvedBy', 'approvedAt', 'status']) {
    if (payload[forbidden] !== undefined) return { ok: false, reason: `不得声明 ${forbidden}：指标数值、摘要与批准状态只能由服务端计算/加载` }
  }

  // ③ 策略引用（只含 policyId/version）
  const policyRefs: EvaluationPolicyRefs = {}
  if (payload.policyRefs !== undefined) {
    if (typeof payload.policyRefs !== 'object' || payload.policyRefs === null || Array.isArray(payload.policyRefs)) {
      return { ok: false, reason: 'policyRefs 必须是对象 {state?,downtime?,context?,cycle?,approval?}' }
    }
    for (const [key, raw] of Object.entries(payload.policyRefs as Record<string, unknown>)) {
      if (!['state', 'downtime', 'context', 'cycle', 'approval'].includes(key)) {
        return { ok: false, reason: `policyRefs.${key} 不是已知策略类型（允许 state/downtime/context/cycle/approval）` }
      }
      if (raw === null || raw === undefined) continue
      const entry = raw as Record<string, unknown>
      const policyId = entry.policyId
      const version = entry.version
      if (typeof policyId !== 'string' || policyId.trim().length === 0) return { ok: false, reason: `policyRefs.${key}.policyId 必须是非空字符串` }
      if (typeof version !== 'string' || version.trim().length === 0) return { ok: false, reason: `policyRefs.${key}.version 必须是非空字符串` }
      for (const extra of ['approvedBy', 'approvedAt', 'status', 'scope', 'precedence', 'bindings']) {
        if (entry[extra] !== undefined) {
          return { ok: false, reason: `policyRefs.${key}.${extra} 不得由客户端声明（批准状态与内容由持久化策略表决定）` }
        }
      }
      policyRefs[key as keyof EvaluationPolicyRefs] = { policyId, version }
    }
  }
  if (payload.requestEstimation !== undefined && typeof payload.requestEstimation !== 'boolean') {
    return { ok: false, reason: 'requestEstimation 必须是布尔值' }
  }
  const contextRef = payload.contextRef === undefined || payload.contextRef === null ? null : String(payload.contextRef)
  return {
    ok: true,
    value: {
      equipmentId,
      window: { from, to },
      evaluationAt,
      policyRefs,
      ...(payload.requestEstimation === true ? { requestEstimation: true } : {}),
      contextRef,
    },
  }
}

export function validateConfirmationPayload(
  payload: Record<string, unknown>,
  now: () => number,
): ParseResult<ParsedConfirmation> {
  const equipmentId = payload.equipmentId
  if (typeof equipmentId !== 'string' || equipmentId.trim().length === 0) return { ok: false, reason: 'equipmentId 必须是非空字符串' }
  const window = payload.window as Record<string, unknown> | undefined
  if (!window || typeof window !== 'object') return { ok: false, reason: 'window 必须是 {from, to}' }
  const from = Number(window.from)
  const to = Number(window.to)
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    return { ok: false, reason: 'window 必须满足 to > from（半开区间 [from, to)）' }
  }
  const refs = payload.candidateRefs
  if (!Array.isArray(refs) || refs.length === 0) return { ok: false, reason: 'candidateRefs 必须是非空数组' }
  const candidateRefs: CycleCandidateRef[] = []
  for (const raw of refs) {
    const entry = raw as Record<string, unknown> | null
    if (!entry || typeof entry !== 'object') return { ok: false, reason: 'candidateRefs 每项必须是 {derivedKey, revision}' }
    const derivedKey = entry.derivedKey
    const revision = Number(entry.revision)
    if (typeof derivedKey !== 'string' || derivedKey.trim().length === 0) {
      return { ok: false, reason: 'candidateRefs[].derivedKey 必须是非空字符串' }
    }
    if (!Number.isInteger(revision) || revision < 1) return { ok: false, reason: 'candidateRefs[].revision 必须是 ≥1 的整数' }
    if (entry.countCandidate !== undefined || entry.quantity !== undefined || entry.instanceId !== undefined) {
      // 客户端不得声明数量/身份：候选内容只能来自 P009 持久化数据
      return { ok: false, reason: 'candidateRefs 不得携带 countCandidate/quantity/instanceId（服务端只接受持久化候选引用）' }
    }
    candidateRefs.push({ derivedKey, revision })
  }
  const mapping = payload.mappingRef as Record<string, unknown> | undefined
  if (!mapping || typeof mapping !== 'object') return { ok: false, reason: 'mappingRef 必须是 {mappingId, version, countSlotId}' }
  for (const field of ['mappingId', 'version', 'countSlotId'] as const) {
    if (typeof mapping[field] !== 'string' || (mapping[field] as string).trim().length === 0) {
      return { ok: false, reason: `mappingRef.${field} 必须是非空字符串` }
    }
  }
  const reason = payload.reason
  if (typeof reason !== 'string' || reason.trim().length === 0) return { ok: false, reason: 'reason 必须是非空字符串' }
  const atRaw = payload.at
  const at = atRaw === undefined ? now() : Number(atRaw)
  if (!Number.isFinite(at)) return { ok: false, reason: 'at 必须是有限数值（epoch 毫秒）' }
  if (payload.approvedBy !== undefined || payload.approvedAt !== undefined || payload.quantity !== undefined) {
    return { ok: false, reason: '不得声明 approvedBy/approvedAt/quantity：批准证据与数量只能来自持久化映射与 W4 契约' }
  }
  return {
    ok: true,
    value: {
      equipmentId,
      at,
      window: { from, to },
      candidateRefs,
      mappingRef: {
        mappingId: mapping.mappingId as string,
        version: mapping.version as string,
        countSlotId: mapping.countSlotId as string,
      },
      reason,
    },
  }
}
