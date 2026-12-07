/** 未知路由必须显式提示，不得静默冒充正常业务页面 */
import { Link } from 'react-router-dom'
import { Empty, Panel } from '../../components/ui'

export function NotFoundPage() {
  return (
    <Panel title="页面不存在">
      <Empty>
        当前路径不在七工作区内，也不是受支持的旧入口。
        <div className="mt-2 text-[11.5px] text-muted">
          可用入口：<Link className="text-accent-soft hover:underline" to="/overview">/overview</Link>
          {' · '}
          <Link className="text-accent-soft hover:underline" to="/equipment">/equipment</Link>
          {' · '}
          <Link className="text-accent-soft hover:underline" to="/copilot">/copilot</Link>
        </div>
      </Empty>
    </Panel>
  )
}
