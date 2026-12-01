/**
 * P010 W5-B4-R03 · **测试专用**审计证据内存登记表
 *
 * 这是 `AuditEvidenceVerifier` 的**非生产**实现，仅用于验证"核验契约"本身的逻辑：
 *  - 构造需要 `FORGEPULSE_AUDIT_TEST_MODE=1`（生产环境不可能开启）；
 *  - `register()` / `corrupt()` 仅可被测试夹具调用；
 *  - **它不连接任何真实备份/日志系统**，因此通过它的补记**不代表**外部证据已被真实性核验。
 */

import { createHash } from 'node:crypto'
import {
  evidenceContentDigest,
  type AuditEvidenceVerifier,
  type TrustedAuditEvidence,
} from './auditEvidence'

export class InMemoryAuditEvidenceRegistry implements AuditEvidenceVerifier {
  private readonly records = new Map<string, TrustedAuditEvidence>()
  private readonly sha256: (bytes: Uint8Array) => string
  private readonly clock: () => number

  private constructor(options: { sha256Hex?: (bytes: Uint8Array) => string; now?: () => number }) {
    this.sha256 =
      options.sha256Hex ??
      ((bytes: Uint8Array) => createHash('sha256').update(Buffer.from(bytes)).digest('hex'))
    this.clock = options.now ?? (() => Date.now())
  }

  /** 仅测试模式可构造（生产组合根必须提供真实适配器） */
  static create(options: { sha256Hex?: (bytes: Uint8Array) => string; now?: () => number; env?: Record<string, string | undefined> } = {}): InMemoryAuditEvidenceRegistry {
    const env = options.env ?? process.env
    if (env.FORGEPULSE_AUDIT_TEST_MODE !== '1') {
      throw new Error('InMemoryAuditEvidenceRegistry 仅用于测试（需 FORGEPULSE_AUDIT_TEST_MODE=1）')
    }
    return new InMemoryAuditEvidenceRegistry(options)
  }

  /** 登记证据（仅测试夹具调用） */
  register(
    input: Omit<TrustedAuditEvidence, 'contentDigest' | 'recordedAt'> & { recordedAt?: number },
  ): TrustedAuditEvidence {
    const base = { ...input, recordedAt: input.recordedAt ?? this.clock() }
    const record = Object.freeze({ ...base, contentDigest: evidenceContentDigest(base, this.sha256) })
    this.records.set(record.evidenceRef, record)
    return record
  }

  async resolve(evidenceRef: string): Promise<TrustedAuditEvidence | null> {
    const record = this.records.get(evidenceRef)
    if (!record) return null
    const recomputed = evidenceContentDigest(record, this.sha256)
    return recomputed === record.contentDigest ? record : null
  }

  /** 测试专用：模拟"登记后被篡改"（不重算摘要） */
  corrupt(evidenceRef: string, patch: Partial<TrustedAuditEvidence>): void {
    const record = this.records.get(evidenceRef)
    if (!record) return
    this.records.set(evidenceRef, { ...record, ...patch })
  }
}
