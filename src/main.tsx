import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import './styles/index.css'
import App from './app/App'
import { SessionProvider } from './auth/SessionContext'
import { loadRuntimeApiBase } from './services/apiBase'

// 先读运行时 API 地址再挂载，避免首个请求打到构建期的旧端口
await loadRuntimeApiBase()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <HashRouter>
      <SessionProvider>
        <App />
      </SessionProvider>
    </HashRouter>
  </StrictMode>,
)
