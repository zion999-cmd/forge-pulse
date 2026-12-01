/**
 * P010 W5-B6 · **测试专用**计数映射来源
 *
 * 背景（见 Handoff §2.13.0）：012/013 冻结 DDL **没有**计数映射的持久化表，
 * 生产实现 `unavailableCountMappingSource` 因此 fail-closed。
 * 本模块只用于验证套件：提供"已批准映射记录"的内存版来源，用于证明
 * 确认链路的映射校验/职责分离/幂等身份语义；**它不代表生产存储能力**。
 *
 * 双重保护（沿用 B4 审计测试能力与 B3 测试主体的做法）：
 *  - 工厂要求 `FORGEPULSE_CYCLE_MAPPING_TEST_MODE=1`（生产不得设置）；
 *  - 记录内容摘要由 `countMappingContentDigest()` 在**写入时**固化，
 *    B6 `validateMapping()` 每次重算比对（可检出内存/外部篡改）。
 */

import type { SqlDatabase } from '../db/database'
import { createNodeDigestProvider } from './factRepository'
import {
  countMappingContentDigest,
  type CountMappingRecord,
  type CountMappingSource,
  type CountMappingSourceResult,
} from './cycleConfirmation'
import type { DigestProvider } from '../../../src/models/operations'

export const CYCLE_MAPPING_TEST_MODE_ENV = 'FORGEPULSE_CYCLE_MAPPING_TEST_MODE'

export class InMemoryCountMappingSource implements CountMappingSource {
  private readonly records = new Map<string, CountMappingRecord>()
  private readonly digest: DigestProvider

  constructor(options: { digest?: DigestProvider; env?: Record<string, string | undefined> } = {}) {
    const env = options.env ?? process.env
    if (env[CYCLE_MAPPING_TEST_MODE_ENV] !== '1') {
      throw new Error(`计数映射测试来源仅在 ${CYCLE_MAPPING_TEST_MODE_ENV}=1 时可用（生产禁用）`)
    }
    this.digest = options.digest ?? createNodeDigestProvider()
  }

  private key(mappingId: string, version: string): string {
    return `${mappingId}@${version}`
  }

  /** 写入/覆盖一条映射记录（内容摘要由本来源固化） */
  put(record: Omit<CountMappingRecord, 'contentDigest'>): CountMappingRecord {
    const stored: CountMappingRecord = { ...record, contentDigest: countMappingContentDigest(record, this.digest) }
    this.records.set(this.key(stored.mappingId, stored.version), stored)
    return stored
  }

  /** 篡改已存记录的内容但**不**更新摘要（模拟被外部改写的映射） */
  tamper(mappingId: string, version: string, patch: Partial<Omit<CountMappingRecord, 'contentDigest'>>): void {
    const key = this.key(mappingId, version)
    const existing = this.records.get(key)
    if (!existing) throw new Error(`映射 ${key} 不存在`)
    this.records.set(key, { ...existing, ...patch })
  }

  async resolveMapping(
    _db: SqlDatabase,
    input: { equipmentId: string; mappingRef: { mappingId: string; version: string; countSlotId: string }; at: number },
  ): Promise<CountMappingSourceResult> {
    const found = this.records.get(this.key(input.mappingRef.mappingId, input.mappingRef.version)) ?? null
    if (!found) {
      return {
        ok: false,
        mapping: null,
        issues: [
          {
            code: 'CYCLE_MAPPING_NOT_FOUND',
            path: 'mappingRef',
            message: `映射 ${this.key(input.mappingRef.mappingId, input.mappingRef.version)} 不存在（不得用臆造映射生成产量）`,
          },
        ],
      }
    }
    return { ok: true, mapping: {...found}, issues: [] }
  }
}
