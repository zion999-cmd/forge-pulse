/**
 * P010 W5-B4-R03 · 审计证据核验契约（**信任边界**）
 *
 * ## 两个必须分开的概念
 *
 * | 概念 | 含义 | 本阶段能做到什么 |
 * | --- | --- | --- |
 * | **证据内容完整性** | 登记之后证据字段未被改动 | `contentDigest`（SHA-256）**只能证明"与登记时一致"**；它**不证明**证据来源真实、也不证明该证据确实来自备份系统/日志归档 |
 * | **证据来源真实性** | 该证据确实来自受控数据源（备份/归档/签认单据） | 由**受控服务端组合根**提供的 `AuditEvidenceVerifier` 适配器负责；本阶段**未接入**任何外部备份系统，因此**不得宣称外部证据已被核验** |
 *
 * ## 使用约束
 *
 *  - 核验器**只能**由服务端组合根（composition root）在构造 `BusinessAuditService` 时注入；
 *    **不接受**来自请求的 verifier（`backfillAudit()` 入参中没有该字段）；
 *  - 没有核验器 → 补记一律 `NEEDS_MANUAL` 且零写入（fail-closed）；
 *  - 测试用的内存登记实现隔离在 `auditEvidenceTestSupport.ts`，并要求 `FORGEPULSE_AUDIT_TEST_MODE=1`，
 *    **不是生产实现**，也不代表任何真实来源被核验过。
 */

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
  /** 内容摘要：**仅证明与登记时一致**，不证明来源真实性 */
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

/**
 * 证据**内容**摘要（确定性）。
 * 注意：它是完整性校验值，不是真实性证明（见文件头说明）。
 */
export function evidenceContentDigest(
  record: Omit<TrustedAuditEvidence, 'contentDigest'>,
  sha256: (bytes: Uint8Array) => string,
): string {
  return sha256(new TextEncoder().encode(canonicalStringify(EVIDENCE_FIELDS({ ...record, contentDigest: '' }))))
}

/**
 * 生产环境**未接入**外部备份/归档系统的显式占位核验器：
 * 任何证据都返回 `null`（无法核验）→ 补记保持 `NEEDS_MANUAL`，不产生任何写入。
 * 用于避免"忘记注入 verifier 却被当作已核验"的静默降级。
 */
export const unavailableEvidenceVerifier: AuditEvidenceVerifier = {
  async resolve(): Promise<TrustedAuditEvidence | null> {
    return null
  },
}
