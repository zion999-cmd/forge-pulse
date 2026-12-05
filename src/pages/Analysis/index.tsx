/** P012 / W2-1 · 「工艺与分析」工作区（复用既有历史查询 + 正式 OEE 面板） */
import { HistoryPage } from '../History'

export function AnalysisPage() {
  return (
    <div className="grid gap-3">
      <HistoryPage />
    </div>
  )
}
