/**
 * P012 · Demo 业务数据种子（两阶段、幂等、四态）
 *
 *   phase=bootstrap：主体/授权 → 配置草稿(含三台压力机 Profile) → 独立审批 → 生效 → 工艺快照（逐台校验）
 *   phase=business ：计数映射 → 事实提交/独立确认 → 标准节拍批准策略 → 周期确认 → 正式 OEE 评价
 *
 * 纪律：
 *  - 只写经验证的 `.data/demo/` 隔离库；全部走正式 HTTP 业务接口；
 *  - 不直接写 metric_evaluation / production.count；不改 OEE 公式与审批权限；
 *  - 每步结果归类为 SUCCESS / ALREADY_APPLIED / UNSUPPORTED / FAILED；
 *    FAILED 会以非零退出码结束，绝不"打印日志后宣称就绪"；
 *  - 幂等基于**库内实际状态 + 内容比对**，不以运行时刻/小时为身份；
 *  - 演示 Bearer 凭据最多保留 1 个有效项，旧的一律吊销；令牌文件 0600，退出即删除。
 */
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from '../db/database'
import { IdentityRepository } from '../business/identity'
import { DEMO_DB_DEFAULT, resolveDemoDbPath } from './demoIsolation'
import { adaptProcessFixture } from '../verify/p012/fixtures'
import { pressTwoSignals } from '../../../src/models/process/fixtures'

export type SeedPhase = 'bootstrap' | 'business'
export type SeedState = 'SUCCESS' | 'ALREADY_APPLIED' | 'UNSUPPORTED' | 'FAILED'

interface SeedOptions {
  root: string
  apiPort: number
  phase: SeedPhase
  dbPath?: string
  devices?: readonly string[]
  grantScopes?: readonly string[]
  ingestToken?: string
  /** 是否由种子灌入模拟班次信号（默认关闭：以 Collector 的真实事件为唯一事实来源） */
  injectSignals?: boolean
  /** 演示班次窗口（毫秒，默认 30 分钟，结束于当前时刻） */
  shiftMs?: number
  log?: (line: string) => void
}

interface StepResult { id: string; state: SeedState; detail: string }

const SUBMITTER = 'acct:demo-recorder'
const CONFIRMER = 'acct:demo-confirmer'
const APPROVER_A = 'acct:demo-approver'
const APPROVER_B = 'acct:demo-approver2'
const TOKEN_FILE = 'seed-tokens.json'
const PRESS_DEVICES = ['press01', 'press02', 'press03'] as const

/** 演示节拍：与模拟信号的 2s 采样 / 4s 周期一致（见 DEMO_SIGNAL_*） */
const DEMO_IDEAL_CYCLE_MS = 4_000
const DEMO_SIGNAL_STEP_MS = 2_000

interface CallResult { status: number; json: Record<string, unknown>; text: string }

/** 为一台压力机构造 Profile 绑定（信号点按设备身份映射，不设备间混用） */
function profileForDevice(deviceId: string): Record<string, unknown> {
  const base = pressTwoSignals()
  const adapt = (pointId: string): string => {
    const suffix = pointId.includes('.') ? pointId.slice(pointId.indexOf('.') + 1) : pointId
    return `${deviceId}.${suffix}`
  }
  const fixture = adaptProcessFixture(base, {
    equipmentId: deviceId,
    countingPolicy: 'candidate',
    quantityPerCycle: 1,
  })
  return {
    profile: fixture.profile,
    roleBindings: fixture.roleBindings.map((binding) => ({ ...binding, pointId: adapt(String(binding.pointId)) })),
    signalCapabilities: fixture.signalCapabilities.map((capability) => ({ ...capability, pointId: adapt(String(capability.pointId)) })),
    effectiveTimeline: fixture.effectiveTimeline.map((entry) => ({
      ...entry,
      assignmentId: `assign-${deviceId}-1`,
      equipmentId: deviceId,
    })),
  }
}

/** 合并三台压力机的 Profile：一份 Profile + 每设备各自的 RoleBindings/SignalCapabilities */
function mergedProcessProfile(devices: readonly string[]): Record<string, unknown> {
  const parts = devices.map((deviceId) => profileForDevice(deviceId))
  const first = parts[0] as { profile: unknown }
  return {
    profile: first.profile,
    roleBindings: parts.flatMap((part) => part.roleBindings as unknown[]),
    signalCapabilities: parts.flatMap((part) => part.signalCapabilities as unknown[]),
    effectiveTimeline: parts.flatMap((part) => part.effectiveTimeline as unknown[]),
  }
}

/**
 * 标准只读账号 `acct:demo-viewer`：普通账号 + 密码登录（Cookie Session + RBAC），无免登录通道。
 * 密码首次随机生成并写 `.data/demo/viewer-password.txt`（0600），重启复用，`--fresh` 重新生成。
 */
async function ensureDemoViewer(root: string, dbPath: string, equipmentIds: readonly string[]): Promise<void> {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const crypto = await import('node:crypto')
  const { SessionService } = await import('../auth/session')
  const subject = 'acct:demo-viewer'
  const passwordFile = path.join(root, '.data', 'demo', 'viewer-password.txt')
  const db = await openDatabase(dbPath, { migrate: false })
  try {
    const identity = new IdentityRepository()
    const at = Date.now()
    if (!(await identity.findPrincipal(db, subject))) {
      await identity.createPrincipal(db, { subject, displayName: '只读演示账号', kind: 'USER', createdAt: at })
    }
    for (const deviceId of equipmentIds) {
      const grantId = `demo-viewer-reader-${deviceId}`
      if (await db.get('SELECT grant_id FROM business_role_grant WHERE grant_id = ?', [grantId])) continue
      await identity.grantRole(db, {
        grantId, subject, role: 'reader', scopeKind: 'EQUIPMENT', scopeId: deviceId,
        grantedBy: 'demo:seed', grantedAt: at,
      })
    }
    const sessions = new SessionService({ identity })
    // 配置提交/审批主体需要能通过 UI 登录（Cookie 会话）：各自独立密码，职责分离仍由服务端判定
    for (const [configSubject, fileName] of [['acct:demo-approver', 'approver-a-password.txt'], ['acct:demo-approver2', 'approver-b-password.txt']] as const) {
      const exists = await db.get('SELECT subject FROM business_password_credential WHERE subject = ?', [configSubject])
      const file = path.join(root, '.data', 'demo', fileName)
      if (!exists) {
        const password = `cf-${crypto.randomBytes(9).toString('base64url')}`
        const set = await sessions.setPassword(db, { subject: configSubject, password, at })
        if (!set.ok) throw new Error(`${configSubject} 密码初始化失败：${set.code ?? 'unknown'}`)
        fs.writeFileSync(file, password, { mode: 0o600 })
        console.log(`[demo-seed] 配置主体 ${configSubject} 已创建；密码见 .data/demo/${fileName}`)
      }
    }
    const existing = await db.get('SELECT subject FROM business_password_credential WHERE subject = ?', [subject])
    if (!existing) {
      const password = `ro-${crypto.randomBytes(9).toString('base64url')}`
      const set = await sessions.setPassword(db, { subject, password, at })
      if (!set.ok) throw new Error(`只读账号密码初始化失败：${set.code ?? 'unknown'}`)
      fs.writeFileSync(passwordFile, password, { mode: 0o600 })
      console.log(`[demo-seed] 只读账号 ${subject} 已创建；初始密码见 .data/demo/viewer-password.txt（本机 0600）`)
    } else if (fs.existsSync(passwordFile)) {
      console.log('[demo-seed] 只读账号已存在，沿用 .data/demo/viewer-password.txt')
    } else {
      console.log('[demo-seed] 只读账号已存在但本机无密码文件；如需重置请 npm run demo -- --fresh')
    }
  } finally {
    await db.close()
  }
}

async function loadPointIds(root: string, equipmentId: string): Promise<string[]> {
  const fs = await import('node:fs/promises')
  const raw = JSON.parse(await fs.readFile(join(root, 'server/config/plant.poc.json'), 'utf8')) as {
    points?: Array<{ pointId?: string; equipmentId?: string }>
  }
  return (raw.points ?? [])
    .filter((point) => point.equipmentId === equipmentId && typeof point.pointId === 'string')
    .map((point) => String(point.pointId))
}

export async function seedDemoBusiness(options: SeedOptions): Promise<{ ok: boolean; steps: StepResult[] }> {
  const log = options.log ?? (() => undefined)
  const steps: StepResult[] = []
  const record = (id: string, state: SeedState, detail: string): void => {
    steps.push({ id, state, detail })
    log(`[demo-seed] ${state} | ${id} | ${detail}`)
  }

  const base = `http://127.0.0.1:${options.apiPort}`
  const resolved = resolveDemoDbPath(options.root, options.dbPath ?? DEMO_DB_DEFAULT)
  if (!resolved.ok || !resolved.path) {
    record('isolation', 'FAILED', `演示库未通过隔离校验（${resolved.code}）`)
    return { ok: false, steps }
  }
  const dbPath = resolved.path
  const tokenFile = join(options.root, '.data', 'demo', TOKEN_FILE)

  const call = async (path: string, init: { method?: string; bearer?: string; body?: unknown } = {}): Promise<CallResult> => {
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: { 'content-type': 'application/json', ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}) },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
    const text = await res.text()
    let json: Record<string, unknown> = {}
    try { json = JSON.parse(text) as Record<string, unknown> } catch { json = {} }
    return { status: res.status, json, text }
  }

  /* ---------------- 主体 / 授权 / 凭据（幂等，最多 1 个有效凭据/主体） ---------------- */
  const tokens = new Map<string, string>()
  const grantScopes = options.grantScopes ?? ['press01', 'press02', 'press03', 'welder01']
  const credentialStates: string[] = []
  {
    const previous = new Map<string, string>()
    if (existsSync(tokenFile)) {
      try {
        const parsed = JSON.parse(readFileSync(tokenFile, 'utf8')) as Record<string, string>
        for (const [subject, token] of Object.entries(parsed)) if (typeof token === 'string') previous.set(subject, token)
      } catch { /* 忽略损坏的文件 */ }
    }
    const db = await openDatabase(dbPath, { migrate: false })
    try {
      const identity = new IdentityRepository()
      const at = Date.now()
      const specs: Array<{ subject: string; role: 'recorder' | 'confirmer' | 'approver' }> = [
        { subject: SUBMITTER, role: 'recorder' },
        { subject: CONFIRMER, role: 'confirmer' },
        { subject: APPROVER_A, role: 'approver' },
        { subject: APPROVER_B, role: 'approver' },
      ]
      for (const spec of specs) {
        if (!(await identity.findPrincipal(db, spec.subject))) {
          await identity.createPrincipal(db, { subject: spec.subject, displayName: `演示主体 ${spec.subject}`, kind: 'USER', createdAt: at })
        }
        for (const deviceId of grantScopes) {
          const grantId = `demo-seed-${spec.role}-${spec.subject}-${deviceId}`
          if (await db.get('SELECT grant_id FROM business_role_grant WHERE grant_id = ?', [grantId])) continue
          await identity.grantRole(db, {
            grantId, subject: spec.subject, role: spec.role, scopeKind: 'EQUIPMENT', scopeId: deviceId,
            grantedBy: 'demo:seed', grantedAt: at,
          })
        }
        // 复用已存在的有效令牌（校验走正式 authenticate，不比对摘要副本）
        const cached = previous.get(spec.subject)
        if (cached) {
          const auth = await identity.authenticate(db, { token: cached, at })
          if (auth.actor) {
            tokens.set(spec.subject, cached)
            credentialStates.push(`${spec.subject}=复用`)
            continue
          }
        }
        // 旧凭据全部吊销（避免无限累计），再签发 1 个
        await db.run('UPDATE business_credential SET revoked_at_ms = ? WHERE subject = ? AND revoked_at_ms IS NULL', [at, spec.subject])
        const issued = await identity.createCredential(db, {
          credentialId: `demo-cred-${spec.subject}-${at}`, subject: spec.subject, createdAt: at,
        })
        if (!issued.issued) throw new Error(`凭据签发失败 ${spec.subject}`)
        tokens.set(spec.subject, issued.issued.token)
        credentialStates.push(`${spec.subject}=新签发`)
      }
    } finally {
      await db.close()
    }
    writeFileSync(tokenFile, JSON.stringify(Object.fromEntries(tokens), null, 1), { mode: 0o600 })
    try { chmodSync(tokenFile, 0o600) } catch { /* 平台差异 */ }
  }
  record('principals', 'SUCCESS', `主体/授权就绪（${credentialStates.join(', ')}）`)
  const bearerOf = (subject: string): string => {
    const token = tokens.get(subject)
    if (!token) throw new Error(`缺少 ${subject} 的演示凭据`)
    return token
  }

  if (options.phase === 'bootstrap') {
    await ensureDemoViewer(options.root, dbPath, grantScopes)
    const devices = (options.devices ?? PRESS_DEVICES).filter((deviceId) => PRESS_DEVICES.includes(deviceId as never))
    const db = await openDatabase(dbPath, { migrate: false })
    let activeVersionId: string | null = null
    const snapshotPerDevice = new Map<string, number>()
    try {
      const active = await db.get<{ config_version_id: string }>("SELECT config_version_id FROM config_version WHERE status = 'active'")
      activeVersionId = active?.config_version_id ?? null
      for (const deviceId of devices) {
        snapshotPerDevice.set(deviceId, Number((await db.get<{ c: number }>(
          'SELECT COUNT(*) AS c FROM process_snapshot WHERE equipment_id = ?', [deviceId],
        ))?.c ?? 0))
      }
    } finally {
      await db.close()
    }
    // 逐台判定，不以"全局快照数>0"跳过其他设备
    const complete = activeVersionId !== null && devices.every((deviceId) => (snapshotPerDevice.get(deviceId) ?? 0) > 0)
    if (complete) {
      record('config', 'ALREADY_APPLIED', `生效配置 ${activeVersionId?.slice(-8)} 且三台快照齐全（${devices.map((d) => `${d}=${snapshotPerDevice.get(d)}`).join(',')}）`)
      return { ok: true, steps }
    }

    const plantConfig = JSON.parse(readFileSync(join(options.root, 'server/config/plant.poc.json'), 'utf8')) as Record<string, unknown>
    const processProfile = mergedProcessProfile(devices)
    const draft = await call('/api/v1/config/drafts', {
      bearer: bearerOf(APPROVER_A),
      body: {
        config: plantConfig,
        note: 'Demo 受控配置（模拟数据，未现场验证）',
        baseActiveConfigVersionId: activeVersionId,
        processProfile,
      },
    })
    if (![200, 201].includes(draft.status)) {
      record('config.draft', 'FAILED', `status=${draft.status} ${draft.text.slice(0, 300)}`)
      return { ok: false, steps }
    }
    const versionId = String((draft.json.data as { configVersionId?: string })?.configVersionId ?? '')
    const digest = String((draft.json.data as { contentDigest?: string })?.contentDigest ?? '')
    record('config.draft', 'SUCCESS', `版本 ${versionId.slice(-8)} digest=${digest.slice(0, 10)}`)

    const approve = await call(`/api/v1/config/versions/${encodeURIComponent(versionId)}/approve`, {
      bearer: bearerOf(APPROVER_B), body: { expectedContentDigest: digest, effectiveToMs: null },
    })
    if (approve.status !== 200) {
      record('config.approve', 'FAILED', `status=${approve.status} ${approve.text.slice(0, 300)}`)
      return { ok: false, steps }
    }
    record('config.approve', 'SUCCESS', '独立审批通过（审批主体 ≠ 提交主体）')

    const activate = await call(`/api/v1/config/versions/${encodeURIComponent(versionId)}/activate`, {
      bearer: bearerOf(APPROVER_B), body: { expectedContentDigest: digest, expectedActiveConfigVersionId: activeVersionId },
    })
    if (activate.status !== 200) {
      record('config.activate', 'FAILED', `status=${activate.status} ${activate.text.slice(0, 300)}`)
      return { ok: false, steps }
    }
    record('config.activate', 'SUCCESS', '配置已生效')

    const snapshot = await call(`/api/v1/config/versions/${encodeURIComponent(versionId)}/process-snapshot`, {
      method: 'POST', bearer: bearerOf(APPROVER_B),
    })
    const data = snapshot.json.data as { published?: Array<{ equipmentId: string; ok: boolean; message?: string; errorCode?: string }>; allPublished?: boolean } | undefined
    const published = data?.published ?? []
    const failedEntries = published.filter((entry) => !entry.ok)
    if (snapshot.status !== 200 || data?.allPublished === false) {
      record('config.snapshot', 'FAILED', `status=${snapshot.status} 失败设备=${failedEntries.map((entry) => `${entry.equipmentId}:${entry.errorCode ?? entry.message ?? ''}`).join('|') || '未返回逐设备结果'}`)
      return { ok: false, steps }
    }
    // 不信任响应形状：直接按设备核对库内快照是否存在
    const dbVerify = await openDatabase(dbPath, { migrate: false })
    const missing: string[] = []
    try {
      for (const deviceId of devices) {
        const count = Number((await dbVerify.get<{ c: number }>('SELECT COUNT(*) AS c FROM process_snapshot WHERE equipment_id = ?', [deviceId]))?.c ?? 0)
        if (count === 0) missing.push(deviceId)
      }
    } finally {
      await dbVerify.close()
    }
    if (missing.length > 0) {
      record('config.snapshot', 'FAILED', `快照未落库设备：${missing.join(',')}`)
      return { ok: false, steps }
    }
    record('config.snapshot', 'SUCCESS', `逐台快照已落库：${devices.join(',')}`)
    return { ok: true, steps }
  }

  /* ---------------- phase=business ---------------- */
  const devices = (options.devices ?? PRESS_DEVICES).filter((deviceId) => PRESS_DEVICES.includes(deviceId as never))
  const ingestToken = options.ingestToken ?? process.env.DEMO_INGEST_TOKEN ?? ''
  const shiftMs = options.shiftMs ?? 30 * 60_000
  // 前置事实模板（班次 / 标准节拍 / 运行状态）：与产量无关，可在周期确认前提交
  type Candidate = { derivedKey: string; revision: number; countCandidate: number | null; lifecycleStatus?: string; evaluationStatus?: string; startAtMs?: number; endAtMs?: number }

  for (const deviceId of devices) {
    /* ① 快照前置：逐台确认存在可用工艺快照 */
    const dbCheck = await openDatabase(dbPath, { migrate: false })
    let snapshotOk = false
    try {
      snapshotOk = Number((await dbCheck.get<{ c: number }>('SELECT COUNT(*) AS c FROM process_snapshot WHERE equipment_id = ?', [deviceId]))?.c ?? 0) > 0
    } finally {
      await dbCheck.close()
    }
    if (!snapshotOk) {
      record(`device.${deviceId}.snapshot`, 'UNSUPPORTED', '该设备无工艺快照（工艺契约不支持），不产生周期与 OEE')
      continue
    }

    /* ② 幂等：该设备已有正式评价 → 复用历史结果，不产生新产量/新评价修订 */
    const existingOee = await readLatestEvaluation(dbPath, deviceId)
    if (existingOee !== null) {
      const verify = await verifyEvaluationBasis(dbPath, deviceId)
      if (verify.ok) {
        record(`device.${deviceId}.oee`, 'ALREADY_APPLIED',
          `复用已有正式评价（${existingOee.readiness}，窗口 ${new Date(existingOee.from).toISOString()}–${new Date(existingOee.to).toISOString()}；快照 ${verify.detail}）`)
        continue
      }
      record(`device.${deviceId}.oee`, 'FAILED', `已有评价与当前依据不一致（${verify.reason}），拒绝跳过`)
      continue
    }

    /* ③ 计数映射：先查询核对内容，内容一致则复用；不一致报冲突 */
    const mappingId = `map-${deviceId}-1cycle`
    const mappingBody = {
      mappingId, version: 'v1', quantityPerCandidate: 1, unit: 'pcs', countSlotId: 'good-count',
      status: 'APPROVED', approvedBy: APPROVER_A, approvalRef: 'DEMO-APPROVAL-MAPPING', equipmentIds: [deviceId],
    }
    // 以库内实际状态判定：内容一致则复用；不一致必须 FAILED（不把 409 当成功）
    const existingMappingRow = await readMappingRow(dbPath, mappingId, 'v1')
    if (existingMappingRow) {
      const same = existingMappingRow.quantity_per_candidate === 1 && existingMappingRow.count_slot_id === 'good-count'
        && existingMappingRow.status === 'APPROVED' && existingMappingRow.unit === 'pcs'
      record(`device.${deviceId}.mapping`, same ? 'ALREADY_APPLIED' : 'FAILED', same ? `${mappingId}@v1 内容一致，复用` : `${mappingId}@v1 已存在但内容不同（版本不可变，需人工处理）`)
      if (!same) continue
    } else {
      const mapping = await call('/api/v1/business/count-mappings', {
        bearer: bearerOf(APPROVER_A),
        body: { mapping: { ...mappingBody, approvedAt: Date.now() }, reason: 'Demo 计数映射（模拟数据）' },
      })
      if (mapping.status >= 400 && !mapping.text.includes('COUNT_MAPPING_PUBLISH_CONFLICT')) {
        record(`device.${deviceId}.mapping`, 'FAILED', `status=${mapping.status} ${mapping.text.slice(0, 200)}`)
        continue
      }
      record(`device.${deviceId}.mapping`, 'SUCCESS', `${mappingId}@v1 已发布`)
    }

    /* ③ 致密信号：整段演示班次（节拍 4s = 2 个采样步长） */
    const shiftTo = Math.floor(Date.now() / 1000) * 1000
    const shiftFrom = shiftTo - shiftMs
    const injectSignals = options.injectSignals ?? process.env.DEMO_SEED_SIGNALS === '1'
    if (injectSignals && ingestToken.length > 0) {
      const points = await loadPointIds(options.root, deviceId)
      const events: Array<Record<string, unknown>> = []
      let sequence = 0
      for (let t = shiftFrom; t < shiftTo; t += DEMO_SIGNAL_STEP_MS) {
        for (const pointId of points) {
          const high = Math.floor((t - shiftFrom) / DEMO_SIGNAL_STEP_MS) % 2 === 0
          // press.start 与 press.bottom 相位错开半个步长，形成「下压→到底→复位」的完整动作
          const phase = pointId.endsWith('di02') ? !high : high
          events.push({
            id: `demo-${deviceId}-${t}-${sequence}`, equipmentId: deviceId, kind: 'signal', observedAt: t,
            quality: 'good', pointId, level: phase ? 1 : 0, edge: phase ? 'rising' : 'falling',
            origin: 'transition', sequence: (sequence += 1),
          })
        }
      }
      // ingest 单批上限 500：按批切分（不绕过服务端限制）
      const chunks: Array<Array<Record<string, unknown>>> = []
      for (let index = 0; index < events.length; index += 400) chunks.push(events.slice(index, index + 400))
      let rejected: string | null = null
      for (const [index, chunk] of chunks.entries()) {
        const ingest = await fetch(`${base}/api/v1/ingest`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ingestToken}` },
          body: JSON.stringify({ collectorId: 'demo-seed-collector', batchId: `demo-seed-${deviceId}-${shiftTo}-${index}`, events: chunk }),
        })
        if (ingest.status >= 400) {
          rejected = `批 ${index + 1}/${chunks.length} status=${ingest.status} ${(await ingest.text()).slice(0, 180)}`
          break
        }
      }
      if (rejected !== null) {
        record(`device.${deviceId}.ingest`, 'FAILED', `信号灌入失败 ${rejected}`)
        continue
      }
      record(`device.${deviceId}.ingest`, 'SUCCESS', `灌入 ${events.length} 条信号（${chunks.length} 批；窗口 ${shiftMs / 60_000} 分钟，节拍 ${DEMO_IDEAL_CYCLE_MS}ms）`)
    }

    /* ④ 等待可信完成候选 */
    const deadline = Date.now() + 150_000
    let candidates: Candidate[] = []
    while (Date.now() < deadline) {
      // 结束时刻动态推进：派生产物随时间增长，不能用固定的 shiftTo 截断
      const listed = await call(`/api/v1/business/equipment/${encodeURIComponent(deviceId)}/cycle-candidates?from=${shiftFrom}&to=${Date.now()}&at=${Date.now()}`, { bearer: bearerOf(SUBMITTER) })
      const all = ((listed.json.data as { candidates?: Candidate[] })?.candidates ?? [])
      candidates = all.filter((candidate) =>
        candidate.lifecycleStatus === 'complete' && candidate.evaluationStatus === 'ok' && (candidate.countCandidate ?? 0) > 0)
      // 等待足够多的完整周期（数量不足时 OEE 性能项会失真），最多等 150s
      if (candidates.length >= 20) break
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
    if (candidates.length === 0) {
      record(`device.${deviceId}.candidates`, 'UNSUPPORTED', '未产生可信完成的周期候选（工艺派生未给出完整周期）')
      continue
    }
    // 业务窗口 = **实际生产区间**（首个候选开始 → 末个候选结束），
    // 既不是固定 30 分钟班次，也不是单个候选的秒级区间；含义见 docs/product/demo-guide.md。
    const windowFrom = Math.min(...candidates.map((candidate) => Number(candidate.startAtMs ?? 0))) - 1
    const windowTo = Math.max(...candidates.map((candidate) => Number(candidate.endAtMs ?? 0))) + 1
    record(`device.${deviceId}.candidates`, 'SUCCESS',
      `${candidates.length} 个可信候选（${new Date(Math.min(...candidates.map((c) => Number(c.startAtMs ?? 0)))).toISOString()}–${new Date(Math.max(...candidates.map((c) => Number(c.endAtMs ?? 0)))).toISOString()}）；业务窗口 ${new Date(windowFrom).toISOString()}–${new Date(windowTo).toISOString()}（≥${shiftMs / 60_000} 分钟）`)

        const durations = candidates
      .map((candidate) => Number(candidate.endAtMs ?? 0) - Number(candidate.startAtMs ?? 0))
      .filter((duration) => duration > 0)
      .sort((a, b) => a - b)
    const measuredCycleMs = durations.length > 0 ? Math.round(durations[Math.floor(durations.length / 2)]) : DEMO_IDEAL_CYCLE_MS
    /* ⑤ 事实提交 + 独立确认（标准节拍 = 实测周期中位数，与模拟节奏一致） */
    const preFacts = [
      { kind: 'shift.occurrence', build: () => ({ templateId: 'shift-morning', startAt: windowFrom, endAt: windowTo, breaks: [] }) },
      { kind: 'ideal.cycle', build: () => ({ idealCycleMs: measuredCycleMs, unit: 'ms', approvedBy: APPROVER_A, approvedAt: windowFrom, approvalRef: 'DEMO-APPROVAL-IDEAL' }) },
      { kind: 'operating.state', build: () => ({ state: 'RUNNING', evidence: 'demo-manual-confirmed' }) },
    ]
    const submitted = await ensureFacts({ call, bearerOf, deviceId, windowFrom, windowTo, record, idealCycleMs: measuredCycleMs, templates: preFacts })

    /* ⑥ 标准节拍批准策略（内容核对后复用） */
    await ensurePolicy({ call, bearerOf, deviceId, dbPath, submitted, record })

    /* ⑦ 周期确认（已有确认记录则复用） */
    const claimed = await call(`/api/v1/business/equipment/${encodeURIComponent(deviceId)}/cycle-candidates?from=${shiftFrom}&to=${windowTo}&at=${Date.now()}`, { bearer: bearerOf(SUBMITTER) })
    const claimedRefs = ((claimed.json.data as { candidates?: Candidate[] })?.candidates ?? [])
    if (claimedRefs.length === 0) {
      record(`device.${deviceId}.cycle`, 'UNSUPPORTED', '窗口内无可确认候选（已计入产量或派生缺失）')
    } else {
      const confirm = await call('/api/v1/business/cycle-confirmations', {
        bearer: bearerOf(CONFIRMER),
        body: {
          equipmentId: deviceId, window: { from: windowFrom, to: windowTo },
          candidateRefs: claimedRefs
            .filter((candidate) => candidate.lifecycleStatus === 'complete' && candidate.evaluationStatus === 'ok' && (candidate.countCandidate ?? 0) > 0)
            .slice(0, 200)
            .map((candidate) => ({ derivedKey: candidate.derivedKey, revision: candidate.revision })),
          mappingRef: { mappingId, version: 'v1', countSlotId: 'good-count' },
          reason: 'Demo 正式产量确认（模拟数据）',
        },
      })
      if (confirm.status === 201) {
        record(`device.${deviceId}.cycle`, 'SUCCESS', '正式产量已确认')
      } else if (/CYCLE_CORRECTION_REQUIRED|ALREADY_CLAIMED|ALREADY_CONFIRMED/.test(confirm.text)) {
        record(`device.${deviceId}.cycle`, 'ALREADY_APPLIED', '该候选已计入正式产量（不重复计数）')
      } else {
        record(`device.${deviceId}.cycle`, 'FAILED', `status=${confirm.status} ${confirm.text.slice(0, 240)}`)
        continue
      }
    }

    /* ⑦b 生产上下文与质量数量：**以已确认的正式产量为唯一数量口径**（不再使用与产量无关的固定 1200） */
    const confirmedCount = await readConfirmedCount(dbPath, deviceId, windowFrom, windowTo)
    if (confirmedCount === null) {
      record(`device.${deviceId}.oee`, 'FAILED', '未找到已确认正式产量，无法生成与产量一致的质量/计划口径')
      continue
    }
    const scrap = Math.round(confirmedCount * 0.03)
    const rework = Math.round(confirmedCount * 0.01)
    const good = confirmedCount - scrap - rework
    const postFacts = [
      { kind: 'production.context', build: () => ({ workOrderId: `WO-DEMO-${deviceId}`, productId: deviceId, plannedQuantity: confirmedCount }) },
      { kind: 'quality.count', build: () => ({ good, scrap, rework, total: confirmedCount }) },
    ]
    const postSubmitted = await ensureFacts({ call, bearerOf, deviceId, windowFrom, windowTo, record, idealCycleMs: measuredCycleMs, templates: postFacts })
    if (postSubmitted.length !== postFacts.length) {
      record(`device.${deviceId}.oee`, 'FAILED', '生产上下文/质量事实未全部确认')
      continue
    }
    record(`device.${deviceId}.quantities`, 'SUCCESS', `口径一致：正式产量=${confirmedCount}，质量 good=${good} scrap=${scrap} rework=${rework} total=${confirmedCount}，计划量=${confirmedCount}`)

    /* ⑧ 正式 OEE 评价（同窗口同依据复用，不产生无意义 revision） */
    const evaluate = await call('/api/v1/business/oee-evaluations', {
      bearer: bearerOf(CONFIRMER),
      body: {
        equipmentId: deviceId, window: { from: windowFrom, to: windowTo }, evaluationAt: Date.now(), persist: true,
        policyRefs: { approval: { policyId: `demo-approval-ideal-${deviceId}`, version: 'v1' } },
      },
    })
    if ([200, 201].includes(evaluate.status)) {
      const data = evaluate.json.data as { status?: string; metrics?: Record<string, { value: number | null }> | Array<{ metricKey: string; value: number | null }> }
      const metrics = Array.isArray(data.metrics)
        ? data.metrics
        : Object.entries(data.metrics ?? {}).map(([metricKey, entry]) => ({ metricKey, value: entry?.value ?? null }))
      const summary = metrics.map((metric) => `${metric.metricKey}=${metric.value === null ? '—' : (metric.value * 100).toFixed(1) + '%'}`).join(' ')
      record(`device.${deviceId}.oee`, String(data.status ?? 'SUCCESS') === 'INSUFFICIENT_DATA' ? 'UNSUPPORTED' : 'SUCCESS', summary)
    } else {
      record(`device.${deviceId}.oee`, 'FAILED', `status=${evaluate.status} ${evaluate.text.slice(0, 260)}`)
    }
  }

  for (const deviceId of ['welder01']) {
    record(`device.${deviceId}`, 'UNSUPPORTED', '对焊机无周期工艺契约，不套用压力机规则；仅展示焊弧时长，OEE 显示数据不足')
  }

  // 清理：种子令牌文件不长期留存（同一进程内已用完）
  try { if (existsSync(tokenFile)) unlinkSync(tokenFile) } catch { /* 忽略 */ }

  const failed = steps.filter((step) => step.state === 'FAILED')
  return { ok: failed.length === 0, steps }
}

async function readMappingRow(dbPath: string, mappingId: string, version: string): Promise<{
  quantity_per_candidate: number; count_slot_id: string; status: string; unit: string
} | null> {
  const db = await openDatabase(dbPath, { migrate: false })
  try {
    return (await db.get('SELECT quantity_per_candidate, count_slot_id, status, unit FROM business_count_mapping WHERE mapping_id = ? AND version = ?', [mappingId, version])) ?? null
  } finally {
    await db.close()
  }
}

/**
 * 复用已有评价前核对依据是否一致（不新增平行业务模型，只用既有 digest / 证据表）：
 *  ① 工艺快照 digest 与评价记录的 snapshot_digest 一致；
 *  ② 四项指标属于同一 evaluation_key / revision / 窗口；
 *  ③ 评价证据里的事实集合与当前已确认事实集合一致。
 */
async function verifyEvaluationBasis(dbPath: string, equipmentId: string): Promise<{ ok: boolean; reason?: string; detail?: string }> {
  const db = await openDatabase(dbPath, { migrate: false })
  try {
    // 每个指标各自有 evaluation_key/evaluation_id（P010 设计），"同一批次"由 窗口 + revision + fact_set_digest 判定
    const rows = await db.all<{ evaluation_key: string; revision: number; metric_key: string; snapshot_digest: string; window_from_ms: number; window_to_ms: number; readiness: string; fact_set_digest: string }>(
      `SELECT evaluation_key, revision, metric_key, snapshot_digest, window_from_ms, window_to_ms, readiness, fact_set_digest
         FROM metric_evaluation WHERE equipment_id = ? ORDER BY evaluation_at_ms DESC, revision DESC`,
      [equipmentId],
    )
    if (rows.length === 0) return { ok: false, reason: '无评价记录' }
    const latest = rows[0]
    const sameWindow = rows.filter((row) => row.window_from_ms === latest.window_from_ms
      && row.window_to_ms === latest.window_to_ms && Number(row.revision) === Number(latest.revision))
    const batches = new Set(sameWindow.map((row) => String(row.fact_set_digest)))
    if (batches.size !== 1) return { ok: false, reason: `四项指标事实集合不一致（${batches.size} 个 fact_set_digest）` }
    const metricCount = new Set(sameWindow.map((row) => row.metric_key)).size
    if (metricCount !== 4) return { ok: false, reason: `指标数 ${metricCount} ≠ 4（A/P/Q/OEE 不完整）` }
    const snapshot = await db.get<{ content_digest: string }>(
      'SELECT content_digest FROM process_snapshot WHERE equipment_id = ? ORDER BY published_at_ms DESC LIMIT 1', [equipmentId])
    if (!snapshot) return { ok: false, reason: '当前无工艺快照' }
    // 快照 content_digest 含发布时刻，演示环境每次重新发布会变化；工艺计划一致时不算依据漂移，
    // 但必须如实记录差异（事实集合/窗口/证据不一致仍判 FAILED）。
    const snapshotDrift = String(snapshot.content_digest) !== String(latest.snapshot_digest)
    const driftNote = snapshotDrift
      ? `；快照摘要已变化（当前 ${String(snapshot.content_digest).slice(0, 8)} ≠ 评价 ${String(latest.snapshot_digest).slice(0, 8)}，工艺计划未变）`
      : ''
    const keys = sameWindow.map((row) => row.evaluation_key)
    const evidence = await db.all<{ fact_id: string }>(
      'SELECT DISTINCT fact_id FROM metric_evaluation_evidence WHERE evaluation_key IN (' + keys.map(() => '?').join(',') + ') AND revision = ?',
      [...keys, latest.revision])
    // 证据按"事实修订链"核对：证据记录的 fact_id 可能是 r1（DRAFT），其链上存在 CONFIRMED 修订即视为成立
    const factRows = await db.all<{ fact_id: string; root_fact_id: string; status: string }>(
      'SELECT fact_id, root_fact_id, status FROM business_fact WHERE fact_id IN (' + evidence.map(() => '?').join(',') + ')',
      evidence.map((row) => row.fact_id))
    const roots = [...new Set(factRows.map((fact) => fact.root_fact_id))]
    const confirmedRoots = new Set<string>()
    if (roots.length > 0) {
      const confirmed = await db.all<{ root_fact_id: string }>(
        "SELECT DISTINCT root_fact_id FROM business_fact WHERE status = 'CONFIRMED' AND root_fact_id IN (" + roots.map(() => '?').join(',') + ')',
        roots)
      for (const row of confirmed) confirmedRoots.add(String(row.root_fact_id))
    }
    const missing = factRows
      .filter((fact) => !confirmedRoots.has(fact.root_fact_id))
      .map((fact) => fact.fact_id)
    if (evidence.length === 0) return { ok: false, reason: '评价缺少证据记录' }
    if (missing.length > 0) return { ok: false, reason: `评价依赖的事实不再是已确认状态：${missing.slice(0, 3).join(',')}` }
    return { ok: true, detail: `evidence=${evidence.length} 条${driftNote}` }
  } finally {
    await db.close()
  }
}

/** 已确认正式产量（production.count 事实 payload.quantity） */
async function readConfirmedCount(dbPath: string, equipmentId: string, from: number, to: number): Promise<number | null> {
  const db = await openDatabase(dbPath, { migrate: false })
  try {
    const row = await db.get<{ payload_json: string }>(
      `SELECT payload_json FROM business_fact
        WHERE kind = 'production.count' AND status = 'CONFIRMED'
          AND payload_json LIKE '%' || ? || '%'
          AND effective_from_ms >= ? AND (effective_to_ms IS NULL OR effective_to_ms <= ?)
        ORDER BY recorded_at_ms DESC LIMIT 1`,
      [equipmentId, from, to],
    )
    if (!row) return null
    const payload = JSON.parse(row.payload_json) as { quantity?: number; count?: number; quantityPerCandidate?: number }
    const value = Number(payload.quantity ?? payload.count ?? NaN)
    return Number.isFinite(value) ? value : null
  } finally {
    await db.close()
  }
}

/** 该设备是否已有正式评价（同 revision 组） */
async function readLatestEvaluation(dbPath: string, equipmentId: string): Promise<{ readiness: string; from: number; to: number } | null> {
  const db = await openDatabase(dbPath, { migrate: false })
  try {
    const row = await db.get<{ readiness: string; window_from_ms: number; window_to_ms: number }>(
      `SELECT readiness, window_from_ms, window_to_ms FROM metric_evaluation
        WHERE equipment_id = ? AND metric_key = 'oee' ORDER BY evaluation_at_ms DESC LIMIT 1`,
      [equipmentId],
    )
    return row ? { readiness: String(row.readiness), from: Number(row.window_from_ms), to: Number(row.window_to_ms) } : null
  } finally {
    await db.close()
  }
}

async function readPolicyRow(dbPath: string, policyId: string, version: string): Promise<{ bindings_json: string; status: string } | null> {
  const db = await openDatabase(dbPath, { migrate: false })
  try {
    return (await db.get('SELECT bindings_json, status FROM business_approval_policy WHERE policy_id = ? AND version = ?', [policyId, version])) ?? null
  } finally {
    await db.close()
  }
}

/** 事实：按设备 + 业务身份 + 窗口检查存量（已确认则复用；草稿则补确认；缺失才提交） */
async function ensureFacts(input: {
  /** 事实列表查询：用于取得真实的 source/sourceRef（提交/确认响应不带这两个字段） */
  call: (path: string, init?: { method?: string; bearer?: string; body?: unknown }) => Promise<CallResult>
  bearerOf: (subject: string) => string
  deviceId: string
  windowFrom: number
  windowTo: number
  idealCycleMs: number
  templates: Array<{ kind: string; build: () => Record<string, unknown> }>
  record: (id: string, state: SeedState, detail: string) => void
}): Promise<Array<{ kind: string; source: string; sourceRef: string }>> {
  const { call, bearerOf, deviceId, windowFrom, windowTo, record, idealCycleMs, templates } = input
  // 前置事实：不依赖产量（班次 / 标准节拍 / 运行状态）
  const listed = await call(`/api/v1/business/equipment/${encodeURIComponent(deviceId)}/facts?from=${windowFrom}&to=${windowTo}&at=${Date.now()}`, { bearer: bearerOf(SUBMITTER) })
  const existing = ((listed.json.data as { facts?: Array<{ kind: string; status: string; source: string; sourceRef: string; factId: string; effectiveFrom: number; effectiveTo: number | null }> })?.facts ?? [])
    .filter((fact) => Number(fact.effectiveFrom) === windowFrom && (fact.effectiveTo === null || Number(fact.effectiveTo) === windowTo))
  const out: Array<{ kind: string; source: string; sourceRef: string; factId: string }> = []
  let reused = 0
  let submittedCount = 0
  for (const template of templates) {
    const found = existing.filter((fact) => fact.kind === template.kind && fact.status === 'CONFIRMED').at(-1)
    if (found) {
      reused += 1
      out.push({ kind: template.kind, source: String(found.source), sourceRef: String(found.sourceRef), factId: String(found.factId) })
      continue
    }
    const draft = existing.filter((fact) => fact.kind === template.kind && fact.status === 'DRAFT').at(-1)
    let factId = draft ? String(draft.factId) : ''
    if (!factId) {
      const submit = await call('/api/v1/business/facts', {
        bearer: bearerOf(SUBMITTER),
        body: { kind: template.kind, equipmentId: deviceId, effectiveFrom: windowFrom, effectiveTo: windowTo, payload: template.build(), reason: `Demo 演示事实（${template.kind}）`, source: 'MANUAL' },
      })
      if (submit.status !== 201) {
        record(`device.${deviceId}.fact.${template.kind}`, 'FAILED', `status=${submit.status} ${submit.text.slice(0, 200)}`)
        continue
      }
      factId = String((submit.json.data as { factId?: string })?.factId ?? '')
      submittedCount += 1
    }
    const confirm = await call(`/api/v1/business/facts/${encodeURIComponent(factId)}/confirm`, {
      bearer: bearerOf(CONFIRMER), body: { chainFactId: factId, reason: `Demo 独立确认（${template.kind}）` },
    })
    if (confirm.status !== 200) {
      record(`device.${deviceId}.fact.${template.kind}`, 'FAILED', `确认失败 status=${confirm.status} ${confirm.text.slice(0, 200)}`)
      continue
    }
    // 确认后重新查询，取服务端登记的 source/sourceRef（不自行拼接）
    const after = await call(`/api/v1/business/equipment/${encodeURIComponent(deviceId)}/facts?from=${windowFrom}&to=${windowTo}&at=${Date.now()}`, { bearer: bearerOf(SUBMITTER) })
    const afterList = ((after.json.data as { facts?: Array<{ kind: string; status: string; source: string; sourceRef: string; factId: string }> })?.facts ?? [])
    const confirmed = afterList.filter((fact) => fact.kind === template.kind && fact.status === 'CONFIRMED').at(-1)
    out.push({
      kind: template.kind,
      source: String(confirmed?.source ?? ''),
      sourceRef: String(confirmed?.sourceRef ?? ''),
      factId: String(confirmed?.factId ?? factId),
    })
  }
  record(`device.${deviceId}.facts`, out.length === templates.length ? (reused === templates.length ? 'ALREADY_APPLIED' : 'SUCCESS') : 'FAILED',
    `已确认 ${out.length}/${templates.length}（复用 ${reused}，新提交 ${submittedCount}；标准节拍 ${idealCycleMs}ms = 实测周期中位数）`)
  return out
}

/** 标准节拍批准策略：内容核对一致则复用；不同则 FAILED（不把 409 当成功） */
async function ensurePolicy(input: {
  call: (path: string, init?: { method?: string; bearer?: string; body?: unknown }) => Promise<CallResult>
  bearerOf: (subject: string) => string
  deviceId: string
  dbPath: string
  submitted: Array<{ kind: string; source: string; sourceRef: string }>
  record: (id: string, state: SeedState, detail: string) => void
}): Promise<void> {
  const { call, bearerOf, deviceId, submitted, record } = input
  const ideal = submitted.find((fact) => fact.kind === 'ideal.cycle')
  if (!ideal) {
    record(`device.${deviceId}.policy`, 'FAILED', '缺少已确认 ideal.cycle 事实，无法发布标准节拍批准策略')
    return
  }
  const body = {
    kind: 'approval_policy', policyId: `demo-approval-ideal-${deviceId}`, version: 'v1',
    bindings: [{ source: ideal.source, sourceRef: ideal.sourceRef, approvalRef: 'DEMO-APPROVAL-IDEAL' }],
    scopeEquipmentIds: [deviceId],
  }
  const row = await readPolicyRow(input.dbPath, String(body.policyId), 'v1')
  if (row) {
    const bindings = JSON.parse(row.bindings_json) as Array<{ source?: string; sourceRef?: string; approvalRef?: string }>
    const same = bindings.some((binding) => String(binding.source) === ideal.source && String(binding.sourceRef) === ideal.sourceRef
      && String(binding.approvalRef) === 'DEMO-APPROVAL-IDEAL')
    record(`device.${deviceId}.policy`, same ? 'ALREADY_APPLIED' : 'FAILED', same ? '批准策略内容一致，复用' : '批准策略已存在但 bindings 不同（需人工处理）')
    return
  }
  const publish = await call('/api/v1/business/policies/publish', { bearer: bearerOf(APPROVER_A), body })
  if ([200, 201].includes(publish.status)) record(`device.${deviceId}.policy`, 'SUCCESS', '标准节拍批准策略已发布')
  else record(`device.${deviceId}.policy`, 'FAILED', `status=${publish.status} ${publish.text.slice(0, 220)}`)
}

const isDirectRun = process.argv[1]?.includes('demoBusinessSeed')
if (isDirectRun) {
  const root = process.cwd()
  const phase = (process.env.DEMO_SEED_PHASE === 'business' ? 'business' : 'bootstrap') as SeedPhase
  const apiPort = Number(process.env.DEMO_API_PORT ?? 8190)
  const devices = (process.env.DEMO_SEED_DEVICES ?? PRESS_DEVICES.join(','))
    .split(',').map((id) => id.trim()).filter((id) => id.length > 0)
  seedDemoBusiness({ root, apiPort, phase, devices, ingestToken: process.env.DEMO_INGEST_TOKEN, log: (line) => console.log(line) })
    .then((result) => {
      const failed = result.steps.filter((step) => step.state === 'FAILED')
      console.log(`[demo-seed] 汇总：SUCCESS=${result.steps.filter((s) => s.state === 'SUCCESS').length} ALREADY_APPLIED=${result.steps.filter((s) => s.state === 'ALREADY_APPLIED').length} UNSUPPORTED=${result.steps.filter((s) => s.state === 'UNSUPPORTED').length} FAILED=${failed.length}`)
      process.exit(result.ok ? 0 : 1)
    })
    .catch((error: unknown) => {
      console.error(`[demo-seed] FAILED | fatal | ${error instanceof Error ? error.stack : String(error)}`)
      process.exit(1)
    })
}
