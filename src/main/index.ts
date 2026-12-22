import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'
import { APP_DISPLAY_NAME } from '../shared/app-info'
import { configureAboutPanel, configureAppDisplay } from './app-display'
import { closeDatabase, initializeDatabase } from './database'
import { registerAuthHandlers } from './auth'
import { registerSettingsHandlers } from './settings'
import { handleGoodsImageProtocol, emptyGoodsImageTrash, registerGoodsImageScheme } from './goods-images'
import { createLocalGoodsDataAccess, registerGoodsHandlers } from './goods'
import { DataSourceManager } from './data-source/manager'
import { createAppMetadataDataSourcePersistence } from './data-source/store'
import { registerDataSourceHandlers } from './data-source/ipc'
import { registerGoodsTransferHandlers } from './goods-transfer'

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

async function startApplication(): Promise<void> {
  await app.whenReady()
  configureAboutPanel()
  const databaseInfo = initializeDatabase()
  console.log(`SQLite initialized at ${databaseInfo.filePath} (schema v${databaseInfo.schemaVersion})`)
  registerAuthHandlers()
  registerSettingsHandlers()
  handleGoodsImageProtocol()
  emptyGoodsImageTrash()
  // 远端数据访问尚未提供：remote 保持未注入，生产环境只能停留在本地，
  // 远端切换会以 REMOTE_DATA_UNAVAILABLE 失败且不改动已保存的值。
  const dataSourceManager = await DataSourceManager.create({
    local: createLocalGoodsDataAccess(),
    persistence: createAppMetadataDataSourcePersistence()
  })
  registerGoodsHandlers(dataSourceManager)
  registerDataSourceHandlers(dataSourceManager)
  registerGoodsTransferHandlers()
  createWindow()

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
