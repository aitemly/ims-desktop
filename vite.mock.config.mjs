import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 兼容旧 mock.html 的 Vite 入口；推荐直接使用 `pnpm dev:ui` / `pnpm build:ui`。
export default defineConfig({
  plugins: [react()],
  root: fileURLToPath(new URL('.', import.meta.url)),
  server: { port: 5199, strictPort: true },
  build: {
    rollupOptions: {
      input: { mock: fileURLToPath(new URL('./mock.html', import.meta.url)) }
    }
  },
  resolve: {
    alias: {
      '@renderer': fileURLToPath(new URL('./apps/ui/src', import.meta.url))
    }
  }
})
