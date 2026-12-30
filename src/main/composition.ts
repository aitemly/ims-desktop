import { net, shell } from 'electron'
import { bootstrapApplicationStorage } from './app-storage/bootstrap'
import { AuthService, registerAuthHandlers } from './auth'
import { registerSettingsHandlers, SettingsService } from './settings'
import { readSettings } from './settings/store'
import { UpdateService } from './update/service'
import { registerUpdateHandlers } from './update/ipc'
import { handleGoodsImageProtocol, type GoodsImageProtocolOptions } from './image-protocol'
import { createRemoteSessionGoodsBackend } from '@ims/adapter/remote'
import { createRemoteImportTransfer } from '@ims/adapter/remote-import'
import { importTemplateWorkbook } from '@ims/excel-import'
import { createImportImageInspector } from './local-import-inspector'
import type { ImportImageInspector } from '@ims/contracts'
import type { DataSource } from '@ims/contracts'
import { registerGoodsHandlers } from './goods'
import { DataSourceManager, type GoodsImportTransfer } from '@ims/adapter/router'
import { createWindowPrecheckBroker, registerDataSourceHandlers } from './data-source/ipc'
import { DataSourceError } from '@ims/adapter/errors'
import type { GoodsDataAccess } from '@ims/contracts'
import { registerGoodsTransferHandlers, type ExportImageLoader } from './goods-transfer'
import { createRemoteConnectionConfigStore } from './remote/config-store'
import { createElectronRemoteSessionStore } from './remote/electron-session-store'
import { RemoteImageResolver, parseRemoteImageId } from './remote/image-resolver'
import { registerRemoteHandlers } from './remote/ipc'
import { RemoteConnectionService } from './remote/service'
import { registerMigrationHandlers, type MigrationCoordinator } from './ipc/migration'

export interface DesktopOptions {
  readonly userDataDir: string
  /** 内部装配可注入的远端数据访问；正式版默认仍不注入（保持产品开关现状） */
  readonly remoteGoodsBackend?: GoodsDataAccess
  /** 内部构建/验证开关：自动创建按会话绑定的 Remote Adapter 后端（生产默认 false） */
  readonly enableRemoteDataBackend?: boolean
  readonly remoteImportTransfer?: GoodsImportTransfer
  readonly importImageInspectorFactory?: () => ImportImageInspector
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
}

interface LocalBackend {
  goods: GoodsDataAccess
  transfer: import('@ims/adapter/router').GoodsImportTransfer
  createMigration(manager: DataSourceManager, remote: RemoteConnectionService, getTargetKey: () => string | null): MigrationCoordinator
  client: {
    hasUnresolvedWrites(): boolean
    stop(): Promise<void>
    recover(): Promise<void>
  }
  readLocalImageByFileName(fileName: string): Promise<{ bytes: Uint8Array; contentType: string } | null>
  loadLocalImageByUrl(url: string): Promise<{ bytes: Uint8Array; contentType: string } | null>
  importTemplate(): Promise<Buffer>
}

export async function composeDesktop(options: DesktopOptions, localRpc: LocalBackend | null = null) {
  const enableLocalService = localRpc !== null
  const appStorage = bootstrapApplicationStorage({ userDataDir: options.userDataDir })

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
      await localRpc?.client.stop()
      await options.beforeInstall?.()
    },
    onInstallFailure: () => localRpc?.client.recover() ?? Promise.resolve(),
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
  const remoteImportTransfer = options.remoteImportTransfer ?? (options.enableRemoteDataBackend && remoteBackend
    ? createRemoteImportTransfer({
        remoteService,
        inspectorFactory: options.importImageInspectorFactory ?? createImportImageInspector
      })
    : undefined)
  const transfer: Partial<Record<'local' | 'remote', GoodsImportTransfer>> = {
    ...(localRpc ? { local: localRpc.transfer } : {}),
    ...(remoteImportTransfer && remoteBackend ? { remote: remoteImportTransfer } : {})
  }

  let migrationService: MigrationCoordinator | undefined
  const defaultSource = 'defaultSource' in options
    ? (options.defaultSource ?? null)
    : enableLocalService ? 'local' : 'remote'

  const dataSourceManager = await DataSourceManager.create({
    backends: {
      ...(localBackend ? { local: localBackend } : {}),
      ...(remoteBackend ? { remote: remoteBackend } : {})
    },
    defaultSource,
    transfer,
    persistence: appStorage.dataSourcePersistence,
    precheck: (request) => precheckBroker.collect(request.target),
    switchBlocker: async () => {
      if (localRpc?.client.hasUnresolvedWrites()) {
        return '本地写入结果尚未确认（OUTCOME_UNKNOWN），请先核对业务状态或等待确认完成后再切换数据源'
      }
      return migrationService?.switchBlockReason() ?? null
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

  migrationService = localRpc?.createMigration(dataSourceManager, remoteService, () => remoteConfigStore.load().serviceUrl || null)
  registerMigrationHandlers(migrationService)
  registerGoodsHandlers(dataSourceManager)
  registerDataSourceHandlers(dataSourceManager, { precheckBroker })
  registerRemoteHandlers(remoteService)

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
  registerGoodsTransferHandlers({ manager: dataSourceManager, loadImage: loadExportImage, importTemplate: () => importTemplateWorkbook() })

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
    closeAll: closeAllComposition
  }
}
