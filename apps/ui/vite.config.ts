import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 浏览器独立开发与构建入口（生产构建不注入桌面 CSP connect-src 'none'，桌面 CSP 留在 electron.vite.config.ts）。
// 该入口只加载内存 Mock，不读取任何本机凭据或用户数据目录。
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false
  },
  server: {
    host: '127.0.0.1',
    port: 5180,
    strictPort: true
  },
  preview: {
    host: '127.0.0.1',
    port: 5181,
    strictPort: true
  }
})
