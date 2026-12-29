import { app, BrowserWindow } from 'electron'
import { autoUpdater } from 'electron-updater'
import { join } from 'node:path'
import { APP_DISPLAY_NAME } from '../shared/app-info'
import { configureAboutPanel, configureAppDisplay } from './app-display'
import { bootstrapMainServices } from './bootstrap'
import { registerGoodsImageScheme } from './goods-images'

configureAppDisplay()
registerGoodsImageScheme()

const hasSingleInstanceLock = app.requestSingleInstanceLock()

async function loadRenderer(window: BrowserWindow): Promise<void> {
  const developmentUrl = process.env.ELECTRON_RENDERER_URL
  if (developmentUrl) await window.loadURL(developmentUrl)
  else await window.loadFile(join(__dirname, '../renderer/index.html'))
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

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event) => {
    try {
      if (new URL(event.url).origin === new URL(mainWindow.webContents.getURL()).origin) return
    } catch { /* fall through to prevent */ }
    event.preventDefault()
  })

  mainWindow.once('ready-to-show', () => { mainWindow.show() })

  void loadRenderer(mainWindow).catch((error: unknown) => {
    console.error('Failed to load renderer:', error)
    if (!mainWindow.isDestroyed()) mainWindow.destroy()
    app.exit(1)
  })
}

async function startApplication(): Promise<void> {
  await app.whenReady()
  configureAboutPanel()

  // 仅初始化 ims-app.db（应用锁、设置、远端配置、已选源），不在创建窗口前打开 ims-local.db。
  // IMS_LOCAL_SERVICE=disabled 仅供内部纯远端验证装配使用。
  const enableLocalService = process.env.IMS_LOCAL_SERVICE !== 'disabled'
  const composition = await bootstrapMainServices({
    updater: autoUpdater,
    userDataDir: app.getPath('userData'),
    enableLocalService,
    // 内部构建/验证开关：默认不注入远端业务后端，正式版产品开关保持不变
    enableRemoteDataBackend: process.env.IMS_ENABLE_REMOTE_DATA === '1',
    appVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    feedUrlOverride: process.env.IMS_UPDATE_FEED_URL ?? null
  })

  composition.appStorage.database.prepare('SELECT 1').get()

  app.on('before-quit', () => {
    try {
      composition.updateService.dispose()
    } catch (error) {
      console.error('Failed to dispose update service:', error)
    }
    try {
      composition.closeAll()
    } catch (error) {
      console.error('Failed to close databases:', error)
    }
  })

  createWindow()
  composition.updateService.start()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}

if (hasSingleInstanceLock) {
  app.on('second-instance', () => {
    const mainWindow = BrowserWindow.getAllWindows()[0]
    if (!mainWindow) {
      if (app.isReady()) createWindow()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  void startApplication().catch((error: unknown) => {
    console.error('Failed to start IMS Local:', error)
    app.exit(1)
  })
} else {
  app.quit()
}
