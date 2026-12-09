/** P014 管理后台首期：用户与权限管理 + 管理审计查询（同一 Shell、同一 Cookie 会话） */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { PageHeader } from '../../components/ui'
import { useAuthz } from '../../auth/useAuthz'
import {
  createAdminUser,
  disableAdminUser,
  grantAdminRole,
  listAdminUsers,
  queryAdminAudit,
  resetAdminPassword,
  revokeAdminRole,
  type AdminAuditPage,
  type AdminUserRow,
} from '../../services/adminApi'

// 管理角色（admin/auditor）只能通过受控初始化（deploy/scripts/seed-admin.ts）建立，
// 管理 API 一律返回 ADMIN_GRANT_RESERVED，因此这里不提供选项。
const ROLES = ['reader', 'recorder', 'confirmer', 'approver'] as const
const SCOPES = ['EQUIPMENT', 'PLANT'] as const

export function AdminPage() {
  const authz = useAuthz()
  const canManageUsers = authz.can('admin.user.manage')
  const canManageGrants = authz.can('admin.grant.manage')
  const canReadAudit = authz.can('admin.audit.read')

  const [users, setUsers] = useState<AdminUserRow[]>([])
  const [usersState, setUsersState] = useState<'loading' | 'ok' | 'forbidden' | 'error'>('loading')
  const [usersError, setUsersError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  const [newSubject, setNewSubject] = useState('')
  const [newDisplayName, setNewDisplayName] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [grantRole, setGrantRole] = useState<string>('reader')
  const [grantScopeKind, setGrantScopeKind] = useState<string>('EQUIPMENT')
  const [grantScopeId, setGrantScopeId] = useState('')
  const [resetTarget, setResetTarget] = useState<string>('')
  const [resetPassword, setResetPassword] = useState('')

  const [audit, setAudit] = useState<AdminAuditPage | null>(null)
  const [auditState, setAuditState] = useState<'idle' | 'loading' | 'ok' | 'forbidden' | 'error'>('idle')
  const [auditFilter, setAuditFilter] = useState({ subject: '', operation: '', equipmentId: '', result: '' as '' | 'success' | 'failure' })
  const [auditOffset, setAuditOffset] = useState(0)
  const AUDIT_PAGE = 20

  const loadUsers = useCallback(async () => {
    setUsersState('loading')
    const result = await listAdminUsers()
    if (result.ok) {
      setUsers(result.data ?? [])
      setUsersState('ok')
      setUsersError(null)
    } else {
      setUsersState(result.status === 403 ? 'forbidden' : 'error')
      setUsersError(result.error?.message ?? `HTTP ${result.status}`)
    }
  }, [])

  const loadAudit = useCallback(
    async (offset: number) => {
      if (!canReadAudit) return
      setAuditState('loading')
      const result = await queryAdminAudit({
        ...(auditFilter.subject ? { subject: auditFilter.subject } : {}),
        ...(auditFilter.operation ? { operation: auditFilter.operation } : {}),
        ...(auditFilter.equipmentId ? { equipmentId: auditFilter.equipmentId } : {}),
        ...(auditFilter.result ? { result: auditFilter.result } : {}),
        limit: AUDIT_PAGE,
        offset,
      })
      if (result.ok) {
        setAudit(result.data ?? null)
        setAuditState('ok')
      } else {
        setAuditState(result.status === 403 ? 'forbidden' : 'error')
      }
    },
    [auditFilter, canReadAudit],
  )

  useEffect(() => {
    void loadUsers()
  }, [loadUsers])

  useEffect(() => {
    if (canReadAudit) void loadAudit(0)
  }, [canReadAudit, loadAudit])

  const selectedUser = useMemo(() => users.find((user) => user.subject === selected) ?? null, [users, selected])

  const run = async (action: () => Promise<{ ok: boolean; status: number; error?: { message?: string } | null }>, success: string) => {
    setBusy(true)
    setNotice(null)
    try {
      const result = await action()
      if (result.ok) {
        setNotice({ kind: 'ok', text: success })
        await loadUsers()
        if (canReadAudit) await loadAudit(auditOffset)
      } else {
        setNotice({ kind: 'error', text: result.error?.message ?? `操作被拒绝（HTTP ${result.status}）` })
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page">
      <PageHeader title="系统管理" />
      <p className="muted">
        管理权限独立于业务角色（配置审批者不自动成为管理员）。所有管理动作由服务端独立鉴权，并写入审计。
      </p>
      {notice ? (
        <div className={`notice notice-${notice.kind}`} data-testid="admin-notice">
          {notice.text}
        </div>
      ) : null}

      <section className="panel" data-testid="admin-users">
        <h2>用户与权限</h2>
        {usersState === 'loading' ? <p className="muted">加载中…</p> : null}
        {usersState === 'forbidden' ? (
          <p className="muted" data-testid="admin-users-forbidden">
            权限不足（403）：当前账号没有用户管理权限。
          </p>
        ) : null}
        {usersState === 'error' ? (
          <p className="muted" data-testid="admin-users-error">
            无法读取用户列表：{usersError}
          </p>
        ) : null}
        {usersState === 'ok' && users.length === 0 ? <p className="muted">暂无用户（空列表）。</p> : null}
        {usersState === 'ok' && users.length > 0 ? (
          <div className="table-scroll">
          <table className="table" data-testid="admin-user-table">
            <thead>
              <tr>
                <th>主体</th>
                <th>显示名</th>
                <th>状态</th>
                <th>授权</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {users.map((user) => (
                <tr key={user.subject} data-testid={`admin-user-row-${user.subject}`}>
                  <td className="mono">{user.subject}</td>
                  <td>{user.displayName}</td>
                  <td>{user.status === 'ACTIVE' ? '启用' : '已停用'}</td>
                  <td>
                    {user.grants.length === 0
                      ? '—'
                      : user.grants.map((grant) => `${grant.role}@${grant.scopeId}`).join('、')}
                  </td>
                  <td>
                    <button type="button" className="button button-small" onClick={() => setSelected(user.subject)}>
                      选择
                    </button>
                    <button
                      type="button"
                      className="button button-small"
                      disabled={!canManageUsers || busy || user.status !== 'ACTIVE'}
                      title={canManageUsers ? '' : '权限不足'}
                      onClick={() => void run(() => disableAdminUser(user.subject), `已停用 ${user.subject}`)}
                    >
                      停用
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        ) : null}

        <div className="admin-forms">
          <div className="admin-form" data-testid="admin-create-form">
            <h3>新建用户</h3>
            <label>
              主体
              <input value={newSubject} placeholder="acct:new-user" onChange={(event) => setNewSubject(event.target.value)} />
            </label>
            <label>
              显示名
              <input value={newDisplayName} onChange={(event) => setNewDisplayName(event.target.value)} />
            </label>
            <button
              type="button"
              className="button"
              disabled={!canManageUsers || busy || newSubject.trim().length === 0}
              onClick={() =>
                void run(
                  () => createAdminUser({ subject: newSubject.trim(), ...(newDisplayName ? { displayName: newDisplayName } : {}) }),
                  `已创建 ${newSubject.trim()}`,
                )
              }
            >
              创建
            </button>
            <p className="muted small">口令由「重置口令」单独发放（独立审计）。</p>
            <p className="muted small" data-testid="admin-roles-note">
              系统管理角色（admin / auditor）只能通过受控初始化脚本建立，不能在页面委派。
            </p>
          </div>

          <div className="admin-form" data-testid="admin-grant-form">
            <h3>授权{selectedUser ? `：${selectedUser.subject}` : '（先选择用户）'}</h3>
            <label>
              角色
              <select value={grantRole} onChange={(event) => setGrantRole(event.target.value)}>
                {ROLES.map((role) => (
                  <option key={role} value={role}>
                    {role}
                  </option>
                ))}
              </select>
            </label>
            <label>
              作用域
              <select value={grantScopeKind} onChange={(event) => setGrantScopeKind(event.target.value)}>
                {SCOPES.map((scope) => (
                  <option key={scope} value={scope}>
                    {scope}
                  </option>
                ))}
              </select>
            </label>
            <label>
              范围 ID
              <input
                value={grantScopeId}
                placeholder={grantScopeKind === 'PLANT' ? 'PLANT' : 'press01'}
                onChange={(event) => setGrantScopeId(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="button"
              disabled={!canManageGrants || busy || !selectedUser || grantScopeId.trim().length === 0}
              onClick={() =>
                selectedUser &&
                void run(
                  () => grantAdminRole(selectedUser.subject, { role: grantRole, scopeKind: grantScopeKind, scopeId: grantScopeId.trim() }),
                  `已授予 ${selectedUser.subject} ${grantRole}@${grantScopeId.trim()}`,
                )
              }
            >
              授予
            </button>
            {selectedUser && selectedUser.grants.length > 0 ? (
              <ul className="admin-grants">
                {selectedUser.grants.map((grant) => (
                  <li key={grant.grantId}>
                    <span className="mono">
                      {grant.role}@{grant.scopeKind}:{grant.scopeId}
                    </span>
                    <button
                      type="button"
                      className="button button-small"
                      disabled={!canManageGrants || busy}
                      onClick={() => void run(() => revokeAdminRole(selectedUser.subject, grant.grantId), `已撤销 ${grant.grantId}`)}
                    >
                      撤销
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          <div className="admin-form" data-testid="admin-reset-form">
            <h3>重置口令</h3>
            <label>
              用户
              <input value={resetTarget} placeholder="acct:someone" onChange={(event) => setResetTarget(event.target.value)} />
            </label>
            <label>
              新口令
              <input type="password" value={resetPassword} onChange={(event) => setResetPassword(event.target.value)} />
            </label>
            <button
              type="button"
              className="button"
              disabled={!canManageUsers || busy || resetTarget.trim().length === 0 || resetPassword.length < 12}
              onClick={() =>
                void run(
                  () => resetAdminPassword(resetTarget.trim(), resetPassword),
                  `已重置 ${resetTarget.trim()} 的口令（旧会话已失效）`,
                )
              }
            >
              重置
            </button>
            <p className="muted small">口令不会回显；12 位以上。停用账号不可重置。</p>
          </div>
        </div>
      </section>

      <section className="panel" data-testid="admin-audit">
        <h2>管理审计</h2>
        {!canReadAudit ? <p className="muted">权限不足：当前账号没有审计读取权限。</p> : null}
        {canReadAudit ? (
          <>
            <div className="admin-filters">
              <label>
                操作主体
                <input value={auditFilter.subject} placeholder="acct:..." onChange={(event) => setAuditFilter({ ...auditFilter, subject: event.target.value })} />
              </label>
              <label>
                操作类型
                <input value={auditFilter.operation} placeholder="admin.user.create" onChange={(event) => setAuditFilter({ ...auditFilter, operation: event.target.value })} />
              </label>
              <label>
                设备
                <input value={auditFilter.equipmentId} placeholder="press01" onChange={(event) => setAuditFilter({ ...auditFilter, equipmentId: event.target.value })} />
              </label>
              <label>
                结果
                <select
                  value={auditFilter.result}
                  onChange={(event) => setAuditFilter({ ...auditFilter, result: event.target.value as '' | 'success' | 'failure' })}
                >
                  <option value="">全部</option>
                  <option value="success">成功</option>
                  <option value="failure">拒绝/失败</option>
                </select>
              </label>
              <button
                type="button"
                className="button"
                onClick={() => {
                  setAuditOffset(0)
                  void loadAudit(0)
                }}
              >
                查询
              </button>
            </div>
            {auditState === 'loading' ? <p className="muted">查询中…</p> : null}
            {auditState === 'forbidden' ? (
              <p className="muted" data-testid="admin-audit-forbidden">
                权限不足（403）：服务端拒绝访问审计。
              </p>
            ) : null}
            {auditState === 'ok' && audit && audit.rows.length === 0 ? <p className="muted">没有符合条件的记录。</p> : null}
            {auditState === 'ok' && audit && audit.rows.length > 0 ? (
              <>
                <div className="table-scroll">
                <table className="table" data-testid="admin-audit-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>操作</th>
                      <th>主体</th>
                      <th>目标</th>
                      <th>结果</th>
                    </tr>
                  </thead>
                  <tbody>
                    {audit.rows.map((row) => (
                      <tr key={row.auditId}>
                        <td className="mono">{new Date(row.atMs).toLocaleString()}</td>
                        <td className="mono">{row.operation}</td>
                        <td className="mono">{row.actor}</td>
                        <td className="mono">
                          {row.targetKind}:{row.targetId}
                        </td>
                        <td>{row.result === 'success' ? '成功' : `失败${row.errorCode ? `（${row.errorCode}）` : ''}`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
                <div className="admin-pager">
                  <button
                    type="button"
                    className="button button-small"
                    disabled={auditOffset === 0}
                    onClick={() => {
                      const next = Math.max(0, auditOffset - AUDIT_PAGE)
                      setAuditOffset(next)
                      void loadAudit(next)
                    }}
                  >
                    上一页
                  </button>
                  <span className="muted small">
                    第 {auditOffset + 1}–{Math.min(auditOffset + AUDIT_PAGE, audit.total)} 条 / 共 {audit.total} 条
                  </span>
                  <button
                    type="button"
                    className="button button-small"
                    disabled={auditOffset + AUDIT_PAGE >= audit.total}
                    onClick={() => {
                      const next = auditOffset + AUDIT_PAGE
                      setAuditOffset(next)
                      void loadAudit(next)
                    }}
                  >
                    下一页
                  </button>
                </div>
              </>
            ) : null}
          </>
        ) : null}
      </section>
    </div>
  )
}
