/**
 * 平台登录页
 *
 * 只做凭据收集与反馈：认证判定全部由后端完成；不在此推断角色/权限，
 * 也不把密码或会话 Token 写入任何浏览器存储。
 */
import { useState, type FormEvent } from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { useSession } from '../../auth/SessionContext'
import { dbLabel, useRuntimeInfo } from '../../app/runtimeInfo'

interface LoginState {
  busy: boolean
  error: string | null
}

export function LoginPage() {
  const session = useSession()
  const navigate = useNavigate()
  const location = useLocation()
  const [subject, setSubject] = useState('')
  const [password, setPassword] = useState('')
  const [state, setState] = useState<LoginState>({ busy: false, error: null })
  const runtime = useRuntimeInfo()

  const target = (location.state as { from?: string } | null)?.from ?? '/overview'
  if (session.status === 'authenticated') return <Navigate to={target} replace />

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (state.busy) return
    setState({ busy: true, error: null })
    const result = await session.login(subject.trim(), password)
    if (result.ok) {
      setPassword('')
      navigate(target, { replace: true })
      return
    }
    setState({ busy: false, error: result.message ?? '登录失败' })
  }

  return (
    <div className="login-page" data-testid="login-page">
      <form className="login-card" onSubmit={onSubmit} aria-label="平台登录">
        <div className="login-brand">
          <span className="login-brand-mark" aria-hidden="true">FP</span>
          <span className="login-brand-text">
            <span className="login-brand-name">FORGEPULSE</span>
            <span className="login-brand-sub">设备 OEE 采集与运营分析</span>
          </span>
        </div>
        <h1>平台登录</h1>
        <p className="muted">使用平台账号进入七工作区。凭据仅提交到后端，不以任何形式保存在浏览器存储中。</p>
        {/* 账号存在**数据库里**：本地 SQLite 与 PostgreSQL 的账号互不通用，这里如实标出当前数据源 */}
        <p className="muted" data-testid="login-data-source" style={{ marginTop: -6 }}>
          {dbLabel(runtime)}
          {runtime.dbKind === 'SQLite' ? '（本地开发库：只有该库中初始化过的账号可登录）' : '（正式库：使用该库中的账号）'}
        </p>
        <label>
          平台账号
          <input
            data-testid="login-subject"
            name="subject"
            autoComplete="username"
            value={subject}
            onChange={(event) => setSubject(event.target.value)}
            required
          />
        </label>
        <label>
          密码
          <input
            data-testid="login-password"
            name="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
        </label>
        {state.error !== null ? (
          <div className="login-error" role="alert" data-testid="login-error">
            {state.error}
          </div>
        ) : null}
        {session.status === 'disabled' ? (
          <div className="login-error" role="status" data-testid="login-disabled">
            服务端未启用 Cookie 认证（{session.errorMessage ?? 'AUTH_COOKIE_DISABLED'}）。请使用旧 Bearer 入口或联系管理员。
          </div>
        ) : null}
        <button type="submit" disabled={state.busy} data-testid="login-submit">
          {state.busy ? '登录中…' : '登录'}
        </button>
      </form>
    </div>
  )
}
