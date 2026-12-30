import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { createServer } from 'vite'

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))

/**
 * Vite SSR + Electron 替身加载器（供纯 Node 测试与夹具脚本复用）。
 * 说明：这是进程内替身，仅替代 Electron 外壳；数据库、迁移、业务与文件均使用真实实现。
 */
export async function createNodeSsrHarness({ getUserData }) {
  const env = {
    handlers: new Map(),
    protocolHandlers: new Map(),
    exposed: new Map(),
    windows: [],
    getUserData,
    getSender: () => ({
      id: 1,
      isDestroyed: () => false,
      send: () => {},
      once: () => {},
      removeListener: () => {}
    })
  }
  globalThis.__imsNodeSsrEnv = env

  const server = await createServer({
    root: repoRoot,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'ims-baseline-electron-double',
      enforce: 'pre',
      resolveId(id) {
        return id === 'electron' ? '\0ims-baseline-electron-double' : null
      },
      load(id) {
        if (id !== '\0ims-baseline-electron-double') return null
        return `
          const env = globalThis.__imsNodeSsrEnv
          export const app = {
            getPath: () => env.getUserData(),
            getVersion: () => '0.10.1-test',
            isPackaged: false
          }
          export const ipcMain = {
            handle: (name, handler) => env.handlers.set(name, handler),
            removeHandler: (name) => env.handlers.delete(name)
          }
          export const ipcRenderer = {
            invoke: (name, ...args) => env.handlers.get(name)(env.getSender(), ...args),
            on: () => {},
            removeListener: () => {}
          }
          export const contextBridge = { exposeInMainWorld: (name, value) => env.exposed.set(name, value) }
          export const net = {
            fetch: async (url) => {
              const { fileURLToPath } = await import('node:url')
              try {
                const bytes = await import('node:fs/promises').then((fs) => fs.readFile(fileURLToPath(url)))
                return new Response(bytes, { status: 200 })
              } catch {
                return new Response(null, { status: 404 })
              }
            }
          }
          export const protocol = {
            handle: (scheme, handler) => env.protocolHandlers.set(scheme, handler),
            registerSchemesAsPrivileged: () => {}
          }
          export const BrowserWindow = {
            getAllWindows: () => env.windows.filter((window) => !window.isDestroyed()),
            fromWebContents: () => null
          }
          export const dialog = {
            showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
            showSaveDialog: async () => ({ canceled: true })
          }
          export const nativeImage = {
            createFromBuffer: () => ({ isEmpty: () => false }),
            createFromBitmap: () => ({ toPNG: () => new Uint8Array() })
          }
          export const safeStorage = {
            isEncryptionAvailable: () => false,
            encryptString: (value) => Buffer.from(value),
            decryptString: (value) => value.toString()
          }
        `
      }
    }]
  })

  return {
    env,
    server,
    load: (path) => server.ssrLoadModule(path),
    close: async () => {
      await server.close()
      delete globalThis.__imsNodeSsrEnv
    }
  }
}
