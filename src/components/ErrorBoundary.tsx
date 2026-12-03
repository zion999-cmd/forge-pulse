import { Component, type ErrorInfo, type ReactNode } from 'react'

/**
 * P011 W3-R01 · 页面级错误边界
 *
 * 任一页面因数据/图表异常抛错时，展示明确的错误面板而不是白屏；
 * 用户可重试（重新渲染）或返回总览。正式数据源故障时页面仍可导航。
 */
export class PageErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[page] render failed（已隔离，不影响其他页面）', error, info.componentStack)
  }

  componentDidUpdate(previous: { resetKey?: string }): void {
    if (previous.resetKey !== this.props.resetKey && this.state.error !== null) {
      this.setState({ error: null })
    }
  }

  render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <div className="panel mx-auto mt-16 max-w-lg p-6 text-center">
          <div className="text-[15px] font-medium text-slate-200">页面渲染失败（已隔离）</div>
          <p className="mt-2 break-all text-[11.5px] text-muted">{String(this.state.error.message)}</p>
          <div className="mt-4 flex items-center justify-center gap-2">
            <button type="button" className="btn btn-primary h-8" onClick={() => this.setState({ error: null })}>
              重试
            </button>
            <a className="btn h-8" href="#/">
              返回设备总览
            </a>
          </div>
          <p className="mt-3 text-[10.5px] text-muted">正式数据源故障不会回退 Mock 数据；后端恢复后页面会自动重新接入。</p>
        </div>
      )
    }
    return this.props.children
  }
}
