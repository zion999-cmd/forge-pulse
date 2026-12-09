/** P014 管理后台 API（复用统一 apiClient：Cookie 会话 + CSRF，服务端独立裁决） */
import { apiRequest } from './apiClient'

export interface AdminUserRow {
  subject: string
  displayName: string
  kind: string
  status: string
  createdAt: number
  disabledAt: number | null
  grants: { grantId: string; role: string; scopeKind: string; scopeId: string; grantedAt: number }[]
}

export interface AdminAuditRow {
  auditId: string
  atMs: number
  operation: string
  targetKind: string
  targetId: string
  actor: string
  result: string
  errorCode: string | null
  scopeEquipmentId: string | null
  requestId: string | null
}

export interface AdminAuditPage {
  rows: AdminAuditRow[]
  total: number
  limit: number
  offset: number
}

export const listAdminUsers = () => apiRequest<AdminUserRow[]>('/api/v1/admin/users')

export const createAdminUser = (input: { subject: string; displayName?: string }) =>
  apiRequest<{ subject: string }>('/api/v1/admin/users', { method: 'POST', body: input })

export const disableAdminUser = (subject: string) =>
  apiRequest<{ subject: string; revokedSessions: number }>(`/api/v1/admin/users/${encodeURIComponent(subject)}/disable`, {
    method: 'POST',
  })

export const resetAdminPassword = (subject: string, password: string) =>
  apiRequest<{ subject: string; revokedSessions: number }>(
    `/api/v1/admin/users/${encodeURIComponent(subject)}/password`,
    { method: 'POST', body: { password } },
  )

export const grantAdminRole = (subject: string, input: { role: string; scopeKind: string; scopeId: string }) =>
  apiRequest<{ grantId: string }>(`/api/v1/admin/users/${encodeURIComponent(subject)}/grants`, {
    method: 'POST',
    body: input,
  })

export const revokeAdminRole = (subject: string, grantId: string) =>
  apiRequest<{ grantId: string }>(
    `/api/v1/admin/users/${encodeURIComponent(subject)}/grants/${encodeURIComponent(grantId)}/revoke`,
    { method: 'POST' },
  )

export const queryAdminAudit = (filter: {
  subject?: string
  operation?: string
  equipmentId?: string
  result?: 'success' | 'failure'
  limit?: number
  offset?: number
}) => {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined || value === '') continue
    params.set(key, String(value))
  }
  const query = params.toString()
  return apiRequest<AdminAuditPage>(`/api/v1/admin/audit${query ? `?${query}` : ''}`)
}
