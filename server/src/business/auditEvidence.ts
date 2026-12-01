/**
 * P010 W5-B4-R02 · 受控审计证据登记与核验（证据真实性边界）
 *
 * 设计要点（R02-1）：
 *  - **`sourceRef` 非空 ≠ 证据已核验**。补记只能依据**受控登记的权威证据**；
 *  - 证据登记项是结构化记录（目标/版本/操作/发生时间/来源类别/登记时间/内容摘要），
 *    登记时计算 `contentDigest`；核验时**重算摘要**并与登记值比对（防篡改）；
 *  - 生产环境由备份系统 / 日志归档 / 人工签认单据等**受控数据源**提供适配器实现；
 *    测试使用内存实现，但**内存实现同样走"登记 → 核验"契约**，不接受客户端自报 `verified=true`；
 *  - 没有任何可信证据源 → 补记一律 `NEEDS_MANUAL`（由调用方保证 verifier 存在）。
 */

import { createHash } from 'node:crypto'
import { canonicalStringify } from '../../../src/models/process/canonical'

export type AuditEvidenceSourceKind = 'BACKUP_EXPORT' | 'LOG_EXCERPT' | 'MANUAL_ATTESTATION'

/** 受控登记的权威证据（不可变） */
export interface TrustedAuditEvidence {
  /** 证据引用（由受控数据源签发，不是任意字符串） */
  evidenceRef: string
  targetKind: string
  targetId: string
  /** 目标版本 `r<revision>` */
  version: string
  /** 该证据对应的业务操作 */
  operation: string
  /** 证据记载的**发生时间**（业务操作真实时刻） */
  occurredAt: number
  /** 证据登记时间（受控侧写入时刻） */
  recordedAt: number
  sourceKind: AuditEvidenceSourceKind
  /** 证据内容摘要（登记时计算，核验时重算比对） */
  contentDigest: string
}

export interface AuditEvidenceVerifier {
  /** 按证据引用取得**已核验**的权威证据；不存在或校验失败返回 null */
  resolve(evidenceRef: string): Promise<TrustedAuditEvidence | null>
}

const EVIDENCE_FIELDS = (record: TrustedAuditEvidence): Record<string, unknown> => ({
  evidenceRef: record.evidenceRef,
  targetKind: record.targetKind,
  targetId: record.targetId,
  version: record.version,
  operation: record.operation,
  occurredAt: record.occurredAt,
  recordedAt: record.recordedAt,
  sourceKind: record.sourceKind,
})

/** 证据内容摘要（确定性） */
export function evidenceContentDigest(
  record: Omit<TrustedAuditEvidence, 'contentDigest'>,
  sha256: (bytes: Uint8Array) => string,
): string {
  return sha256(new TextEncoder().encode(canonicalStringify(EVIDENCE_FIELDS({ ...record, contentDigest: '' }))))
}

export interface AuditEvidenceRegistryOptions {
  sha256Hex?: (bytes: Uint8Array) => string
  now?: () => number
}

/**
 * 受控证据登记表（生产可替换为备份/日志归档适配器）。
 *
 * 登记时固化摘要；核验时重算并与登记值比对，任何字段被改动都会被识别（返回 null）。
 */
export class AuditEvidenceRegistry implements AuditEvidenceVerifier {
  private readonly records = new Map<string, TrustedAuditEvidence>()
  private readonly sha256: (bytes: Uint8Array) => string
  private readonly clock: () => number

  constructor(options: AuditEvidenceRegistryOptions = {}) {
    this.sha256 =
      options.sha256Hex ??
      ((bytes: Uint8Array) => createHash('sha256').update(Buffer.from(bytes)).digest('hex'))
    this.clock = options.now ?? (() => Date.now())
  }

  /** 登记一条证据（受控侧调用）：返回固化后的不可变记录 */
  register(
    input: Omit<TrustedAuditEvidence, 'contentDigest' | 'recordedAt'> & { recordedAt?: number },
  ): TrustedAuditEvidence {
    const base = {
      ...input,
      recordedAt: input.recordedAt ?? this.clock(),
    }
    const record = Object.freeze({ ...base, contentDigest: evidenceContentDigest(base, this.sha256) })
    this.records.set(record.evidenceRef, record)
    return record
  }

  async resolve(evidenceRef: string): Promise<TrustedAuditEvidence | null> {
    const record = this.records.get(evidenceRef)
    if (!record) return null
    // 核验：重算摘要必须与登记值一致（防篡改）
    const recomputed = evidenceContentDigest(record, this.sha256)
    return recomputed === record.contentDigest ? record : null
  }

  /** 供测试构造"被篡改的证据"：直接替换登记内容（不重算摘要） */
  corrupt(evidenceRef: string, patch: Partial<TrustedAuditEvidence>): void {
    const record = this.records.get(evidenceRef)
    if (!record) return
    this.records.set(evidenceRef, { ...record, ...patch })
  }
}
