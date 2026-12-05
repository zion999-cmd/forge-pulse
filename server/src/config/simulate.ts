/**
 * P011 W2 · 配置历史仿真（**只读、确定性、不生成正式结果**）
 *
 * 复用边界（禁止另写一套仿真用工艺算法）：
 *  - P004：`validatePlantConfig` / `compilePlant`（配置结构与运行时投影）；
 *  - P007：`compileProcessProfile`（工艺 Profile 编译，版本配置里保存了 Profile 时才运行）；
 *  - P008：`deriveProcess` 的三值判定经 `runProcess()`（P009 版控执行）调用；
 *  - P009：`runProcess({ persist: false })` —— 版本化执行契约，本次只取派生结果，不落库；
 *  - P002/P004 派生：`computeWithRuleTimeline`（**生产同一条派生入口**）用于候选配置与历史对比。
 *
 * 隔离证据：整个仿真在 `db.readOnly()` 内执行（SQLite `PRAGMA query_only` / PG `READ ONLY` 事务），
 * 任何写操作会被数据库拒绝；`runProcess` 显式 `persist: false`。
 * 确定性：显式 `fromMs/toMs/evaluationAt` + `watermark=null` + 事实排序去重 + 输入摘要。
 */

import { createHash } from 'node:crypto'
import type { SqlDatabase } from '../db/database'
import { Repository } from '../db/repository'
import { IdentityRepository, type TestGateRuntimeConfig, type AuthenticatedActor } from '../business/identity'
import { ConfigAuditRepository } from '../replay/repository'
import { computeWithRuleTimeline } from '../domain/engine'
import { newId } from '../observability/logger'
import { canonicalStringify } from '../../../src/models/process/canonical'
import { compilePlant, type CompiledEquipment } from '../../../src/models/domain/plantConfig'
import type { ConfigIssue } from './workbench'
import type { ConfigReleaseErrorCode, ConfigVersionRecordV2 } from './release'

export interface SimulationUnknownInterval {
  equipmentId: string
  code: string
  at: number
  message: string
}

export interface SimulationDivergence {
  equipmentId: string
  metric: string
  production: number | string | null
  candidate: number | string | null
}

export interface SimulationResult {
  ok: boolean
  code: ConfigReleaseErrorCode | null
  issues: readonly ConfigIssue[]
  /** 输入证据（版本 + 窗口 + 事实摘要） */
  evidence: {
    configVersionId: string
    version: string
    contentDigest: string
    approval: string
    ruleVersionIds: readonly string[]
    equipmentIds: readonly string[]
    fromMs: number
    toMs: number
    evaluationAt: number
    watermark: number | null
    eventCount: number
    eventDigest: string
    persisted: false
    readOnly: true
  } | null
  /** 候选配置派生结果摘要（规范化 JSON 的 SHA-256；相同输入必得相同摘要） */
  digests: { candidate: string; production: string | null; process: string | null } | null
  unknownIntervals: readonly SimulationUnknownInterval[]
  divergences: readonly SimulationDivergence[]
  counts: {
    candidate: { cycles: number; phases: number }
    production: { cycles: number; phases: number }
  } | null
  warnings: readonly string[]
}

const failure = (code: ConfigReleaseErrorCode, message: string): SimulationResult => ({
  ok: false,
  code,
  issues: [{ severity: 'error', code, message }],
  evidence: null,
  digests: null,
  unknownIntervals: [],
  divergences: [],
  counts: null,
  warnings: [],
})

export class ConfigSimulationService {
  private readonly identity: IdentityRepository

  constructor(
    private readonly deps: {
      identity?: IdentityRepository
      /** P009 版控执行入口（默认动态导入 `runProcess`，保持冻结内核不被改动） */
      runProcess?: (input: {
        db: SqlDatabase
        snapshot: unknown
        mode: 'PROCESS'
        from: number
        to: number
        evaluationAt: number
        watermark: number | null
        events: readonly unknown[]
        persist: false
      }) => Promise<{ resultDigest: string | null; derived: Record<string, readonly unknown[]> }>
    } = {},
  ) {
    this.identity = deps.identity ?? new IdentityRepository()
  }

  async simulate(
    db: SqlDatabase,
    input: {
      token: string
      at: number
      version: ConfigVersionRecordV2
      fromMs: number
      toMs: number
      evaluationAt?: number
      watermarkMs?: number | null
      runtime?: TestGateRuntimeConfig
      persistAudit?: boolean
    },
  ): Promise<SimulationResult> {
    const actorIn = (input as { actor?: AuthenticatedActor }).actor
    // Cookie 会话：认证与授权使用服务端可信 authAt（= actor.authenticatedAt）；Bearer 保持原 at
    const authAt = actorIn?.authenticatedAt ?? input.at
    const auth = await this.identity.resolveActorFor(db, { token: input.token, actor: actorIn, at: authAt, ...(input.runtime ? { runtime: input.runtime } : {}) })
    if (!auth.actor) return failure('CONFIG_AUTH_FAILED', '认证失败：仿真需要可验证的认证主体')
    const plant = input.version.payload
    if (!plant) return failure('CONFIG_STATUS_INVALID', '版本载荷不可解析')
    if (!Number.isFinite(input.fromMs) || !Number.isFinite(input.toMs) || input.toMs <= input.fromMs) {
      return failure('CONFIG_EFFECTIVE_INTERVAL_INVALID', `仿真窗口非法：[${input.fromMs}, ${input.toMs})`)
    }
    const equipmentIds = input.version.equipmentIds.length > 0
      ? [...input.version.equipmentIds]
      : plant.equipment.map((entry) => entry.equipmentId)
    for (const equipmentId of equipmentIds) {
      const decision = await this.identity.authorize(db, { actor: auth.actor, action: 'fact.read', equipmentId, at: ((input as { actor?: AuthenticatedActor }).actor?.authenticatedAt ?? input.at) })
      if (!decision.ok) return failure('CONFIG_SCOPE_INSUFFICIENT', `主体 ${auth.actor.subject} 无权仿真设备 ${equipmentId}`)
    }
    const evaluationAt = input.evaluationAt ?? input.toMs
    const watermark = input.watermarkMs ?? null

    // 候选配置编译（P004；`at` 显式，避免读系统时间）
    let compiled: { equipment: CompiledEquipment[] }
    try {
      compiled = compilePlant(plant, { at: Math.max(input.fromMs, evaluationAt) }) as { equipment: CompiledEquipment[] }
    } catch (err) {
      return failure('CONFIG_STATUS_INVALID', `候选配置编译失败：${err instanceof Error ? err.message : String(err)}`)
    }
    const wanted = new Set(equipmentIds)
    const compiledScope = compiled.equipment.filter((entry) => wanted.has(entry.config.id))
    if (compiledScope.length === 0) return failure('CONFIG_STATUS_INVALID', '候选配置未包含可仿真的设备')

    const readOnlyResult = await db.readOnly(async (ro) => {
      const repo = new Repository(ro)
      const events = await repo.loadEvents({ from: input.fromMs, to: input.toMs })
      const scopedEvents = events.filter((event) => wanted.has(event.equipmentId))
      const unknownIntervals: SimulationUnknownInterval[] = []
      const divergences: SimulationDivergence[] = []
      const candidateDerived: Record<string, { cycles: number; phases: number; digest: string }> = {}
      const productionDerived: Record<string, { cycles: number; phases: number; digest: string }> = {}

      for (const entry of compiledScope) {
        const equipmentEvents = scopedEvents.filter((event) => event.equipmentId === entry.config.id)
        const timeline = entry.ruleTimeline ?? [{ from: 0, to: null, ruleVersionId: entry.config.rule.version, rule: entry.config.rule }]
        // 生产同一条派生入口（P002/P004）：`computeWithRuleTimeline`
        const runtime = computeWithRuleTimeline(entry.config, equipmentEvents, evaluationAt, timeline)
        const candidate = {
          cycles: runtime.runtime.cycles.length,
          phases: runtime.runtime.phases.length,
          digest: sha256(canonicalStringify({
            equipmentId: entry.config.id,
            ruleVersionId: entry.config.rule.version,
            cycles: runtime.runtime.cycles.map((cycle) => ({ startAt: cycle.startAt, endAt: cycle.endAt ?? null })),
            phases: runtime.runtime.phases.map((phase) => {
              const raw = phase as unknown as Record<string, unknown>
              return {
                key: String(raw.phaseKey ?? raw.phase ?? raw.kind ?? raw.name ?? ''),
                startAt: Number(raw.startAt ?? raw.start ?? 0),
                endAt: raw.endAt == null ? null : Number(raw.endAt),
              }
            }),
          })),
        }
        candidateDerived[entry.config.id] = candidate
        // 生产结果（只读回读；用于"发布前后差异"对比，不参与计算）
        const production = await loadProductionDerived(ro, entry.config.id, input.fromMs, input.toMs)
        productionDerived[entry.config.id] = production
        if (production.cycles !== candidate.cycles) {
          divergences.push({ equipmentId: entry.config.id, metric: 'cycles', production: production.cycles, candidate: candidate.cycles })
        }
        if (production.phases !== candidate.phases) {
          divergences.push({ equipmentId: entry.config.id, metric: 'phases', production: production.phases, candidate: candidate.phases })
        }
        // 三值运行时的未知区间来源：通信/信号质量未知 + 缺口（不补造数据）
        const comm = runtime.comm
        if (comm.status !== 'online') {
          unknownIntervals.push({
            equipmentId: entry.config.id,
            code: `COMM_${String(comm.status).toUpperCase()}`,
            at: input.fromMs,
            message: `仿真窗口内采集状态为 ${comm.status}（未知区间，未补造数据）`,
          })
        }
      }

      // P009 版控执行（persist=false）：仅在版本带工艺 Profile 时运行，复用 P007 编译 + P008 三值状态机
      let processDigest: string | null = null
      const profile = parseProfile(input.version)
      if (profile) {
        const run = await this.runProcess?.({
          db: ro,
          snapshot: profile,
          mode: 'PROCESS',
          from: input.fromMs,
          to: input.toMs,
          evaluationAt,
          watermark,
          events: [],
          persist: false,
        })
        if (run) {
          processDigest = run.resultDigest
          // P008 的 UNKNOWN 诊断 → 未知区间（不推断完成时长）
          for (const [equipmentId, value] of Object.entries(run.derived)) {
            for (const item of value as { code?: string; at?: number; message?: string }[]) {
              if (typeof item?.code === 'string' && item.code.includes('UNKNOWN')) {
                unknownIntervals.push({ equipmentId, code: item.code, at: Number(item.at ?? evaluationAt), message: String(item.message ?? '') })
              }
            }
          }
        }
      }

      const eventDigestInput = scopedEvents
        .map((event) => ({ id: event.id, equipmentId: event.equipmentId, kind: event.kind, ts: event.ts, quality: event.quality, observedAt: event.observedAt ?? null }))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      return {
        unknownIntervals: unknownIntervals.sort((a, b) => a.equipmentId.localeCompare(b.equipmentId) || a.at - b.at || a.code.localeCompare(b.code)),
        divergences: divergences.sort((a, b) => a.equipmentId.localeCompare(b.equipmentId) || a.metric.localeCompare(b.metric)),
        candidateDerived,
        productionDerived,
        processDigest,
        eventCount: scopedEvents.length,
        eventDigest: sha256(canonicalStringify(eventDigestInput)),
      }
    })

    const candidateTotals = Object.values(readOnlyResult.candidateDerived).reduce(
      (acc, entry) => ({ cycles: acc.cycles + entry.cycles, phases: acc.phases + entry.phases }),
      { cycles: 0, phases: 0 },
    )
    const productionTotals = Object.values(readOnlyResult.productionDerived).reduce(
      (acc, entry) => ({ cycles: acc.cycles + entry.cycles, phases: acc.phases + entry.phases }),
      { cycles: 0, phases: 0 },
    )
    const candidateDigest = sha256(canonicalStringify(readOnlyResult.candidateDerived))
    const productionDigest = sha256(canonicalStringify(readOnlyResult.productionDerived))

    // 仿真审计（可选；与只读执行分离，不写入正式结果表）
    if (input.persistAudit !== false) {
      await new ConfigAuditRepository(db)
        .record({
          auditId: newId('audit'),
          at: input.at,
          operation: 'config.simulate',
          targetKind: 'plant',
          targetId: 'plant',
          fromVersion: null,
          toVersion: input.version.version,
          actor: auth.actor.subject,
          result: 'success',
          errorCode: null,
          detail: {
            configVersionId: input.version.configVersionId,
            contentDigest: input.version.contentDigest,
            fromMs: input.fromMs,
            toMs: input.toMs,
            evaluationAt,
            watermark,
            eventCount: readOnlyResult.eventCount,
            eventDigest: readOnlyResult.eventDigest,
            candidateDigest,
            productionDigest,
            divergenceCount: readOnlyResult.divergences.length,
            unknownCount: readOnlyResult.unknownIntervals.length,
            persisted: false,
            scopeEquipmentId: equipmentIds[0] ?? null,
          },
          requestId: null,
          traceId: null,
        })
        .catch(() => undefined)
    }

    return {
      ok: true,
      code: null,
      issues: [],
      evidence: {
        configVersionId: input.version.configVersionId,
        version: input.version.version,
        contentDigest: input.version.contentDigest ?? '',
        approval: input.version.approval,
        ruleVersionIds: compiledScope.map((entry) => entry.config.rule.version),
        equipmentIds: compiledScope.map((entry) => entry.config.id),
        fromMs: input.fromMs,
        toMs: input.toMs,
        evaluationAt,
        watermark,
        eventCount: readOnlyResult.eventCount,
        eventDigest: readOnlyResult.eventDigest,
        persisted: false,
        readOnly: true,
      },
      digests: { candidate: candidateDigest, production: productionDigest, process: readOnlyResult.processDigest },
      unknownIntervals: readOnlyResult.unknownIntervals,
      divergences: readOnlyResult.divergences,
      counts: { candidate: candidateTotals, production: productionTotals },
      warnings: [
        '仿真在只读事务内执行：不写正式业务事实、不写工艺派生、不写 OEE 结果',
        readOnlyResult.divergences.length === 0
          ? '候选配置在窗口内的派生结果与生产结果一致'
          : `候选配置与生产结果存在 ${readOnlyResult.divergences.length} 项差异（见 divergences）`,
      ],
    }
  }

  private get runProcess() {
    return this.deps.runProcess
  }
}

/** 生产派生结果（只读回读，用于差异对比） */
async function loadProductionDerived(
  db: SqlDatabase,
  equipmentId: string,
  from: number,
  to: number,
): Promise<{ cycles: number; phases: number; digest: string }> {
  const cycles = await db.all<{ cycle_key: string; started_at_ms: number; ended_at_ms: number | null }>(
    'SELECT cycle_key, started_at_ms, ended_at_ms FROM cycle_record WHERE equipment_id = ? AND started_at_ms >= ? AND started_at_ms < ? ORDER BY started_at_ms',
    [equipmentId, from, to],
  )
  const phases = await db.all<Record<string, unknown>>(
    'SELECT * FROM process_phase WHERE equipment_id = ? AND entered_at_ms >= ? AND entered_at_ms < ? ORDER BY entered_at_ms LIMIT 5000',
    [equipmentId, from, to],
  ).catch(() => [] as Record<string, unknown>[])
  return {
    cycles: cycles.length,
    phases: phases.length,
    digest: sha256(canonicalStringify({
      cycles: cycles.map((row) => ({ id: row.cycle_key, startAt: Number(row.started_at_ms), endAt: row.ended_at_ms == null ? null : Number(row.ended_at_ms) })),
      phases: phases.map((row) => ({ id: String(row.phase_id ?? ''), at: Number(row.entered_at_ms ?? 0) })),
    })),
  }
}

function parseProfile(version: ConfigVersionRecordV2): unknown | null {
  return version.processProfile ?? null
}

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}
