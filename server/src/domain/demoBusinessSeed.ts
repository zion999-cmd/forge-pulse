/**
 * P012 收官 · Demo 业务数据种子（两台阶段，幂等）
 *
 * 严格复用 `verify:p012.s24` 已验证的 HTTP 契约与职责分离：
 *   phase=bootstrap：配置草稿 → 独立审批 → 生效 → 工艺快照（**必须在采集产生事件之前**）
 *   phase=business ：计数映射 → 事实提交/独立确认 → 标准节拍批准策略 → 周期确认 → 正式 OEE 评价持久化
 *
 * 纪律：只写经验证的 `.data/demo/` 隔离库；只用正式业务接口；不直接写 metric_evaluation / production.count；
 * 不修改 OEE 算法与审批权限；已完成的步骤按库内实际状态跳过（不重复确认产量、不重复产生评价版本）。
 */
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from '../db/database'
import { IdentityRepository } from '../business/identity'
import { DEMO_DB_DEFAULT, resolveDemoDbPath } from './demoIsolation'
import { adaptProcessFixture } from '../verify/p012/fixtures'
import { pressTwoSignals } from '../../../src/models/process/fixtures'

export type SeedPhase = 'bootstrap' | 'business'

interface SeedOptions {
  root: string
  apiPort: number
  phase: SeedPhase
  dbPath?: string
  devices?: readonly string[]
  /** 授权设备范围（默认覆盖配置包内全部设备） */
  grantScopes?: readonly string[]
  log?: (line: string) => void
}

const SUBMITTER = 'acct:demo-recorder'
const CONFIRMER = 'acct:demo-confirmer'
const APPROVER_A = 'acct:demo-approver'
const APPROVER_B = 'acct:demo-approver2'
const TOKEN_FILE = 'seed-tokens.json'

interface CallResult { status: number; json: Record<string, unknown>; text: string }

/** 读取 PlantConfig 中该设备的信号点（ingest 校验要求 pointId 与配置一致） */
async function loadPointIds(root: string, equipmentId: string): Promise<string[]> {
  const fs = await import('node:fs/promises')
  const raw = JSON.parse(await fs.readFile(join(root, 'server/config/plant.poc.json'), 'utf8')) as {
    points?: Array<{ pointId?: string; equipmentId?: string }>
  }
  return (raw.points ?? [])
    .filter((point) => point.equipmentId === equipmentId && typeof point.pointId === 'string')
    .map((point) => String(point.pointId))
}

export async function seedDemoBusiness(options: SeedOptions): Promise<{ ok: boolean; lines: string[] }> {
  const log = options.log ?? ((line: string) => console.log(line))
  const lines: string[] = []
  const devices = options.devices ?? ['press01', 'press02', 'press03']
  // 授权范围必须覆盖配置包内的全部设备（配置草稿是全厂包的写入，缺任一设备 scope 会被 403 拒绝）；
  // 业务事实/派生/评价仍只针对工艺契约支持的设备（devices）。
  const grantScopes = (options.grantScopes ?? ['press01', 'press02', 'press03', 'welder01'])
  const base = `http://127.0.0.1:${options.apiPort}`
  const resolved = resolveDemoDbPath(options.root, options.dbPath ?? DEMO_DB_DEFAULT)
  if (!resolved.ok || !resolved.path) return { ok: false, lines: [`拒绝种子：演示库未通过隔离校验（${resolved.code}）`] }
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

  /* ---------------- 主体与凭据（只写隔离演示库） ---------------- */
  const tokens = new Map<string, string>()
  const credSubjects: Array<{ subject: string; role: 'recorder' | 'confirmer' | 'approver' }> = [
    { subject: SUBMITTER, role: 'recorder' },
    { subject: CONFIRMER, role: 'confirmer' },
    { subject: APPROVER_A, role: 'approver' },
    { subject: APPROVER_B, role: 'approver' },
  ]
  {
    const db = await openDatabase(dbPath, { migrate: false })
    try {
      const identity = new IdentityRepository()
      const at = Date.now()
      for (const spec of credSubjects) {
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
        const issued = await identity.createCredential(db, {
          credentialId: `demo-cred-${spec.subject}-${at}`, subject: spec.subject, createdAt: at,
        })
        if (issued.issued) tokens.set(spec.subject, issued.issued.token)
      }
    } finally {
      await db.close()
    }
    // 令牌仅存本机隔离演示目录（0600），不进入仓库、不进入浏览器
    writeFileSync(tokenFile, JSON.stringify(Object.fromEntries(tokens)), { mode: 0o600 })
    try { chmodSync(tokenFile, 0o600) } catch { /* 平台差异可忽略 */ }
    lines.push(`主体与凭据就绪：${[...tokens.keys()].join(', ')}`)
  }
  const bearerOf = (subject: string): string => {
    const token = tokens.get(subject)
    if (!token) throw new Error(`缺少 ${subject} 的演示凭据`)
    return token
  }

  if (options.phase === 'bootstrap') {
    /* 1) 配置草稿（带工艺 Profile）→ 独立审批 → 生效 → 工艺快照 */
    const db = await openDatabase(dbPath, { migrate: false })
    let activeVersionId: string | null = null
    let existingSnapshot = 0
    try {
      const active = await db.get<{ config_version_id: string }>("SELECT config_version_id FROM config_version WHERE status = 'active'")
      activeVersionId = active?.config_version_id ?? null
      existingSnapshot = Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM process_snapshot'))?.c ?? 0)
    } finally {
      await db.close()
    }
    if (activeVersionId && existingSnapshot > 0) {
      lines.push(`配置与工艺快照已存在（active=${activeVersionId.slice(-8)}, snapshots=${existingSnapshot}）→ 跳过，不覆盖已有配置`)
      return { ok: true, lines }
    }

    const plantConfig = JSON.parse(await (await import('node:fs/promises')).readFile(join(options.root, 'server/config/plant.poc.json'), 'utf8')) as Record<string, unknown>
    const fixture = adaptProcessFixture(pressTwoSignals(), { equipmentId: 'press01', countingPolicy: 'candidate', quantityPerCycle: 1 })
    const draft = await call('/api/v1/config/drafts', {
      bearer: bearerOf(APPROVER_A),
      body: {
        config: plantConfig,
        note: 'Demo 受控配置（模拟数据，未现场验证）',
        baseActiveConfigVersionId: activeVersionId,
        processProfile: { profile: fixture.profile, roleBindings: fixture.roleBindings, signalCapabilities: fixture.signalCapabilities },
      },
    })
    if (![200, 201].includes(draft.status)) {
      return { ok: false, lines: [...lines, `配置草稿失败 status=${draft.status} body=${draft.text.slice(0, 400)}`] }
    }
    const versionId = String((draft.json.data as { configVersionId?: string })?.configVersionId ?? '')
    const digest = String((draft.json.data as { contentDigest?: string })?.contentDigest ?? '')
    lines.push(`配置草稿：${versionId}`)

    const approve = await call(`/api/v1/config/versions/${encodeURIComponent(versionId)}/approve`, {
      bearer: bearerOf(APPROVER_B), body: { expectedContentDigest: digest, effectiveToMs: null },
    })
    if (approve.status !== 200) return { ok: false, lines: [...lines, `独立审批失败 status=${approve.status} body=${approve.text.slice(0, 400)}`] }
    lines.push('独立审批通过（审批主体 ≠ 提交主体）')

    const activate = await call(`/api/v1/config/versions/${encodeURIComponent(versionId)}/activate`, {
      bearer: bearerOf(APPROVER_B), body: { expectedContentDigest: digest, expectedActiveConfigVersionId: activeVersionId },
    })
    if (activate.status !== 200) return { ok: false, lines: [...lines, `生效失败 status=${activate.status} body=${activate.text.slice(0, 400)}`] }
    lines.push('配置已生效')

    const snapshot = await call(`/api/v1/config/versions/${encodeURIComponent(versionId)}/process-snapshot`, {
      method: 'POST', bearer: bearerOf(APPROVER_B),
    })
    if (snapshot.status !== 200) return { ok: false, lines: [...lines, `工艺快照发布失败 status=${snapshot.status} body=${snapshot.text.slice(0, 400)}`] }
    lines.push(`工艺快照已发布：${versionId}`)
    return { ok: true, lines }
  }

  /* ---------------- phase=business ---------------- */
  const db = await openDatabase(dbPath, { migrate: false })
  const state = {
    counts: new Map<string, number>(),
    evaluations: 0,
  }
  try {
    for (const deviceId of devices) {
      state.counts.set(deviceId, Number((await db.get<{ c: number }>(
        "SELECT COUNT(*) AS c FROM business_fact WHERE kind = 'production.count' AND status = 'CONFIRMED'",
      ))?.c ?? 0))
    }
    state.evaluations = Number((await db.get<{ c: number }>('SELECT COUNT(*) AS c FROM metric_evaluation'))?.c ?? 0)
  } finally {
    await db.close()
  }

  for (const deviceId of devices) {
    const mapping = await call('/api/v1/business/count-mappings', {
      bearer: bearerOf(APPROVER_A),
      body: {
        mapping: {
          mappingId: `map-${deviceId}-1cycle`, version: 'v1', quantityPerCandidate: 1, unit: 'pcs',
          countSlotId: 'good-count', status: 'APPROVED', approvedBy: APPROVER_A,
          // 幂等：approvedAt 取整到小时，保证重复运行产生**相同内容**（版本不可变）
          approvedAt: Math.floor(Date.now() / 3_600_000) * 3_600_000,
          approvalRef: 'DEMO-APPROVAL-MAPPING', equipmentIds: [deviceId],
        },
        reason: 'Demo 计数映射（模拟数据）',
      },
    })
    const mappingConflict = mapping.status >= 400 && mapping.text.includes('COUNT_MAPPING_PUBLISH_CONFLICT')
    lines.push(`计数映射 ${deviceId}：status=${mapping.status}${mappingConflict ? '（已发布，内容一致，跳过）' : mapping.status >= 400 ? ` body=${mapping.text.slice(0, 200)}` : ''}`)
  }

  // 事实模板（每设备按候选时间窗实例化：班次/运行状态必须覆盖被评价区间）
  const factsTemplate: Array<{ kind: string; build: (from: number, to: number) => Record<string, unknown> }> = [
    { kind: 'shift.occurrence', build: (from, to) => ({ templateId: 'shift-morning', startAt: from, endAt: to, breaks: [] }) },
    { kind: 'ideal.cycle', build: (from) => ({ idealCycleMs: 1750, unit: 'ms', approvedBy: APPROVER_A, approvedAt: from, approvalRef: 'DEMO-APPROVAL-IDEAL' }) },
    { kind: 'production.context', build: () => ({ workOrderId: 'WO-DEMO', productId: 'demo-product', plannedQuantity: 1200 }) },
    { kind: 'quality.count', build: () => ({ good: 1150, scrap: 30, rework: 20, total: 1200 }) },
    { kind: 'operating.state', build: () => ({ state: 'RUNNING', evidence: 'demo-manual-confirmed' }) },
  ]

  const ingestToken = process.env.DEMO_INGEST_TOKEN ?? ''
  type Candidate = { derivedKey: string; revision: number; countCandidate: number | null; lifecycleStatus?: string; evaluationStatus?: string; startAtMs?: number; endAtMs?: number }

  for (const deviceId of devices) {
    // ① 致密信号灌入（s24 同法）：模拟器瞬时翻转不足以形成完整周期
    if (ingestToken.length > 0) {
      const pointsOf = await loadPointIds(options.root, deviceId)
      if (pointsOf.length > 0) {
        const denseFrom = Date.now() - 10 * 60_000
        const events: Array<Record<string, unknown>> = []
        let sequence = 0
        for (let t = denseFrom; t < denseFrom + 8 * 60_000; t += 2_000) {
          for (const pointId of pointsOf) {
            const high = Math.floor((t - denseFrom) / 2_000) % 4 < 2
            events.push({
              id: `demo-${deviceId}-${t}-${sequence}`, equipmentId: deviceId, kind: 'signal', observedAt: t,
              quality: 'good', pointId, level: high ? 1 : 0, edge: high ? 'rising' : 'falling',
              origin: 'transition', sequence: (sequence += 1),
            })
          }
        }
        const ingest = await fetch(`${base}/api/v1/ingest`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ingestToken}` },
          body: JSON.stringify({ collectorId: 'demo-seed-collector', batchId: `demo-seed-${deviceId}-${Date.now()}`, events }),
        })
        lines.push(`致密信号灌入 ${deviceId}：status=${ingest.status} events=${events.length}`)
      }
    }

    // ② 等待可信完成候选（lifecycle=complete + evaluation=ok + 有产量候选）
    const deadline = Date.now() + 90_000
    let candidates: Candidate[] = []
    while (Date.now() < deadline) {
      const listed = await call(`/api/v1/business/equipment/${encodeURIComponent(deviceId)}/cycle-candidates?from=${Date.now() - 30 * 60_000}&to=${Date.now()}&at=${Date.now()}`, { bearer: bearerOf(SUBMITTER) })
      const all = ((listed.json.data as { candidates?: Candidate[] })?.candidates ?? [])
      candidates = all.filter((candidate) =>
        candidate.lifecycleStatus === 'complete' && candidate.evaluationStatus === 'ok' && (candidate.countCandidate ?? 0) > 0)
      if (candidates.length > 0) break
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
    if (candidates.length === 0) {
      lines.push(`周期候选 ${deviceId}：0（该设备暂无可用工艺派生，看板显示数据不足）`)
      continue
    }
    const windowFrom = Math.min(...candidates.map((candidate) => Number(candidate.startAtMs ?? Date.now() - 60_000))) - 1
    const windowTo = Math.max(...candidates.map((candidate) => Number(candidate.endAtMs ?? Date.now()))) + 1
    lines.push(`可信候选 ${deviceId}：${candidates.length} 个，窗口 [${new Date(windowFrom).toLocaleTimeString('zh-CN', { hour12: false })} – ${new Date(windowTo).toLocaleTimeString('zh-CN', { hour12: false })}]`)

    // ③ 事实提交 + 独立确认（窗口精确覆盖候选区间，班次/运行状态才能支撑 Availability）
    const submitted: Array<{ kind: string; factId: string; source: string; sourceRef: string }> = []
    for (const fact of factsTemplate) {
      const submit = await call('/api/v1/business/facts', {
        bearer: bearerOf(SUBMITTER),
        body: { kind: fact.kind, equipmentId: deviceId, effectiveFrom: windowFrom, effectiveTo: windowTo, payload: fact.build(windowFrom, windowTo), reason: `Demo 演示事实（${fact.kind}）`, source: 'MANUAL' },
      })
      if (submit.status !== 201) {
        lines.push(`事实提交失败 ${deviceId}/${fact.kind}：status=${submit.status} ${submit.text.slice(0, 200)}`)
        continue
      }
      const data = submit.json.data as { factId?: string; source?: string; sourceRef?: string } | undefined
      const factId = String(data?.factId ?? '')
      const confirm = await call(`/api/v1/business/facts/${encodeURIComponent(factId)}/confirm`, {
        bearer: bearerOf(CONFIRMER), body: { chainFactId: factId, reason: `Demo 独立确认（${fact.kind}）` },
      })
      if (confirm.status !== 200) {
        lines.push(`事实确认失败 ${deviceId}/${fact.kind}：status=${confirm.status} ${confirm.text.slice(0, 200)}`)
        continue
      }
      submitted.push({ kind: fact.kind, factId, source: String(data?.source ?? ''), sourceRef: String(data?.sourceRef ?? '') })
    }
    lines.push(`事实提交+独立确认 ${deviceId}：${submitted.length}/${factsTemplate.length}`)

    // ④ 标准节拍批准策略（bindings 必须是已确认事实的真实 source/sourceRef）
    let ideal = submitted.find((fact) => fact.kind === 'ideal.cycle')
    if (ideal) {
      const listed = await call(`/api/v1/business/equipment/${encodeURIComponent(deviceId)}/facts?from=${windowFrom}&to=${windowTo}&at=${Date.now()}`, { bearer: bearerOf(SUBMITTER) })
      const factsListed = ((listed.json.data as { facts?: Array<{ kind: string; status: string; source: string; sourceRef: string }> })?.facts ?? [])
      const confirmedIdeal = factsListed.filter((fact) => fact.kind === 'ideal.cycle' && fact.status === 'CONFIRMED').at(-1)
      if (confirmedIdeal) ideal = { ...ideal, source: String(confirmedIdeal.source), sourceRef: String(confirmedIdeal.sourceRef) }
      const policy = await call('/api/v1/business/policies/publish', {
        bearer: bearerOf(APPROVER_A),
        body: {
          kind: 'approval_policy', policyId: `demo-approval-ideal-${deviceId}`, version: 'v1',
          bindings: [{ source: ideal.source, sourceRef: ideal.sourceRef, approvalRef: 'DEMO-APPROVAL-IDEAL' }],
          scopeEquipmentIds: [deviceId],
        },
      })
      const policyConflict = policy.status >= 400 && policy.text.includes('POLICY_VERSION_CONFLICT')
      lines.push(`标准节拍批准策略 ${deviceId}：status=${policy.status}${policyConflict ? '（已发布，跳过）' : policy.status >= 400 ? ` body=${policy.text.slice(0, 200)}` : ''}`)
    }

    // ⑤ 计数映射（幂等：内容固定）
    const mapping = await call('/api/v1/business/count-mappings', {
      bearer: bearerOf(APPROVER_A),
      body: {
        mapping: {
          mappingId: `map-${deviceId}-1cycle`, version: 'v1', quantityPerCandidate: 1, unit: 'pcs',
          countSlotId: 'good-count', status: 'APPROVED', approvedBy: APPROVER_A,
          approvedAt: Math.floor(Date.now() / 3_600_000) * 3_600_000,
          approvalRef: 'DEMO-APPROVAL-MAPPING', equipmentIds: [deviceId],
        },
        reason: 'Demo 计数映射（模拟数据）',
      },
    })
    const mappingConflict = mapping.status >= 400 && mapping.text.includes('COUNT_MAPPING_PUBLISH_CONFLICT')
    lines.push(`计数映射 ${deviceId}：status=${mapping.status}${mappingConflict ? '（已发布，跳过）' : mapping.status >= 400 ? ` body=${mapping.text.slice(0, 200)}` : ''}`)

    // ⑥ 周期确认（正式产量）
    const confirm = await call('/api/v1/business/cycle-confirmations', {
      bearer: bearerOf(CONFIRMER),
      body: {
        equipmentId: deviceId,
        window: { from: windowFrom, to: windowTo },
        candidateRefs: candidates.slice(0, 5).map((candidate) => ({ derivedKey: candidate.derivedKey, revision: candidate.revision })),
        mappingRef: { mappingId: `map-${deviceId}-1cycle`, version: 'v1', countSlotId: 'good-count' },
        reason: 'Demo 正式产量确认（模拟数据）',
      },
    })
    const alreadyCounted = confirm.status === 409 && /CYCLE_CORRECTION_REQUIRED|ALREADY_CLAIMED|ALREADY_CONFIRMED/.test(confirm.text)
    lines.push(`周期确认 ${deviceId}：status=${confirm.status}${alreadyCounted ? '（已计入正式产量，跳过重复计数）' : confirm.status === 201 ? '' : ` body=${confirm.text.slice(0, 200)}`}`)
    if (confirm.status !== 201 && !alreadyCounted) continue

    // ⑦ 正式 OEE 评价（持久化）
    const evaluated = await call('/api/v1/business/oee-evaluations', {
      bearer: bearerOf(CONFIRMER),
      body: {
        equipmentId: deviceId,
        window: { from: windowFrom, to: windowTo },
        evaluationAt: Date.now(),
        persist: true,
        policyRefs: { approval: { policyId: `demo-approval-ideal-${deviceId}`, version: 'v1' } },
      },
    })
    lines.push(`正式 OEE 评价 ${deviceId}：status=${evaluated.status}${evaluated.status >= 400 ? ` body=${evaluated.text.slice(0, 240)}` : ''}`)
  }

  for (const line of lines) log(`[demo-seed] ${line}`)
  return { ok: true, lines }
}

// CLI：由 demoStack 以子进程方式调用（tsx）
const isDirectRun = process.argv[1]?.includes('demoBusinessSeed')
if (isDirectRun) {
  const root = process.cwd()
  const phase = (process.env.DEMO_SEED_PHASE === 'business' ? 'business' : 'bootstrap') as SeedPhase
  const apiPort = Number(process.env.DEMO_API_PORT ?? 8190)
  const devices = (process.env.DEMO_SEED_DEVICES ?? 'press01,press02,press03').split(',').map((id) => id.trim()).filter((id) => id.length > 0)
  seedDemoBusiness({ root, apiPort, phase, devices })
    .then((result) => {
      for (const line of result.lines) console.log(`[demo-seed] ${line}`)
      process.exit(result.ok ? 0 : 1)
    })
    .catch((error: unknown) => {
      console.error(`[demo-seed] 失败：${error instanceof Error ? error.stack : String(error)}`)
      process.exit(1)
    })
}
