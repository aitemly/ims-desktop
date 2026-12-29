import { BrowserWindow, net, shell } from 'electron'
import type { DataSource } from '@ims/contracts'
import type { MigrationResult, MigrationState } from '@ims/contracts'
import { bootstrapApplicationStorage, type AppStorageHandle } from '../app-storage/bootstrap'
import { AuthService, registerAuthHandlers } from '../auth'
import { registerSettingsHandlers, SettingsService } from '../settings'
import { readSettings } from '../settings/store'
import { UpdateService } from '../update/service'
import { registerUpdateHandlers } from '../update/ipc'
import { createRemoteConnectionConfigStore } from '../remote/config-store'
import { createElectronRemoteSessionStore } from '../remote/electron-session-store'
import { RemoteConnectionService } from '../remote/service'
import { registerRemoteHandlers } from '../remote/ipc'
import { RemoteImageResolver, parseRemoteImageId } from '../remote/image-resolver'
import { DataSourceManager } from '../data-source/manager'
import { createWindowPrecheckBroker, registerDataSourceHandlers } from '../data-source/ipc'
import { DataSourceError } from '../data-source/errors'
import { registerGoodsHandlers } from '../goods'
import { registerGoodsTransferHandlers, type ExportImageLoader } from '../goods-transfer'
import { handleGoodsImageProtocol, type GoodsImageProtocolOptions } from '../image-protocol'
import { createRemoteSessionGoodsBackend } from '../adapter-remote/session-backend'
import type { GoodsDataAccess } from '../data-access/types'
import type { UpdaterLike } from '../update/service'
import { MIGRATION_CHANNELS as MC } from '../ipc/channels'
import { protectedHandle } from '../auth-guard'

export interface RemoteCompositionOptions {
  readonly variant: 'remote-only' | 'no-source'
  readonly userDataDir: string
  readonly updater: UpdaterLike
  readonly appVersion: string
  readonly isPackaged: boolean
  readonly feedUrlOverride?: string | null
  /** 默认纯远端入口开放远端货品后端；无源验证入口默认不开放业务后端 */
  readonly enableRemoteDataBackend?: boolean
  readonly remoteGoodsBackend?: GoodsDataAccess
  readonly defaultSource?: DataSource | null
  readonly registerProtocol?: (handlerOptions: GoodsImageProtocolOptions) => void
  readonly beforeInstall?: () => void | Promise<void>
}

export interface RemoteCompositionResult {
  readonly appStorage: AppStorageHandle
  readonly enableLocalService: false
  readonly enableRemoteService: boolean
  readonly authService: AuthService
  readonly settingsService: SettingsService
  readonly updateService: UpdateService
  readonly remoteService: RemoteConnectionService
  readonly dataSourceManager: DataSourceManager
  readonly localServiceProcess: null
  getMigrationService(): never
  closeBusinessDatabase(): Promise<void>
  closeAll(): Promise<void>
  recoverLocalService(): Promise<void>
}

const IDLE_MIGRATION_STATE: MigrationState = {
  phase: 'idle', batchId: null, expectedGoodsCount: 0, expectedColorCount: 0, expectedImageCount: 0,
  totalChunks: 0, uploadedChunks: 0, uploadedImages: 0, percent: 0, errorCode: null, errorMessage: null,
  canResume: false, switchBlocked: false, running: false, result: null, updatedAt: new Date().toISOString()
}

function migrationUnsupported<T>(): Promise<MigrationResult<T>> {
  return Promise.resolve({
    ok: false,
    code: 'LOCAL_DATA_UNAVAILABLE',
    message: '当前安装为纯远端/无本地服务形态，不支持也不执行本地首次迁移'
  })
}

/**
 * 纯远端与无源验证变体组合：零本地数据库、零本地子进程、零本地迁移协调器、零本地图片文件读取的静态依赖。
 * 启动只初始化 ims-app.db（应用锁、应用设置、远端配置与已选源选择）。
 */
export async function bootstrapRemoteComposition(options: RemoteCompositionOptions): Promise<RemoteCompositionResult> {
  const enableRemoteBackend = options.enableRemoteDataBackend ?? (options.variant === 'remote-only')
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
    beforeInstall: options.beforeInstall ? async () => { await options.beforeInstall!() } : undefined,
    feedUrlOverride: options.feedUrlOverride ?? null
  })
  registerUpdateHandlers(updateService)

  const remoteConfigStore = createRemoteConnectionConfigStore(appStorage.database)
  const remoteService = new RemoteConnectionService({
    config: remoteConfigStore,
    sessions: createElectronRemoteSessionStore()
  })

  const precheckBroker = createWindowPrecheckBroker()
  const remoteBackend: GoodsDataAccess | undefined = options.remoteGoodsBackend
    ?? (enableRemoteBackend ? createRemoteSessionGoodsBackend({ remoteService }) : undefined)
  const enableRemoteService = remoteBackend !== undefined

  const defaultSource: DataSource | null = 'defaultSource' in options && options.defaultSource !== undefined
    ? options.defaultSource
    : options.variant === 'remote-only' ? 'remote' : null

  const dataSourceManager = await DataSourceManager.create({
    backends: {
      ...(remoteBackend ? { remote: remoteBackend } : {})
    },
    defaultSource,
    transfer: {},
    persistence: appStorage.dataSourcePersistence,
    precheck: (request) => precheckBroker.collect(request.target),
    switchBlocker: () => null,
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
      dataSourceManager.handleRemoteSessionInvalidated()
    }
  })

  registerGoodsHandlers(dataSourceManager)
  registerDataSourceHandlers(dataSourceManager, { precheckBroker })
  registerRemoteHandlers(remoteService)

  // 迁移 IPC 仅返回显式不可用结果：不导入协调器、不读本地业务库或暂存文件
  protectedHandle(MC.getState, () => ({ ...IDLE_MIGRATION_STATE, updatedAt: new Date().toISOString() }))
  protectedHandle(MC.precheck, () => migrationUnsupported())
  protectedHandle(MC.start, () => migrationUnsupported())
  protectedHandle(MC.cancel, () => migrationUnsupported())
  protectedHandle(MC.reconcile, () => migrationUnsupported())
  protectedHandle(MC.abandonBatch, () => migrationUnsupported())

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
    // 纯远端入口不注入任何本地图片读取器：ims-image://local/* 一律 404，绝不访问本地磁盘
    localImagesEnabled: () => false
  }
  if (options.registerProtocol) options.registerProtocol(goodsImageOptions)
  else handleGoodsImageProtocol(goodsImageOptions)

  const loadExportImage: ExportImageLoader = async (url) => {
    const imageId = parseRemoteImageId(url)
    if (!imageId) return null
    const response = await remoteImages.load(imageId)
    if (!response.ok) return null
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get('content-type') ?? 'image/png'
    }
  }
  registerGoodsTransferHandlers({ manager: dataSourceManager, loadImage: loadExportImage })

  void remoteService.start()

  let closeAllPromise: Promise<void> | null = null
  return {
    appStorage,
    enableLocalService: false,
    enableRemoteService,
    authService,
    settingsService,
    updateService,
    remoteService,
    dataSourceManager,
    localServiceProcess: null,
    getMigrationService(): never {
      throw new DataSourceError('LOCAL_DATA_UNAVAILABLE', '纯远端/无本地服务形态没有本地迁移协调器')
    },
    closeBusinessDatabase: () => Promise.resolve(),
    closeAll: () => {
      if (!closeAllPromise) closeAllPromise = Promise.resolve(appStorage.close())
      return closeAllPromise
    },
    recoverLocalService: () => Promise.resolve()
  }
}
