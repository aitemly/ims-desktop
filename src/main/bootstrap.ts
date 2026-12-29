import { app, BrowserWindow, net, shell } from 'electron'
import { existsSync } from 'node:fs'
import { bootstrapApplicationStorage, type AppStorageHandle } from './app-storage/bootstrap'
import { AuthService, registerAuthHandlers } from './auth'
import { registerSettingsHandlers, SettingsService } from './settings'
import { readSettings } from './settings/store'
import { join, resolve } from 'node:path'
import { createElectronLocalProcessTransportFactory } from './local-process/electron-transport'
import { createLocalServiceRpcRuntime, type LocalServiceRpcRuntime } from './local-process/runtime'
import type { LocalRpcOperationName } from '@ims/local-service/rpc-protocol'
import { UpdateService } from './update/service'
import { registerUpdateHandlers } from './update/ipc'
import { handleGoodsImageProtocol, type GoodsImageProtocolOptions } from './image-protocol'
import { createRemoteSessionGoodsBackend } from './adapter-remote/session-backend'
import type { DataSource } from '@ims/contracts'
import { registerGoodsHandlers } from './goods'
import { DataSourceManager } from './data-source/manager'
import { createWindowPrecheckBroker, registerDataSourceHandlers } from './data-source/ipc'
import { DataSourceError } from './data-source/errors'
import type { GoodsDataAccess } from './data-access/types'
import { registerGoodsTransferHandlers, type ExportImageLoader } from './goods-transfer'
import { createImportImageInspector } from './local-import-inspector'
import { createRemoteConnectionConfigStore } from './remote/config-store'
import { createElectronRemoteSessionStore } from './remote/electron-session-store'
import { RemoteImageResolver, parseRemoteImageId } from './remote/image-resolver'
import { registerRemoteHandlers } from './remote/ipc'
import { RemoteConnectionService } from './remote/service'
import { MigrationService } from './migration/service'
import { MIGRATION_CHANNELS as MC } from './ipc/channels'
import { protectedHandle } from './auth-guard'
import type { MigrationResult, MigrationState } from '@ims/contracts'

export interface BootstrapMainServicesOptions {
  readonly userDataDir: string
  /** 是否启用本地货品服务；false 为纯远端装配：不创建 ims-local.db 或图片目录，不注入本地后端 */
  readonly enableLocalService?: boolean
  /** 内部装配可注入的远端数据访问；正式版默认仍不注入（保持产品开关现状） */
  readonly remoteGoodsBackend?: GoodsDataAccess
  /** 内部构建/验证开关：自动创建按会话绑定的 Remote Adapter 后端（生产默认 false） */
  readonly enableRemoteDataBackend?: boolean
  /** 未持久化选择时的显式初始策略（可传 null 表示显式无选择启动） */
  readonly defaultSource?: DataSource | null
  /** 测试或外部替换 electron-updater 实例 */
  readonly updater: ConstructorParameters<typeof UpdateService>[0]['updater']
  /** 自定义协议注册（默认调用全局 protocol.handle） */
  readonly registerProtocol?: (handlerOptions: GoodsImageProtocolOptions) => void
  readonly appVersion: string
  readonly isPackaged: boolean
  readonly feedUrlOverride?: string | null
  readonly beforeInstall?: () => void | Promise<void>
  /** 本地服务 Utility Process 装配参数（路径由主进程可信解析；测试可注入自定义超时与传输覆盖） */
  readonly localServiceProcess?: {
    readonly entryPath?: string
    readonly transportFactory?: import('./local-process/rpc-client').LocalProcessTransportFactory
    readonly timeoutsMs?: Partial<Record<LocalRpcOperationName, number>>
    readonly startTimeoutMs?: number
    readonly shutdownTimeoutMs?: number
    readonly shutdownKillWaitMs?: number
    readonly enableTestHooks?: boolean
    readonly autoRestart?: boolean
    readonly maxAutoRestartsInWindow?: number
  }
}

export interface MainServicesComposition {
  readonly appStorage: AppStorageHandle
  readonly enableLocalService: boolean
  readonly enableRemoteService: boolean
  readonly authService: AuthService
  readonly settingsService: SettingsService
  readonly updateService: UpdateService
  readonly remoteService: RemoteConnectionService
  readonly dataSourceManager: DataSourceManager
  readonly getMigrationService: () => MigrationService
  readonly localServiceProcess: import('./local-process/rpc-client').LocalServiceProcessClient | null
  readonly getLocalServiceRpcStatus: () => import('./local-process/rpc-client').LocalServiceProcessStatus | null
  closeBusinessDatabase(): Promise<void>
  closeAll(): Promise<void>
  recoverLocalService(): Promise<void>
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

function emptyMigrationResult<T>(message: string): MigrationResult<T> {
  return { ok: false, code: 'LOCAL_DATA_UNAVAILABLE', message }
}

/**
 * 生产与测试共用的主进程服务装配入口（Task 04）。
 * - 启动只初始化 ims-app.db（应用锁、应用设置、远端配置、已选数据源），绝不强制初始化 ims-local.db。
 * - ims-local.db、来源实例 ID、迁移指针和图片目录只在首次本地业务/迁移/本地图片访问时按需加载。
 */
export async function bootstrapMainServices(options: BootstrapMainServicesOptions): Promise<MainServicesComposition> {
  const enableLocalService = options.enableLocalService ?? true
  // 生产本地业务只运行在独立 Utility Process 子进程中；纯远端装配不启动本地子进程，主进程也不持有业务库连接
  const localRpc: LocalServiceRpcRuntime | null = enableLocalService
    ? createLocalServiceRpcRuntime({
        dataDir: resolve(options.userDataDir),
        defaultEntryPath: resolveChildEntryPath(),
        inspectorFactory: createImportImageInspector,
        createElectronTransport: (entryPath, testHooks) => createElectronLocalProcessTransportFactory({ entryPath, enableTestHooks: testHooks }),
        ...(options.localServiceProcess ?? {})
      })
    : null
  const appStorage = bootstrapApplicationStorage({ userDataDir: options.userDataDir, setAsDefault: true })

  const authService = new AuthService(appStorage.database, appStorage.lockRecoveryMessage)
  registerAuthHandlers(authService)
  const settingsService = new SettingsService(appStorage.database, authService)
  registerSettingsHandlers(settingsService)

  const updateService = new UpdateService({
    updater: options.updater,
    currentVersion: options.appVersion,
    isPackaged: options.isPackaged,
    getAutoCheck: () => readSettings(appStorage.database).update.autoCheck,
    openExternal: (url) => shell.openExternal(url),
    beforeInstall: async () => {
      // 停机失败会阻止 quitAndInstall；同时恢复本地服务供当前仍运行的应用继续使用
      if (localRpc) {
        try {
          await localRpc.client.stop()
        } catch (error) {
          await localRpc.client.recover().catch(() => undefined)
          throw error
        }
      }
      if (options.beforeInstall) {
        try {
          await options.beforeInstall()
        } catch (error) {
          if (localRpc) await localRpc.client.recover().catch(() => undefined)
          throw error
        }
      }
    },
    feedUrlOverride: options.feedUrlOverride ?? null
  })
  registerUpdateHandlers(updateService)

  const remoteConfigStore = createRemoteConnectionConfigStore(appStorage.database)
  const remoteService = new RemoteConnectionService({
    config: remoteConfigStore,
    sessions: createElectronRemoteSessionStore()
  })

  const precheckBroker = createWindowPrecheckBroker()
  const localBackend: GoodsDataAccess | undefined = localRpc?.goods
  const remoteBackend: GoodsDataAccess | undefined = options.remoteGoodsBackend
    ?? (options.enableRemoteDataBackend ? createRemoteSessionGoodsBackend({ remoteService }) : undefined)
  const enableRemoteService = remoteBackend !== undefined

  let migrationService: MigrationService | null = null
  const defaultSource = 'defaultSource' in options
    ? (options.defaultSource ?? null)
    : enableLocalService ? 'local' : 'remote'

  const dataSourceManager = await DataSourceManager.create({
    backends: {
      ...(localBackend ? { local: localBackend } : {}),
      ...(remoteBackend ? { remote: remoteBackend } : {})
    },
    defaultSource,
    ...(localRpc ? { transfer: { local: localRpc.transfer } } : {}),
    persistence: appStorage.dataSourcePersistence,
    precheck: (request) => precheckBroker.collect(request.target),
    switchBlocker: () => {
      if (localRpc?.client.hasUnresolvedWrites()) {
        return '本地写入结果尚未确认（OUTCOME_UNKNOWN），请先核对业务状态或等待确认完成后再切换数据源'
      }
      if (!enableLocalService) return null
      return getMigrationService().switchBlockReason()
    },
    validateTarget: async (target) => {
      if (target !== 'remote') return
      const checked = await remoteService.check()
      if (!checked.ok || checked.value.status !== 'authenticated') {
        throw new DataSourceError('REMOTE_DATA_UNAVAILABLE', '远端会话尚未就绪，请先登录远端服务后再切换')
      }
    }
  })

  let lastRemoteStatus: string | null = null
  let lastSessionContextKey = remoteService.getSessionContextKey()
  remoteService.subscribe((state) => {
    const previous = lastRemoteStatus
    lastRemoteStatus = state.status
    const currentKey = remoteService.getSessionContextKey()
    const contextChanged = currentKey !== lastSessionContextKey
    lastSessionContextKey = currentKey
    if (state.status === 'unauthenticated' && previous !== null && previous !== 'unauthenticated') {
      dataSourceManager.handleRemoteSessionInvalidated()
    } else if (contextChanged && state.status === 'authenticated') {
      // Token 续期/重登录或服务地址变化：废弃当前世代与旧读，避免旧响应写入新会话
      dataSourceManager.handleRemoteSessionInvalidated()
    }
  })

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

  const getMigrationService = (): MigrationService => {
    if (!enableLocalService || !localRpc) throw new DataSourceError('LOCAL_DATA_UNAVAILABLE', '本地服务未启用，无法执行本地首次迁移')
    if (migrationService) return migrationService
    // 迁移协调器只通过受限数据端口读写本地快照与指针；本地迁移接口需远端迁移 HTTP 能力与本地快照能力同时具备
    migrationService = new MigrationService(
      {
        local: localRpc.migration,
        getActiveSource: () => dataSourceManager.getState().active,
        getRemoteClient: async () => {
          await remoteService.start()
          const state = await remoteService.getState()
          return state.status === 'authenticated' ? remoteService.authenticatedClient() : null
        },
        getTargetKey: () => remoteConfigStore.load().serviceUrl || null
      },
      (state) => {
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
            window.webContents.send(MC.changed, state)
          }
        }
      }
    )
    return migrationService
  }

  registerGoodsHandlers(dataSourceManager)
  registerDataSourceHandlers(dataSourceManager, { precheckBroker })
  registerRemoteHandlers(remoteService)

  // 迁移 IPC：不提前创建 MigrationService（其构造函数会读取迁移指针）。业务通道未登录仍由 protectedHandle 守卫。
  const migrationUnavailable = <T>(): Promise<MigrationResult<T>> =>
    Promise.resolve(emptyMigrationResult('本地服务未启用，无法执行本地到远端的首次迁移'))

  protectedHandle(MC.getState, () => migrationService ? migrationService.getState() : {
    phase: 'idle', batchId: null, expectedGoodsCount: 0, expectedColorCount: 0, expectedImageCount: 0,
    totalChunks: 0, uploadedChunks: 0, uploadedImages: 0, percent: 0, errorCode: null, errorMessage: null,
    canResume: false, switchBlocked: false, running: false, result: null, updatedAt: new Date().toISOString()
  } satisfies MigrationState)
  protectedHandle(MC.precheck, () => enableLocalService ? getMigrationService().precheck() : migrationUnavailable())
  protectedHandle(MC.start, () => enableLocalService ? getMigrationService().start() : migrationUnavailable())
  protectedHandle(MC.cancel, () => enableLocalService ? getMigrationService().cancel() : migrationUnavailable())
  protectedHandle(MC.reconcile, () => enableLocalService ? getMigrationService().reconcile() : migrationUnavailable())
  protectedHandle(MC.abandonBatch, (_event, batchId: unknown) =>
    enableLocalService ? getMigrationService().abandonBatch(typeof batchId === 'string' ? batchId : '') : migrationUnavailable())

  const remoteImages = new RemoteImageResolver({
    getContext: () => {
      const state = dataSourceManager.getState()
      if (state.active !== 'remote' || state.transitioning) return null
      const session = remoteService.getImageSession()
      return session ? { origin: session.serviceUrl, token: session.token, generation: state.generation } : null
    },
    subscribe: (listener) => {
      const unsubscribeDataSource = dataSourceManager.subscribe(() => listener())
      const unsubscribeRemote = remoteService.subscribe(() => listener())
      return () => {
        unsubscribeDataSource()
        unsubscribeRemote()
      }
    },
    fetch: (input, init) => net.fetch(input instanceof URL ? input.toString() : input, init),
    onUnauthorized: (token) => remoteService.invalidateSessionToken(token)
  })

  const goodsImageOptions: GoodsImageProtocolOptions = {
    resolveRemoteImage: (imageId) => remoteImages.load(imageId),
    localImagesEnabled: () => enableLocalService,
    resolveLocalImage: (fileName) => localRpc ? localRpc.readLocalImageByFileName(fileName) : Promise.resolve(null)
  }
  if (options.registerProtocol) options.registerProtocol(goodsImageOptions)
  else handleGoodsImageProtocol(goodsImageOptions)

  const loadExportImage: ExportImageLoader = async (url) => {
    if (url.startsWith('ims-image://local/')) {
      if (!localRpc) return null
      return localRpc.loadLocalImageByUrl(url)
    }
    const imageId = parseRemoteImageId(url)
    if (!imageId) return null
    const response = await remoteImages.load(imageId)
    if (!response.ok) return null
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get('content-type') ?? 'image/png'
    }
  }
  registerGoodsTransferHandlers({ manager: dataSourceManager, loadImage: loadExportImage, importTemplate: localRpc ? localRpc.importTemplate : undefined })

  void remoteService.start()

  let closeAllPromise: Promise<void> | null = null
  function closeAllComposition(): Promise<void> {
    if (!closeAllPromise) {
      closeAllPromise = (async () => {
        try {
          if (localRpc) await localRpc.client.stop()
        } finally {
          appStorage.close()
        }
      })()
    }
    return closeAllPromise
  }

  return {
    appStorage,
    enableLocalService,
    enableRemoteService,
    authService,
    settingsService,
    updateService,
    remoteService,
    dataSourceManager,
    getMigrationService: () => getMigrationService(),
    localServiceProcess: localRpc?.client ?? null,
    getLocalServiceRpcStatus: () => localRpc?.client.getStatus() ?? null,
    closeBusinessDatabase: () => localRpc ? localRpc.client.closeBusinessDatabase() : Promise.resolve(),
    closeAll: () => closeAllComposition(),
    recoverLocalService: async () => { if (localRpc) await localRpc.client.recover() }
  }
}
