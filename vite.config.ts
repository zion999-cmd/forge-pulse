import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    // ECharts 体积较大，单独提示阈值，避免与真实构建错误混淆
    chunkSizeWarningLimit: 1200,
  },
})
