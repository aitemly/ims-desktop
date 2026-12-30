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

/** 纯远端/无源变体的构建期静态依赖守卫：任何模块引用本地服务包、子进程或本地组合立即报错终止构建 */
const pureRemoteStaticGuard: Plugin = {
  name: 'pure-remote-static-import-guard',
  enforce: 'pre',
  resolveId(source) {
    if (
      source === '@ims/local-service' ||
      source.startsWith('@ims/local-service/') ||
      source.includes('packages/local-service') ||
      source.includes('local-process') ||
      source.includes('src/main/bootstrap')
    ) {
      throw new Error(`[pure-remote] 构建禁止静态依赖本地服务/子进程模块：${source}`)
    }
    return null
  }
}

function mainInputsForMode(mode: string): { inputs: Record<string, string>; hasLocalService: boolean } {
  if (mode === 'remote-only') {
    return { inputs: { index: 'src/main/entries/remote-only-main.ts' }, hasLocalService: false }
  }
  if (mode === 'no-source') {
    return { inputs: { index: 'src/main/entries/no-source-main.ts' }, hasLocalService: false }
  }
  if (mode === 'dual-source') {
    return {
      inputs: {
        index: 'src/main/entries/dual-source-main.ts',
        'local-service-child': 'src/main/local-process/child-entry.ts'
      },
      hasLocalService: true
    }
  }
  // 默认（production / development / standard）为标准入口
  return {
    inputs: {
      index: 'src/main/index.ts',
      'local-service-child': 'src/main/local-process/child-entry.ts'
    },
    hasLocalService: true
  }
}

export default defineConfig(({ mode }) => {
  const mainPlan = mainInputsForMode(mode)
  const mainPlugins = [
    externalizeDepsPlugin({
      exclude: mainPlan.hasLocalService ? ['@ims/adapter', '@ims/contracts', '@ims/excel-import', '@ims/local-service'] : ['@ims/adapter', '@ims/contracts', '@ims/excel-import']
    })
  ]
  if (!mainPlan.hasLocalService) mainPlugins.unshift(pureRemoteStaticGuard)

  return {
    main: {
      plugins: mainPlugins,
      build: {
        rollupOptions: {
          input: mainPlan.inputs
        }
      }
    },
    preload: {
      plugins: [externalizeDepsPlugin({ exclude: ['@ims/contracts'] })]
    },
    renderer: {
      plugins: [react(), contentSecurityPolicy]
    }
  }
})
