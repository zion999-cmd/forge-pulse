/**
 * P012 / W2-2 · 平台账号密码凭据（scrypt）
 *
 * 安全约束（不得放宽）：
 *  - 只用 Node 标准库 `crypto.scryptSync`（无新依赖），**禁止明文/普通 SHA-256 直存**；
 *  - 每用户唯一随机盐（32B CSPRNG），参数随行保存（便于将来升级 N/r/p 而不失效旧记录）；
 *  - 校验用 `timingSafeEqual`（常数时间）；
 *  - 密码长度与资源参数有上限，避免 scrypt 被用作 DoS 放大器；
 *  - **密码与其派生值不进入任何日志/审计 detail**。
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

export interface ScryptParams {
  N: number
  r: number
  p: number
  keyLen: number
}

/** 受控参数：N=2^14（约 16MB 内存）、r=8、p=1、keyLen=64 —— OWASP 常用下限区间 */
export const DEFAULT_SCRYPT_PARAMS: ScryptParams = { N: 16_384, r: 8, p: 1, keyLen: 64 }
export const MIN_PASSWORD_LENGTH = 12
export const MAX_PASSWORD_LENGTH = 256

export interface PasswordHashRecord {
  algorithm: 'scrypt'
  params: ScryptParams
  salt: string
  hash: string
}

export class PasswordPolicyError extends Error {
  constructor(
    readonly code: 'PASSWORD_TOO_SHORT' | 'PASSWORD_TOO_LONG' | 'PASSWORD_INVALID' | 'PASSWORD_PARAMS_INVALID',
    message: string,
  ) {
    super(message)
    this.name = 'PasswordPolicyError'
  }
}

function assertParams(params: ScryptParams): void {
  const valid =
    Number.isInteger(params.N) &&
    Number.isInteger(params.r) &&
    Number.isInteger(params.p) &&
    Number.isInteger(params.keyLen) &&
    params.N >= 1_024 &&
    params.N <= 1_048_576 &&
    params.N % 2 === 0 &&
    params.r >= 1 &&
    params.r <= 32 &&
    params.p >= 1 &&
    params.p <= 16 &&
    params.keyLen >= 32 &&
    params.keyLen <= 128
  if (!valid) throw new PasswordPolicyError('PASSWORD_PARAMS_INVALID', 'scrypt 参数越界（N/r/p/keyLen 超出受控区间）')
}

export function assertPasswordStrength(password: unknown): asserts password is string {
  if (typeof password !== 'string') throw new PasswordPolicyError('PASSWORD_INVALID', '密码必须是字符串')
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new PasswordPolicyError('PASSWORD_TOO_SHORT', `密码长度至少 ${MIN_PASSWORD_LENGTH} 个字符`)
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new PasswordPolicyError('PASSWORD_TOO_LONG', `密码长度不得超过 ${MAX_PASSWORD_LENGTH} 个字符`)
  }
}

export function hashPassword(password: unknown, params: ScryptParams = DEFAULT_SCRYPT_PARAMS): PasswordHashRecord {
  assertPasswordStrength(password)
  assertParams(params)
  const salt = randomBytes(32)
  const derived = scryptSync(password, salt, params.keyLen, { N: params.N, r: params.r, p: params.p, maxmem: 256 * 1024 * 1024 })
  return { algorithm: 'scrypt', params: { ...params }, salt: salt.toString('base64'), hash: derived.toString('base64') }
}

/**
 * 校验密码。**任何异常输入都返回 false**（不抛出、不区分原因），
 * 保证调用方对外只有一种失败语义（避免账号存在性探测）。
 */
export function verifyPassword(password: unknown, record: PasswordHashRecord | null): boolean {
  if (!record || record.algorithm !== 'scrypt') return false
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) return false
  try {
    assertParams(record.params)
    const salt = Buffer.from(record.salt, 'base64')
    const expected = Buffer.from(record.hash, 'base64')
    if (salt.length === 0 || expected.length !== record.params.keyLen) return false
    const derived = scryptSync(password, salt, record.params.keyLen, {
      N: record.params.N,
      r: record.params.r,
      p: record.params.p,
      maxmem: 256 * 1024 * 1024,
    })
    return derived.length === expected.length && timingSafeEqual(derived, expected)
  } catch {
    return false
  }
}
