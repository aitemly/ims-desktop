import { app, BrowserWindow } from 'electron'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createElectronLocalProcessTransportFactory } from './local-process/electron-transport'
import { createLocalServiceRpcRuntime, type CreateLocalServiceRpcRuntimeOptions } from './local-process/runtime'
import { createImportImageInspector } from './local-import-inspector'
import { MIGRATION_CHANNELS } from './ipc/channels'
import { MigrationService } from './migration/service'
import { composeDesktop, type DesktopOptions } from './composition'

export interface BootstrapMainServicesOptions extends DesktopOptions {
  readonly enableLocalService?: boolean
  readonly localServiceProcess?: Omit<CreateLocalServiceRpcRuntimeOptions, 'dataDir' | 'defaultEntryPath' | 'inspectorFactory' | 'createElectronTransport'>
}

function resolveChildEntryPath(): string {
  const candidates: string[] = []
  if (typeof __dirname !== 'undefined' && __dirname) candidates.push(join(__dirname, 'local-service-child.js'))
  candidates.push(
    resolve(process.cwd(), 'out/main/local-service-child.js'),
    resolve(app.getAppPath(), 'out/main/local-service-child.js'),
    resolve(app.getAppPath(), '../out/main/local-service-child.js')
  )
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  return candidates[0]
}

export async function bootstrapMainServices(options: BootstrapMainServicesOptions) {
  const enableLocalService = options.enableLocalService ?? true
  // 生产本地业务只运行在独立 Utility Process 子进程中；纯远端装配不启动本地子进程，主进程也不持有业务库连接
  const localRpc = enableLocalService
    ? createLocalServiceRpcRuntime({
        dataDir: resolve(options.userDataDir),
        defaultEntryPath: resolveChildEntryPath(),
        inspectorFactory: createImportImageInspector,
        createElectronTransport: (entryPath, testHooks) => createElectronLocalProcessTransportFactory({ entryPath, enableTestHooks: testHooks }),
        ...(options.localServiceProcess ?? {})
      })
    : null
  const composition = await composeDesktop(options, localRpc && {
    ...localRpc,
    createMigration: (manager, remote, getTargetKey) => new MigrationService({
      local: localRpc.migration,
      isSwitching: () => manager.getState().transitioning,
      getActiveSource: () => manager.getState().active,
      getTargetKey,
      getRemoteClient: async () => {
        const state = await remote.getState()
        return state.status === 'authenticated' ? remote.authenticatedClient() : null
      }
    }, (state) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send(MIGRATION_CHANNELS.changed, state)
        }
      }
    })
  })
  const { dataSourceManager } = composition
  // 启动本地子进程并完成握手：启动失败只把本地标记为失败，不影响应用锁/设置/远端启动
  if (localRpc) await localRpc.start()

  if (localRpc) {
    localRpc.onStatusChange((status, prev) => {
      const becameFailed = (status.state === 'crashed' || status.state === 'failed') && prev?.state !== status.state
      const recoveredReady = status.state === 'ready' && prev?.state !== 'ready' && (prev?.state === 'starting' || prev?.state === 'crashed')
      if (becameFailed || recoveredReady) dataSourceManager.notifyStateChanged()
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send(localRpc.statusChannel, status)
        }
      }
    })
  }

  return { ...composition, localServiceProcess: localRpc?.client ?? null }
}
