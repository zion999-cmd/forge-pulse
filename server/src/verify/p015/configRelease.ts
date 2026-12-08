#!/usr/bin/env tsx
/**
 * P015 专项：配置治理（PostgreSQL 隔离 schema，全部走真实服务路径）
 *
 * C1 已审批的定时计划到期后由 applyDuePlans（runner 入口，trigger=TIMER）自动执行
 * C2 基线变化 → CAS 冲突（409 语义码 CONFIG_RELEASE_STALE_BASE）
 * C3 内容摘要不符 → CONFIG_DIGEST_MISMATCH，且不激活
 * C4 计划未到期不执行；重复调用幂等；失败不留下部分配置/审批记录
 */
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { openVerifyDatabase } from '../support/verifyDb'
import { IdentityRepository } from '../../business/identity'
import { ConfigReleaseService } from '../../config/release'
import { ConfigWorkbenchService } from '../../config/workbench'
import { ConfigRuntimeController, type RuntimeHost } from '../../config/runtime'
import { createApiServer } from '../../api/server'
import { Repository } from '../../db/repository'
import { IngestionService } from '../../ingest/service'
import { EventHub } from '../../api/hub'
import { SessionService } from '../../auth/session'
import { silenceVerifyLogs } from '../support/quiet'

silenceVerifyLogs()
const ROOT = resolve(import.meta.dirname, '../../../..')
const rows: { id: string; ok: boolean; detail: string }[] = []
const check = (id: string, ok: boolean, detail: string) => {
  rows.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${id} | ${detail}`.slice(0, 400))
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

const verify = await openVerifyDatabase()
const db = verify.db
try {
  const T = 1_700_000_000_000
  const plantRaw = JSON.parse(readFileSync(resolve(ROOT, 'server/config/plant.poc.json'), 'utf8')) as Record<string, unknown>
  const equipmentIds = ((plantRaw.equipment as Array<{ equipmentId?: string }> | undefined) ?? [])
    .map((e) => String(e.equipmentId ?? ''))
    .filter(Boolean)
  assert(equipmentIds.length > 0, '配置包缺少设备')

  // 作用域必须在库内有真实 equipment 行（否则授权解析失败 AUTH_SCOPE_UNRESOLVABLE）
  const types = new Map<string, string>(
    ((plantRaw.equipmentTypes as Array<{ equipmentTypeId?: string; category?: string }> | undefined) ?? []).map((t) => [
      String(t.equipmentTypeId ?? ''),
      String(t.category ?? 'press'),
    ]),
  )
  for (const entry of (plantRaw.equipment as Array<{ equipmentId?: string; equipmentTypeId?: string }> | undefined) ?? []) {
    const id = String(entry.equipmentId ?? '')
    if (!id) continue
    await db.run(
      `INSERT INTO equipment (equipment_id, kind, code, name, line, rule_version, modbus_host, modbus_port,
         modbus_unit_id, poll_interval_ms, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      [id, types.get(String(entry.equipmentTypeId ?? '')) ?? 'press', id, id, 'L1', 'v1', '127.0.0.1', 502, 1, 1000, T, T],
    )
  }

  const identity = new IdentityRepository()
  const bearer = new Map<string, string>()
  for (const subject of ['acct:approver', 'acct:approver2']) {
    await identity.createPrincipal(db, { subject, displayName: subject, kind: 'USER', createdAt: T })
    for (const equipmentId of equipmentIds) {
      await identity.grantRole(db, {
        grantId: `g-${subject}-${equipmentId}-${T}`,
        subject,
        role: 'approver',
        scopeKind: 'EQUIPMENT',
        scopeId: equipmentId,
        grantedBy: 'test:admin',
        grantedAt: T,
      })
    }
    const cred = await identity.createCredential(db, { credentialId: `cred-${subject}-${T}`, subject, createdAt: T })
    assert(cred.issued, `凭据 ${subject}`)
    bearer.set(subject, cred.issued.token)
  }

  const runtimeHost: RuntimeHost = {
    swapRuntime: () => undefined,
    writeCollectorArtifact: (input) =>
      ({ configVersionId: input.configVersionId, contentDigest: input.contentDigest, status: 'RELOAD_REQUIRED', generatedAt: T }) as never,
  }
  const runtime = new ConfigRuntimeController({ host: runtimeHost, now: () => T })
  const release = new ConfigReleaseService(runtime as never, { identity })
  const workbench = new ConfigWorkbenchService({ identity })

  const approver = bearer.get('acct:approver') as string
  const approver2 = bearer.get('acct:approver2') as string

  const saveDraft = async (note: string, pollIntervalMs: number) => {
    const config = {
      ...plantRaw,
      equipment: ((plantRaw.equipment as Array<Record<string, unknown>>) ?? []).map((e, index) =>
        index === 0 ? { ...e, pollIntervalMs } : e,
      ),
    }
    const draft = await workbench.saveDraft(db, {
      token: approver,
      at: T,
      config: config as never,
      note,
      baseActiveConfigVersionId: (await release.activeVersion(db))?.configVersionId ?? null,
    })
    assert(draft.ok && draft.configVersionId && draft.contentDigest, `草稿保存失败：${String(draft.code)} ${JSON.stringify(draft.issues).slice(0, 200)}`)
    return { id: draft.configVersionId as string, digest: draft.contentDigest as string }
  }

  // ---------- C1 定时计划到期由 runner 执行 ----------
  try {
    const v1 = await saveDraft('p015-c1', 200)
    const future = T + 3_600_000
    // 当前生效版本必须显式闭合到计划生效时刻，否则到期切换会因区间重叠被拒绝（真实语义）
    const approve1 = await release.approve(db, { token: approver2, at: T, configVersionId: v1.id, expectedContentDigest: v1.digest, effectiveToMs: future })
    assert(approve1.ok, `审批失败：${String(approve1.code)}`)
    const activateNow = await release.activate(db, {
      token: approver2, at: T, configVersionId: v1.id, expectedContentDigest: v1.digest, expectedActiveConfigVersionId: null, effectiveFromMs: T,
    })
    assert(activateNow.ok, `立即激活失败：${String(activateNow.code)}`)

    const v2 = await saveDraft('p015-c1-plan', 250)
    const approve2 = await release.approve(db, {
      token: approver2, at: T, configVersionId: v2.id, expectedContentDigest: v2.digest,
      effectiveFromMs: future, effectiveToMs: null,
    })
    assert(approve2.ok, `计划审批失败：${String(approve2.code)}`)
    const plan = await release.activate(db, {
      token: approver2, at: T, configVersionId: v2.id, expectedContentDigest: v2.digest, expectedActiveConfigVersionId: v1.id, effectiveFromMs: future,
    })
    assert(plan.ok, `计划登记失败：${String(plan.code)}`)
    const activeBefore = await release.activeVersion(db)
    const pendingBefore = await release.pendingPlans(db, T)
    const notYet = await release.applyDuePlans(db, { at: T, trigger: 'TIMER' })
    const activeAfterEarly = await release.activeVersion(db)
    const due = await release.applyDuePlans(db, { at: future + 2, trigger: 'TIMER' })
    const activeAfterDue = await release.activeVersion(db)
    const again = await release.applyDuePlans(db, { at: future + 3, trigger: 'TIMER' })
    check(
      'C1',
      activeBefore?.configVersionId === v1.id &&
        pendingBefore.some((p) => p.configVersionId === v2.id) &&
        notYet.applied.length === 0 &&
        activeAfterEarly?.configVersionId === v1.id &&
        due.applied.some((v) => v.configVersionId === v2.id) &&
        activeAfterDue?.configVersionId === v2.id &&
        again.applied.length === 0,
      `计划登记=${v2.id}；到期前 applied=${notYet.applied.length}（active 仍 ${activeAfterEarly?.configVersionId}）；` +
        `到期后 applied=${due.applied.length} failed=${JSON.stringify(due.failed).slice(0, 200)} → active=${activeAfterDue?.configVersionId}；重复执行 applied=${again.applied.length}`,
    )
  } catch (error) {
    check('C1', false, String(error).slice(0, 240))
  }

  // ---------- C1b 真正重叠仍被拒绝 + 旧版本归档/审计 ----------
  try {
    const archived = await db.get<{ status: string; effective_to_ms: number | null }>(
      'SELECT status, effective_to_ms FROM config_version WHERE status = ? ORDER BY effective_from_ms ASC LIMIT 1',
      ['archived'],
    )
    const active = await release.activeVersion(db)
    const audit = await db.get<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM config_audit WHERE operation LIKE 'config.%'",
    )
    // 与当前 active 真正重叠的新版本必须被拒绝（不能静默叠加）
    const v5 = await saveDraft('p015-c1b', 280)
    await release.approve(db, { token: approver2, at: T, configVersionId: v5.id, expectedContentDigest: v5.digest, effectiveFromMs: T + 1_000, effectiveToMs: null })
    const overlapping = await release.activate(db, {
      token: approver2, at: T, configVersionId: v5.id, expectedContentDigest: v5.digest,
      expectedActiveConfigVersionId: active?.configVersionId ?? null, effectiveFromMs: T + 1_000,
    })
    check(
      'C1b',
      archived?.status === 'archived' && archived.effective_to_ms !== null && Number(audit?.c ?? 0) >= 1 &&
        overlapping.ok === false && String(overlapping.code).includes('OVERLAP'),
      `旧版本已归档且区间闭合（to=${String(archived?.effective_to_ms)}）；发布审计=${String(audit?.c)} 条；` +
        `真正重叠被拒绝=${String(overlapping.code)}`,
    )
  } catch (error) {
    check('C1b', false, String(error).slice(0, 240))
  }

  // ---------- C2 CAS 基线变化 → 冲突（不激活） ----------
  try {
    const v3 = await saveDraft('p015-c2', 300)
    await release.approve(db, { token: approver2, at: T, configVersionId: v3.id, expectedContentDigest: v3.digest, effectiveToMs: null })
    const before = await release.activeVersion(db)
    const stale = await release.activate(db, {
      token: approver2, at: T, configVersionId: v3.id, expectedContentDigest: v3.digest,
      expectedActiveConfigVersionId: 'cv-does-not-exist',
    })
    const after = await release.activeVersion(db)
    check(
      'C2',
      stale.ok === false && ['CONFIG_RELEASE_STALE_BASE', 'CONFIG_RELEASE_CONFLICT'].includes(String(stale.code)) && after?.configVersionId === before?.configVersionId,
      `错误码=${String(stale.code)}（期望 stale base/conflict）；active 未变=${after?.configVersionId === before?.configVersionId}（${String(after?.configVersionId)}）`,
    )
  } catch (error) {
    check('C2', false, String(error).slice(0, 240))
  }

  // ---------- C2b 真实 HTTP：CAS 基线冲突必须是 409 + CONFIG_RELEASE_STALE_BASE ----------
  try {
    const sessions = new SessionService({ identity })
    const api = createApiServer({
      repo: new Repository(db) as never,
      service: new IngestionService(new Repository(db), [] as never) as never,
      configs: [] as never,
      hub: new EventHub() as never,
      ingest: { token: 'p015-ingest' },
      port: 0,
      host: '127.0.0.1',
      db,
      business: {
        db, identity, configRuntime: runtime, configRelease: release,
        auth: { db, identity, sessions, config: { cookieAuthEnabled: true, allowedOrigins: ['http://127.0.0.1:9'], secureCookie: false, cookiePath: '/', ttlSeconds: 3600 }, now: () => T },
      } as never,
    } as never)
    const port = await api.listen()
    const base = `http://127.0.0.1:${port}`
    try {
      const v6 = await saveDraft('p015-c2b', 330)
      await release.approve(db, { token: approver2, at: T, configVersionId: v6.id, expectedContentDigest: v6.digest, effectiveToMs: null })
      const activeNow = await release.activeVersion(db)
      const res = await fetch(`${base}/api/v1/config/versions/${encodeURIComponent(v6.id)}/activate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${approver2}` },
        body: JSON.stringify({ expectedContentDigest: v6.digest, expectedActiveConfigVersionId: 'cv-http-stale-base' }),
      })
      const text = await res.text()
      const activeAfter = await release.activeVersion(db)
      check(
        'C2b',
        res.status === 409 && /CONFIG_RELEASE_STALE_BASE/.test(text) && activeAfter?.configVersionId === activeNow?.configVersionId,
        `HTTP ${res.status}（期望 409）；响应含 CONFIG_RELEASE_STALE_BASE=${/CONFIG_RELEASE_STALE_BASE/.test(text)}；active 未变=${activeAfter?.configVersionId === activeNow?.configVersionId}`,
      )
    } finally {
      await api.close()
    }
  } catch (error) {
    check('C2b', false, String(error).slice(0, 240))
  }

  // ---------- C3 内容摘要不符 → 拒绝且不激活 ----------
  try {
    const v4 = await saveDraft('p015-c3', 320)
    await release.approve(db, { token: approver2, at: T, configVersionId: v4.id, expectedContentDigest: v4.digest, effectiveToMs: null })
    const before = await release.activeVersion(db)
    const mismatch = await release.activate(db, {
      token: approver2, at: T, configVersionId: v4.id,
      expectedContentDigest: 'f'.repeat(64),
      expectedActiveConfigVersionId: before?.configVersionId ?? null,
    })
    const after = await release.activeVersion(db)
    const planRows = await db.get<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM config_version WHERE config_version_id = ? AND scheduled_at_ms IS NOT NULL",
      [v4.id],
    )
    check(
      'C3',
      mismatch.ok === false && String(mismatch.code) === 'CONFIG_DIGEST_MISMATCH' && after?.configVersionId === before?.configVersionId && Number(planRows?.c ?? 1) === 0,
      `错误码=${String(mismatch.code)}；active 未变=${after?.configVersionId === before?.configVersionId}；未登记计划（scheduled 行=${String(planRows?.c)}）`,
    )
  } catch (error) {
    check('C3', false, String(error).slice(0, 240))
  }

  // ---------- C4 失败不留部分变更（审批/发布记录一致性） ----------
  try {
    const activeBefore = await release.activeVersion(db)
    const versionsBefore = (await release.listVersions(db)).length
    const auditsBefore = await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM config_audit')
    const bad = await release.activate(db, {
      token: approver2, at: T, configVersionId: 'cv-missing-' + randomUUID(),
      expectedContentDigest: 'a'.repeat(64), expectedActiveConfigVersionId: activeBefore?.configVersionId ?? null,
    })
    const activeAfter = await release.activeVersion(db)
    const versionsAfter = (await release.listVersions(db)).length
    const auditsAfter = await db.get<{ c: number }>('SELECT COUNT(*)::int AS c FROM config_audit')
    check(
      'C4',
      bad.ok === false &&
        activeAfter?.configVersionId === activeBefore?.configVersionId &&
        versionsAfter === versionsBefore &&
        Number(auditsAfter?.c ?? -1) === Number(auditsBefore?.c ?? -2),
      `失败码=${String(bad.code)}；active 未变；版本数 ${versionsBefore}→${versionsAfter}；审计 ${String(auditsBefore?.c)}→${String(auditsAfter?.c)}`,
    )
  } catch (error) {
    check('C4', false, String(error).slice(0, 240))
  }
} finally {
  await verify.cleanup()
}

const failed = rows.filter((r) => !r.ok)
console.log(`\n=== P015 配置治理 ${rows.length - failed.length}/${rows.length} PASS ===`)
process.exit(failed.length === 0 ? 0 : 1)
