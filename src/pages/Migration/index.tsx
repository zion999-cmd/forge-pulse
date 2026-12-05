/**
 * P012 / W2-1 · 旧 Dashboard 迁移说明（静态映射，不含业务数据）
 */
import { Link } from 'react-router-dom'
import { LEGACY_ROUTES, WORKSPACES } from '../../app/workspaces'
import { Badge, Panel } from '../../components/ui'

export function MigrationPage() {
  return (
    <div className="grid gap-3">
      <Panel
        title="旧 Dashboard 迁移"
        right={
          <div className="flex items-center gap-1.5">
            <Badge tone="ok">渐进替换</Badge>
            <Badge tone="muted">旧路由保留</Badge>
          </div>
        }
      >
        <div className="text-[11.5px] text-muted">
          迁移原则：不推倒重来。旧页面在迁移期**继续可用**，新工作区按其信息架构逐步接管；旧页面不再新增功能，只修缺陷。
        </div>
        <table className="mt-2 w-full text-[12px]">
          <thead>
            <tr className="text-muted">
              <th className="px-2 py-1 text-left">旧路由（当前可用）</th>
              <th className="px-2 py-1 text-left">新位置</th>
            </tr>
          </thead>
          <tbody>
            {LEGACY_ROUTES.map((route) => (
              <tr key={route.to} className="border-t border-edge/60">
                <td className="mono px-2 py-1">
                  <Link className="hover:underline" to={route.to}>
                    {route.to}
                  </Link>
                  <span className="ml-2 text-[10.5px] text-muted">{route.label}</span>
                </td>
                <td className="mono px-2 py-1">
                  <Link className="text-accent-soft hover:underline" to={route.replacedBy}>
                    {route.replacedBy}
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="mt-3 text-[11px] text-muted">当前七个工作区：</div>
        <ul className="mt-1 grid gap-1 text-[11.5px] text-slate-300 md:grid-cols-2">
          {WORKSPACES.map((workspace) => (
            <li key={workspace.key} className="flex items-center gap-2">
              <Badge tone={workspace.status === 'live' ? 'ok' : 'warn'}>{workspace.status === 'live' ? '已上线' : '规划中'}</Badge>
              <Link className="hover:underline" to={workspace.to}>
                {workspace.label}
              </Link>
              <span className="mono text-[10px] text-muted">{workspace.to}</span>
            </li>
          ))}
        </ul>
      </Panel>
    </div>
  )
}
