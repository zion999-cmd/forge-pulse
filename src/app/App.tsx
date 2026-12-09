import { Navigate, Route, Routes } from 'react-router-dom'
import { AppShell } from '../components/AppShell'
import { OverviewPage } from '../pages/Overview'
import { OeeBoardPage } from '../pages/OeeBoard'
import { EquipmentDetailRoute, EquipmentPage } from '../pages/Equipment'
import { AnalysisPage } from '../pages/Analysis'
import { ProductionPage } from '../pages/Production'
import { GovernancePage } from '../pages/Governance'
import { CopilotPage } from '../pages/Copilot'
import { AdminPage } from '../pages/Admin'
import { IntegrationsPage } from '../pages/Integrations'
import { NotFoundPage } from '../pages/NotFound'
import { LoginPage } from '../pages/Login'
import { RequireSession } from '../auth/RequireSession'

/**
 * 路由表：**七工作区 + 设备详情**（唯一一套正式 UI）。
 *
 * 旧 Dashboard 路由与迁移说明页已随旧版页面一并移除；原有能力全部由正式工作区
 * （`/equipment/diagnostics` 等）提供，不再保留第二套页面。
 */
export default function App() {
  return (
    <Routes>
      {/* 登录页不在 AppShell 内（未认证也必须可访问） */}
      <Route path="/login" element={<LoginPage />} />
      <Route element={<RequireSession><AppShell /></RequireSession>}>
        {/* 七工作区 */}
        <Route path="/overview" element={<OverviewPage />} />
        <Route path="/oee" element={<OeeBoardPage />} />
        {/* 根路由兼容：重定向到正式入口（保留旧书签/旧链接可用） */}
        <Route path="/" element={<Navigate to="/overview" replace />} />
        <Route path="/equipment" element={<EquipmentPage />} />
        <Route path="/equipment/:id" element={<EquipmentDetailRoute />} />
        <Route path="/analysis" element={<AnalysisPage />} />
        <Route path="/production" element={<ProductionPage />} />
        <Route path="/governance" element={<GovernancePage />} />
        <Route path="/integrations" element={<IntegrationsPage />} />
        <Route path="/copilot" element={<CopilotPage />} />
        <Route path="/admin" element={<AdminPage />} />

        {/* 未知路由：显式 404 页面（不静默冒充业务页面） */}
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  )
}
