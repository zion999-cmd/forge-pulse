import { Navigate, Route, Routes } from 'react-router-dom'
import { AppShell } from '../components/AppShell'
import { OverviewPage } from '../pages/Overview'
import { PressDetailPage } from '../pages/PressDetail'
import { WelderDetailPage } from '../pages/WelderDetail'
import { HistoryPage } from '../pages/History'
import { DiagnosticsPage } from '../pages/Diagnostics'
import { ConfigWorkbenchPage } from '../pages/ConfigWorkbench'

export default function App() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route path="/" element={<OverviewPage />} />
        <Route path="/press/:id" element={<PressDetailPage />} />
        <Route path="/welder/:id" element={<WelderDetailPage />} />
        <Route path="/history" element={<HistoryPage />} />
        <Route path="/diagnostics" element={<DiagnosticsPage />} />
        <Route path="/config" element={<ConfigWorkbenchPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  )
}
