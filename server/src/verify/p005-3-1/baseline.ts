/**
 * P005.3.1 · Gate 1 基线校验（**不执行任何生产算法**）
 *
 * 本文件只做三件事：
 *   1. 读取 `docs/validation/golden-cases/*.json`（静态基线）；
 *   2. 校验结构、算术自洽、状态与异常码一致性、冻结摘要；
 *   3. 输出 `docs/validation/gate1-baseline-check.md` 作为 Gate 1 证据。
 *
 * 明确禁止：import `src/models/derive.ts` 或任何生产计算模块。
 * 预期（expected*）只能来自静态基线，绝不由本程序计算生成。
 */

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../../../..')
const CASE_DIR = join(REPO, 'docs/validation/golden-cases')
const REPORT = join(REPO, 'docs/validation/gate1-baseline-check.md')

/** 已发布领域契约中的异常码（词汇表，不是算法） */
const KNOWN_ANOMALY_CODES = new Set([
  'PRESS_NO_BOTTOM',
  'PRESS_STROKE_OUT_OF_RANGE',
  'SIGNAL_FLICKER',
  'WELD_ARC_OUT_OF_RANGE',
  'CYCLE_SPANS_GAP',
])

/** 提案 B1/B2 要求的场景清单 */
const REQUIRED_CASES = [
  ...Array.from({ length: 12 }, (_, i) => `PRESS-${String(i + 1).padStart(2, '0')}`),
  ...Array.from({ length: 8 }, (_, i) => `WELD-${String(i + 1).padStart(2, '0')}`),
]

type Check = { id: string; name: string; ok: boolean; detail: string }

const checks: Check[] = []
const check = (id: string, name: string, ok: boolean, detail: string) => {
  checks.push({ id, name, ok, detail })
}

type Json = Record<string, unknown>

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Json)
      .filter(([k]) => k !== 'baselineDigest')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function digest(obj: unknown): string {
  return createHash('sha256').update(canonical(obj)).digest('hex')
}

/* ------------------------------- 读取 ------------------------------- */

const files = readdirSync(CASE_DIR).filter((f) => f.endsWith('.json')).sort()
const cases = files.map((f) => ({ file: f, data: JSON.parse(readFileSync(join(CASE_DIR, f), 'utf8')) as Json }))

/* ------------------------------ 校验 ------------------------------- */

check('B01', '案例数量 ≥ 20（提案要求）', cases.length >= 20, `实际 ${cases.length} 个 JSON 案例`)

const ids = cases.map((c) => String(c.data.caseId))
const dupes = ids.filter((id, i) => ids.indexOf(id) !== i)
check('B02', 'caseId 唯一且与文件名一致', dupes.length === 0 && cases.every((c) => `${c.data.caseId}.json` === c.file),
  dupes.length ? `重复：${dupes.join(',')}` : `${ids.length} 个 caseId 全部唯一且匹配文件名`)

const REQUIRED_FIELDS = [
  'caseId', 'caseVersion', 'equipmentType', 'scenario', 'expectationStatus',
  'ruleVersion', 'rule', 'windowEndOffsetMs', 'inputEvents', 'gaps',
  'expectedCycles', 'expectedPhases', 'expectedAnomalies', 'expectedQuality',
  'expectedUnknowns', 'assumptions', 'derivation', 'evidenceSource', 'fieldVerified', 'baselineDigest',
]
const missing = cases.flatMap((c) => REQUIRED_FIELDS.filter((f) => !(f in c.data)).map((f) => `${c.data.caseId}.${f}`))
check('B03', '必需字段齐全', missing.length === 0, missing.length ? `缺少：${missing.join(', ')}` : `${REQUIRED_FIELDS.length} 个字段全部存在`)

const missingScenarios = REQUIRED_CASES.filter((id) => !ids.includes(id))
check('B04', '覆盖提案 B1（PRESS-01..12）与 B2（WELD-01..08）全部场景',
  missingScenarios.length === 0, missingScenarios.length ? `缺少：${missingScenarios.join(', ')}` : '20 个场景全部覆盖')

const digestBad = cases.filter((c) => digest(c.data) !== c.data.baselineDigest).map((c) => String(c.data.caseId))
check('B05', 'baselineDigest 与冻结内容一致（预期未被篡改）', digestBad.length === 0,
  digestBad.length ? `摘要不匹配：${digestBad.join(', ')}` : `${cases.length} 个案例摘要全部匹配`)

const versionBad = cases.filter((c) => !Number.isInteger(c.data.caseVersion) || Number(c.data.caseVersion) < 1)
check('B06', 'caseVersion 为正整数且 evidenceSource 标明 L3 独立推导',
  versionBad.length === 0 && cases.every((c) => /L3/.test(String(c.data.evidenceSource))),
  versionBad.length ? `版本非法：${versionBad.map((c) => c.data.caseId).join(', ')}` : '全部案例 version≥1 且证据来源标注 L3')

const fieldVerifiedBad = cases.filter((c) => c.data.fieldVerified !== false)
check('B07', 'Gate 1 无 L5：fieldVerified 必须全部为 false',
  fieldVerifiedBad.length === 0,
  fieldVerifiedBad.length ? `错误标记：${fieldVerifiedBad.map((c) => c.data.caseId).join(', ')}` : '20 个案例全部 false（未现场验证）')

/* --- B08/B09：算术与阶段自洽（只校验预期自身的内部一致性） --- */

const arithmeticErrors: string[] = []
const phaseErrors: string[] = []

for (const { data } of cases) {
  const id = String(data.caseId)
  const cycles = data.expectedCycles as Json[]
  const phases = data.expectedPhases as Json[]

  for (const c of cycles) {
    const start = c.startOffsetMs as number | null
    const end = c.endOffsetMs as number | null
    const total = c.totalMs as number | null
    const metric = c.metricValueMs as number | null
    if (start != null && end != null && total != null && end - start !== total) {
      arithmeticErrors.push(`${id} seq${c.seq}: totalMs ${total} ≠ ${end} - ${start}`)
    }
    if (metric != null && total != null && (metric < 0 || metric > total)) {
      arithmeticErrors.push(`${id} seq${c.seq}: metricValueMs ${metric} 不在 [0, ${total}]`)
    }
    if ((end == null) !== (total == null)) {
      arithmeticErrors.push(`${id} seq${c.seq}: 终点与总时长必须同时为空或同时有值`)
    }
  }

  // 阶段有序、区间合法
  let prevEnter = -Infinity
  for (const p of phases) {
    const enter = p.enterOffsetMs as number
    const exit = p.exitOffsetMs as number | null
    if (enter < prevEnter) phaseErrors.push(`${id}: 阶段 ${p.phase}@${enter} 起点早于前一阶段 ${prevEnter}`)
    prevEnter = enter
    if (exit != null && exit < enter) phaseErrors.push(`${id}: 阶段 ${p.phase} 终点 ${exit} < 起点 ${enter}`)
    if (exit != null && exit > Number(data.windowEndOffsetMs)) {
      phaseErrors.push(`${id}: 阶段 ${p.phase} 终点 ${exit} 超出窗口 ${data.windowEndOffsetMs}`)
    }
  }

  // pressing 时长必须等于该周期主指标
  const pressings = phases.filter((p) => p.phase === 'pressing' && p.exitOffsetMs != null)
  pressings.forEach((p, i) => {
    const duration = (p.exitOffsetMs as number) - (p.enterOffsetMs as number)
    const cycle = cycles.filter((c) => c.startOffsetMs === p.enterOffsetMs)[0]
    if (cycle && cycle.metricValueMs != null && duration !== cycle.metricValueMs) {
      phaseErrors.push(`${id}: pressing 时长 ${duration} ≠ 周期 metric ${cycle.metricValueMs}`)
    }
    void i
  })
}

check('B08', '周期算术自洽（end-start=total，metric∈[0,total]）', arithmeticErrors.length === 0,
  arithmeticErrors.length ? arithmeticErrors.join('；') : `${cases.reduce((a, c) => a + (c.data.expectedCycles as Json[]).length, 0)} 个预期周期算术一致`)

check('B09', '阶段自洽（起点有序、终点≥起点、不越窗口、pressing 与 metric 一致）',
  phaseErrors.length === 0, phaseErrors.length ? phaseErrors.join('；') : '阶段区间与主指标一致')

/* --- B10/B11：状态与异常码一致 --- */

const stateErrors: string[] = []
const codeErrors: string[] = []

for (const { data } of cases) {
  const id = String(data.caseId)
  const cycles = data.expectedCycles as Json[]
  const anomalies = data.expectedAnomalies as Json[]
  const knownCodes = new Set(anomalies.map((a) => String(a.code)))

  for (const c of cycles) {
    const status = String(c.status)
    const codes = (c.anomalyCodes as string[]) ?? []
    if (status === 'ok' && codes.length > 0) stateErrors.push(`${id} seq${c.seq}: ok 周期不应带异常码 ${codes.join(',')}`)
    if (status === 'anomaly' && codes.length === 0) stateErrors.push(`${id} seq${c.seq}: anomaly 周期缺少异常码`)
    if (status === 'incomplete' && (c.endOffsetMs != null && !codes.includes('CYCLE_SPANS_GAP'))) {
      stateErrors.push(`${id} seq${c.seq}: incomplete 但终点已闭合且无 CYCLE_SPANS_GAP`)
    }
    for (const code of codes) {
      if (!knownCodes.has(code)) stateErrors.push(`${id} seq${c.seq}: 周期异常码 ${code} 未出现在 expectedAnomalies`)
    }
  }

  for (const code of knownCodes) {
    if (!KNOWN_ANOMALY_CODES.has(code)) codeErrors.push(`${id}: 未发布异常码 ${code}`)
  }

  // 声明的异常码必须至少被一个周期引用，或明确标注为信号级
  for (const a of anomalies) {
    const code = String(a.code)
    const referenced = cycles.some((c) => ((c.anomalyCodes as string[]) ?? []).includes(code))
    if (!referenced && String(a.source) !== 'signal-rule') {
      codeErrors.push(`${id}: 周期级异常 ${code} 未被任何周期引用`)
    }
  }
}

check('B10', '状态与异常码语义一致（ok 无码 / anomaly 有码 / incomplete 有依据）',
  stateErrors.length === 0, stateErrors.length ? stateErrors.join('；') : '全部周期状态与异常码自洽')

check('B11', '异常码全部来自已发布契约（5 个）', codeErrors.length === 0,
  codeErrors.length ? codeErrors.join('；') : [...KNOWN_ANOMALY_CODES].join(', '))

/* --- B12：独立性 --- */

const SELF_SOURCE = readFileSync(fileURLToPath(import.meta.url), 'utf8')
const importsDerive = /from\s+['"][^'"]*derive['"]/.test(SELF_SOURCE)
const traceOfProduction = cases.filter((c) => 'reportDigest' in c.data || 'derivedBy' in c.data)
check('B12', '独立性：校验器不引用生产算法，基线不含生产运行痕迹',
  !importsDerive && traceOfProduction.length === 0,
  importsDerive
    ? '校验器引用了 derive（违反独立性）'
    : traceOfProduction.length
      ? `基线含生产痕迹：${traceOfProduction.map((c) => c.data.caseId).join(', ')}`
      : '未 import derive；基线无 reportDigest/derivedBy 等运行痕迹')

/* --- B13/B14：推导链与不可判断声明 --- */

const derivationBad = cases.filter((c) => {
  const d = c.data.derivation as unknown[]
  const a = c.data.assumptions as unknown[]
  return !Array.isArray(d) || d.length < 2 || !Array.isArray(a) || a.length < 1
})
check('B13', '每个案例含 ≥2 行推导链与 ≥1 条假设', derivationBad.length === 0,
  derivationBad.length ? `不足：${derivationBad.map((c) => c.data.caseId).join(', ')}` : '推导链与假设齐全')

const unknownBad = cases.filter((c) => {
  const list = (c.data.expectedUnknowns as string[]) ?? []
  return list.length === 0
})
const unobservableCases = ['PRESS-12', 'WELD-08']
const phantomPhase = cases.filter((c) =>
  ((c.data.expectedPhases as Json[]) ?? []).some((p) =>
    ['door', 'loading', 'unloading', 'pick', 'place', 'idle-stop'].includes(String(p.phase)),
  ),
)
check('B14', '每个案例声明不可判断项；不得出现无点位支撑的虚构阶段（门板/取放料）',
  unknownBad.length === 0 && phantomPhase.length === 0 && unobservableCases.every((id) => ids.includes(id)),
  unknownBad.length
    ? `未声明不可判断项：${unknownBad.map((c) => c.data.caseId).join(', ')}`
    : phantomPhase.length
      ? `出现虚构阶段：${phantomPhase.map((c) => c.data.caseId).join(', ')}`
      : '全部案例声明了不可判断项，且无门板/取放料阶段')

/* ------------------------------ 输出 ------------------------------- */

const failed = checks.filter((c) => !c.ok)
const now = new Date().toISOString()
const rows = checks.map((c) => `| ${c.id} | ${c.name} | ${c.ok ? 'PASS' : 'FAIL'} | ${c.detail} |`).join('\n')

const report = `# P005.3.1 Gate 1 基线校验结果

> 本文件由 \`npm run verify:p005.3.1:baseline\` 生成。
> **该命令不执行任何生产算法**：只读取静态 Golden Case 并校验结构、自洽性与冻结摘要。

- 生成时间：${now}
- 案例目录：\`docs/validation/golden-cases/\`
- 案例数量：**${cases.length}**
- 结果：**${checks.length - failed.length}/${checks.length} 通过**

| 检查 | 内容 | 结果 | 说明 |
| --- | --- | --- | --- |
${rows}

## 通过项的含义（不得扩大）

- 通过只说明：基线**结构完整、预期自洽、摘要未被篡改、未使用生产算法**。
- 通过**不说明**：预期符合银翔钢圈厂真实工艺（那是 L5，未达成）。
- 预期是否真的独立于 \`derive.ts\`，需人工复核 \`docs/validation/golden-cases/*.json\`
  的 \`derivation\` 与 \`docs/validation/business-truth-baseline.md\` 的推导规则。

## 案例清单

| caseId | 版本 | 类型 | 场景 | 预期状态 |
| --- | --- | --- | --- | --- |
${cases
  .map((c) => {
    const statuses = (c.data.expectedCycles as Json[]).map((x) => String(x.status)).join(' / ')
    return `| ${c.data.caseId} | v${c.data.caseVersion} | ${c.data.equipmentType} | ${c.data.scenario} | ${statuses} |`
  })
  .join('\n')}
`

writeFileSync(REPORT, report, 'utf8')

for (const c of checks) {
  console.log(`${c.ok ? 'PASS' : 'FAIL'} | ${c.id} | ${c.name} | ${c.detail}`)
}
console.log(`===== P005.3.1 Gate 1 基线校验 ${checks.length - failed.length}/${checks.length} 通过，${failed.length} 失败 =====`)
if (failed.length > 0) process.exitCode = 1
