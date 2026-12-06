import { Navigate, Route, Routes } from 'react-router-dom'
import { AppShell } from '../components/AppShell'
import { OverviewPage } from '../pages/Overview'
import { OeeBoardPage } from '../pages/OeeBoard'
import { PressDetailPage } from '../pages/PressDetail'
import { WelderDetailPage } from '../pages/WelderDetail'
import { HistoryPage } from '../pages/History'
import { DiagnosticsPage } from '../pages/Diagnostics'
import { ConfigWorkbenchPage } from '../pages/ConfigWorkbench'
import { EquipmentDetailRoute, EquipmentPage } from '../pages/Equipment'
import { AnalysisPage } from '../pages/Analysis'
import { ProductionPage } from '../pages/Production'
import { GovernancePage } from '../pages/Governance'
import { CopilotPage } from '../pages/Copilot'
import { IntegrationsPage } from '../pages/Integrations'
import { MigrationPage } from '../pages/Migration'
import { NotFoundPage } from '../pages/NotFound'
import { LoginPage } from '../pages/Login'
import { RequireSession } from '../auth/RequireSession'

/**
 * P012 / W2-1 · 路由表：七工作区 + 迁移说明 + **旧路由兼容**
 *
 * 旧路由（/press/:id、/welder/:id、/history、/diagnostics、/config）在迁移期保持可用，
 * 不做破坏性重定向；新工作区逐步接管（映射见 src/app/workspaces.ts LEGACY_ROUTES）。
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
        <Route path="/migration" element={<MigrationPage />} />

        {/* 旧 Dashboard 路由（迁移期兼容，保持原行为） */}
        <Route path="/press/:id" element={<PressDetailPage />} />
        <Route path="/welder/:id" element={<WelderDetailPage />} />
        <Route path="/history" element={<HistoryPage />} />
        <Route path="/diagnostics" element={<DiagnosticsPage />} />
        <Route path="/config" element={<ConfigWorkbenchPage />} />

        {/* 未知路由：显式 404 页面（不静默冒充业务页面） */}
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  )
}
