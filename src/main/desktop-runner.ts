import { app, BrowserWindow } from 'electron'
import { autoUpdater } from 'electron-updater'
import { join } from 'node:path'
import { APP_DISPLAY_NAME } from '@ims/contracts'
import { configureAboutPanel, configureAppDisplay } from './app-display'
import { registerGoodsImageScheme } from './image-protocol'
import type { UpdateService } from './update/service'

/** 启动器只依赖平台服务的公共子集，不引用本地服务装配或本地服务类型 */
export interface RunnerComposition {
  readonly updateService: Pick<UpdateService, 'start' | 'dispose'>
  closeAll(): Promise<void>
  readonly appStorage: { readonly database: { prepare(sql: string): { get(...params: unknown[]): unknown } } }
}

type RunnerUpdater = ConstructorParameters<typeof UpdateService>[0]['updater']

export interface DesktopEntryOptions {
  readonly label: string
  readonly createComposition: (args: {
    readonly updater: RunnerUpdater
    readonly userDataDir: string
    readonly appVersion: string
    readonly isPackaged: boolean
    readonly feedUrlOverride: string | null
  }) => Promise<RunnerComposition>
}

/**
 * 桌面入口共享生命周期（窗口、单实例锁、激活重开、可等待优雅退出）。
 * 各入口（标准 / 纯远端 / 双源验证 / 无源验证）显式传入各自的组合工厂，避免启动器产生跨变体静态依赖。
 */
export function runDesktopApplication(options: DesktopEntryOptions): void {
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
      console.error(`Failed to load renderer (${options.label}):`, error)
      if (!mainWindow.isDestroyed()) mainWindow.destroy()
      app.exit(1)
    })
  }

  async function startApplication(): Promise<void> {
    await app.whenReady()
    configureAboutPanel()

    const composition = await options.createComposition({
      updater: autoUpdater,
      userDataDir: app.getPath('userData'),
      appVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      feedUrlOverride: process.env.IMS_UPDATE_FEED_URL ?? null
    })

    composition.appStorage.database.prepare('SELECT 1').get()

    let shutdownStarted = false
    let shutdownFinished = false
    app.on('before-quit', (event) => {
      if (shutdownFinished) return
      event.preventDefault()
      if (shutdownStarted) return
      shutdownStarted = true
      void (async () => {
        try {
          composition.updateService.dispose()
        } catch (error) {
          console.error(`[${options.label}] Failed to dispose update service:`, error)
        }
        try {
          await composition.closeAll()
        } catch (error) {
          console.error(`[${options.label}] Failed to close services cleanly on quit:`, error)
        } finally {
          shutdownFinished = true
          app.quit()
        }
      })()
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
      console.error(`Failed to start IMS desktop (${options.label}):`, error)
      app.exit(1)
    })
  } else {
    app.quit()
  }
}
