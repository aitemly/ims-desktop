import { createServer } from 'vite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const TEST_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/**
 * 公共 Vite SSR 测试服务器工厂：统一关闭 HMR/WS/watch、固定 appType=custom 与仓库根目录。
 * 各测试只需传入覆盖项（如自定义 electron 桩 plugin、ssr.noExternal 或 root 路径），不再重复搭建样板配置。
 */
export async function createTestViteServer(overrides = {}) {
  const { server: serverOverrides, optimizeDeps: optimizeOverrides, ssr, plugins, ...rest } = overrides
  return createServer({
    root: TEST_REPO_ROOT,
    configFile: false,
    ...rest,
    server: {
      middlewareMode: true,
      hmr: false,
      ws: false,
      watch: null,
      ...(serverOverrides ?? {})
    },
    optimizeDeps: {
      noDiscovery: true,
      include: [],
      ...(optimizeOverrides ?? {})
    },
    appType: 'custom',
    ...(ssr !== undefined ? { ssr } : {}),
    ...(plugins !== undefined ? { plugins } : {})
  })
}
