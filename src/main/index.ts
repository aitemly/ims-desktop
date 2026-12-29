import { app, BrowserWindow, net, shell } from 'electron'
import { autoUpdater } from 'electron-updater'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { APP_DISPLAY_NAME } from '../shared/app-info'
import { configureAboutPanel, configureAppDisplay } from './app-display'
import { closeDatabase, getDatabase, initializeDatabase } from './database'
import { registerAuthHandlers } from './auth'
import { registerSettingsHandlers } from './settings'
import { readSettings } from './settings/store'
import { UpdateService } from './update/service'
import { registerUpdateHandlers } from './update/ipc'
import {
  handleGoodsImageProtocol, emptyGoodsImageTrash, goodsImageFileName,
  readLocalGoodsImage, readLocalGoodsImageSync, registerGoodsImageScheme
} from './goods-images'
import { createLocalGoodsDataAccess, listGoods, registerGoodsHandlers } from './goods'
import { DataSourceManager } from './data-source/manager'
import { createAppMetadataDataSourcePersistence } from './data-source/store'
import { createWindowPrecheckBroker, registerDataSourceHandlers } from './data-source/ipc'
import { DataSourceError } from './data-source/errors'
import {
  createLocalGoodsImportTransfer, registerGoodsTransferHandlers,
  type ExportImageLoader
} from './goods-transfer'
import { createRemoteConnectionConfigStore } from './remote/config-store'
import { createElectronRemoteSessionStore } from './remote/electron-session-store'
import { RemoteImageResolver, parseRemoteImageId } from './remote/image-resolver'
import { registerRemoteHandlers } from './remote/ipc'
import { RemoteConnectionService } from './remote/service'
import { MigrationService } from './migration/service'
import { registerMigrationHandlers } from './migration/ipc'
import { MIGRATION_CHANNELS } from './ipc/channels'
import { LOCAL_SOURCE_INSTANCE_METADATA_KEY, MIGRATION_POINTER_METADATA_KEY } from '../shared/migration'

configureAppDisplay()
registerGoodsImageScheme()

const hasSingleInstanceLock = app.requestSingleInstanceLock()

async function loadRenderer(window: BrowserWindow): Promise<void> {
  const developmentUrl = process.env.ELECTRON_RENDERER_URL

  if (developmentUrl) {
    await window.loadURL(developmentUrl)
  } else {
    await window.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    title: APP_DISPLAY_NAME,
    width: 1000,
    height: 700,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  // 与辅助窗口一致：拒绝新开窗口，并阻止渲染进程主动导航到其他站点，
  // 避免 contextBridge 暴露的接口跟随到任意外部页面。同源跳转要放行，
  // 否则开发服务器的热重载（location.reload）也会被拦下。
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event) => {
    try {
      if (new URL(event.url).origin === new URL(mainWindow.webContents.getURL()).origin) return
    } catch {
      // 无法解析的地址按外部地址处理
    }
    event.preventDefault()
  })

  mainWindow.once('ready-to-show', () => {
    mainWindow.show()
  })

  void loadRenderer(mainWindow).catch((error: unknown) => {
    console.error('Failed to load renderer:', error)
    if (!mainWindow.isDestroyed()) {
      mainWindow.destroy()
    }
    app.exit(1)
  })
}

function loadOrCreateSourceInstanceId(): string {
  const row = getDatabase()
    .prepare('SELECT value FROM app_metadata WHERE key = ?')
    .get(LOCAL_SOURCE_INSTANCE_METADATA_KEY) as { value: string } | undefined
  if (row?.value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.value)) return row.value
  const id = randomUUID()
  getDatabase()
    .prepare('INSERT INTO app_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(LOCAL_SOURCE_INSTANCE_METADATA_KEY, id)
  return id
}

async function startApplication(): Promise<void> {
  await app.whenReady()
  configureAboutPanel()
  const databaseInfo = initializeDatabase()
  console.log(`SQLite initialized at ${databaseInfo.filePath} (schema v${databaseInfo.schemaVersion})`)
  registerAuthHandlers()
  registerSettingsHandlers()
  const updateService = new UpdateService({
    updater: autoUpdater,
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    getAutoCheck: () => readSettings(getDatabase()).update.autoCheck,
    openExternal: (url) => shell.openExternal(url),
    beforeInstall: () => closeDatabase(),
    feedUrlOverride: process.env.IMS_UPDATE_FEED_URL ?? null
  })
  registerUpdateHandlers(updateService)
  app.on('before-quit', () => updateService.dispose())
  // 远端货品后端仍未注入生产切换（首次迁移与远端 Excel 导入/撤销未完成）。
  // 持久化为 remote 时管理器保持 remote，Renderer 显示远端状态页并要求显式切回本地。
  const remoteService = new RemoteConnectionService({
    config: createRemoteConnectionConfigStore(),
    sessions: createElectronRemoteSessionStore()
  })
  const precheckBroker = createWindowPrecheckBroker()
  let migrationService: MigrationService | null = null
  const dataSourceManager = await DataSourceManager.create({
    local: createLocalGoodsDataAccess(),
    transfer: { local: createLocalGoodsImportTransfer() },
    persistence: createAppMetadataDataSourcePersistence(),
    precheck: (request) => precheckBroker.collect(request.target),
    switchBlocker: () => migrationService?.switchBlockReason() ?? null,
    validateTarget: async (target) => {
      if (target !== 'remote') return
      const checked = await remoteService.check()
      if (!checked.ok || checked.value.status !== 'authenticated') {
        throw new DataSourceError('REMOTE_DATA_UNAVAILABLE', '远端会话尚未就绪，请先登录远端服务后再切换')
      }
    }
  })
  // 远端会话 401 失效：保持 active=remote，推进世代并取消旧远端读，界面卸载业务工作区
  let lastRemoteStatus: string | null = null
  remoteService.subscribe((state) => {
    const previous = lastRemoteStatus
    lastRemoteStatus = state.status
    if (state.status === 'unauthenticated' && previous !== null && previous !== 'unauthenticated') {
      dataSourceManager.handleRemoteSessionInvalidated()
    }
  })
  migrationService = new MigrationService(
    {
      getGoodsSnapshot: () => listGoods(getDatabase()),
      readImageSync: (imageUrl) => {
        try {
          return readLocalGoodsImageSync(goodsImageFileName(imageUrl))
        } catch {
          return null
        }
      },
      getActiveSource: () => dataSourceManager.getState().active,
      getSourceInstanceId: () => loadOrCreateSourceInstanceId(),
      getRemoteClient: async () => {
        await remoteService.start()
        const state = await remoteService.getState()
        return state.status === 'authenticated' ? remoteService.authenticatedClient() : null
      },
      stagingRootDir: join(app.getPath('userData'), 'migration-staging'),
      metadataStore: {
        load: () => {
          const row = getDatabase()
            .prepare('SELECT value FROM app_metadata WHERE key = ?')
            .get(MIGRATION_POINTER_METADATA_KEY) as { value: string } | undefined
          return row?.value ?? null
        },
        save: (value) => {
          if (value === null) {
            getDatabase().prepare('DELETE FROM app_metadata WHERE key = ?').run(MIGRATION_POINTER_METADATA_KEY)
          } else {
            getDatabase()
              .prepare('INSERT INTO app_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
              .run(MIGRATION_POINTER_METADATA_KEY, value)
          }
        }
      }
    },
    (state) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send(MIGRATION_CHANNELS.changed, state)
        }
      }
    }
  )
  registerMigrationHandlers(migrationService)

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
  handleGoodsImageProtocol({ resolveRemoteImage: (imageId) => remoteImages.load(imageId) })
  emptyGoodsImageTrash()

  const loadExportImage: ExportImageLoader = async (url) => {
    if (url.startsWith('ims-image://local/')) {
      try {
        return await readLocalGoodsImage(goodsImageFileName(url))
      } catch {
        return null
      }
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

  registerGoodsHandlers(dataSourceManager)
  registerDataSourceHandlers(dataSourceManager, { precheckBroker })
  registerRemoteHandlers(remoteService)
  registerGoodsTransferHandlers({ manager: dataSourceManager, loadImage: loadExportImage })
  // 只恢复本地配置与加密会话；远端网络校验在后台进行，不阻塞窗口创建。
  void remoteService.start()
  createWindow()
  updateService.start()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
}

if (hasSingleInstanceLock) {
  app.on('second-instance', () => {
    const mainWindow = BrowserWindow.getAllWindows()[0]

    if (!mainWindow) {
      if (app.isReady()) {
        createWindow()
      }
      return
    }

    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    mainWindow.show()
    mainWindow.focus()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })

  app.on('before-quit', () => {
    try {
      closeDatabase()
    } catch (error) {
      console.error('Failed to close SQLite database:', error)
    }
  })

  void startApplication().catch((error: unknown) => {
    console.error('Failed to start IMS Local:', error)
    app.exit(1)
  })
} else {
  app.quit()
}
