import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import type { Plugin } from 'vite'

// 只在生产构建注入 CSP：开发服务器需要内联脚本和 WebSocket 才能做 React Fast Refresh。
// 渲染进程不发网络请求，图片来自自定义协议、blob 预览和 data 缩略图；
// 导出预览是 srcdoc iframe，会继承本策略，其内联样式需要 style-src 'unsafe-inline'。
const contentSecurityPolicy: Plugin = {
  name: 'content-security-policy',
  apply: 'build',
  transformIndexHtml: {
    order: 'post',
    handler(html) {
      return {
        html,
        tags: [{
          tag: 'meta',
          attrs: {
            'http-equiv': 'Content-Security-Policy',
            content: "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' ims-image: blob: data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
          },
          injectTo: 'head-prepend'
        }]
      }
    }
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: ['@ims/contracts', '@ims/local-service'] })],
    build: {
      rollupOptions: {
        input: {
          index: 'src/main/index.ts',
          'local-service-child': 'src/main/local-process/child-entry.ts'
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin({ exclude: ['@ims/contracts', '@ims/local-service'] })]
  },
  renderer: {
    plugins: [react(), contentSecurityPolicy]
  }
})
