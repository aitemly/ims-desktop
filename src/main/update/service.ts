import type { ApiResult } from '@ims/contracts'
import { UPDATE_RELEASES_PAGE_URL, type UpdateProgress, type UpdateState } from '@ims/contracts'
import {
  createInitialUpdateState,
  describeUpdateError,
  isAllowedLoopbackFeedUrl,
  isNewerVersion,
  reduceUpdateState,
  type UpdateEvent
} from './model'

/** 结构化约束 electron-updater 的 AppUpdater，方便测试注入假实现 */
export interface UpdaterLike {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  allowPrerelease: boolean
  allowDowngrade: boolean
  forceDevUpdateConfig: boolean
  on(event: string, listener: (...args: never[]) => void): unknown
  removeListener(event: string, listener: (...args: never[]) => void): unknown
  checkForUpdates(): Promise<unknown>
  downloadUpdate(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
  setFeedURL(options: { provider: 'generic'; url: string }): void
}

interface TimerApi {
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(id: unknown): void
  setInterval(callback: () => void, delayMs: number): unknown
  clearInterval(id: unknown): void
}

export interface UpdateServiceOptions {
  updater: UpdaterLike
  currentVersion: string
  isPackaged: boolean
  getAutoCheck: () => boolean
  openExternal: (url: string) => Promise<unknown>
  beforeInstall?: () => void | Promise<void>
  onInstallFailure?: () => Promise<void>
  /** 仅允许 loopback 地址；用于本地端到端验证 */
  feedUrlOverride?: string | null
  autoCheckDelayMs?: number
  autoCheckIntervalMs?: number
  timers?: TimerApi
  now?: () => string
  onError?: (message: string, error: unknown) => void
}

type Listener = (state: UpdateState) => void

const defaultTimers: TimerApi = {
  setTimeout: (cb, ms) => {
    const timer = setTimeout(cb, ms)
    timer.unref?.()
    return timer
  },
  clearTimeout: (id) => clearTimeout(id as NodeJS.Timeout),
  setInterval: (cb, ms) => {
    const timer = setInterval(cb, ms)
    timer.unref?.()
    return timer
  },
  clearInterval: (id) => clearInterval(id as NodeJS.Timeout)
}

export class UpdateService {
  private state: UpdateState
  private readonly listeners = new Set<Listener>()
  private readonly timers: TimerApi
  private readonly now: () => string
  private timeoutId: unknown = null
  private intervalId: unknown = null
  private started = false
  private installing = false
  private recovery?: Promise<void>
  private autoCheckingInFlight: Promise<unknown> | null = null
  private downloadInFlight: Promise<unknown> | null = null

  constructor(private readonly options: UpdateServiceOptions) {
    const overrideUrl = isAllowedLoopbackFeedUrl(options.feedUrlOverride ?? undefined)
    const supported = options.isPackaged || overrideUrl !== null
    this.state = createInitialUpdateState(
      options.currentVersion,
      supported,
      supported ? null : '开发环境未打包运行，自动更新不可用；请使用打包安装后的版本。'
    )
    this.timers = options.timers ?? defaultTimers
    this.now = options.now ?? (() => new Date().toISOString())

    const { updater } = options
    updater.autoDownload = false
    updater.autoInstallOnAppQuit = false
    updater.allowPrerelease = false
    updater.allowDowngrade = false
    if (overrideUrl) {
      updater.forceDevUpdateConfig = true
      updater.setFeedURL({ provider: 'generic', url: overrideUrl })
    }

    updater.on('checking-for-update', this.handleCheckingStarted)
    updater.on('update-available', this.handleUpdateAvailable)
    updater.on('update-not-available', this.handleUpdateNotAvailable)
    updater.on('download-progress', this.handleDownloadProgress)
    updater.on('update-downloaded', this.handleUpdateDownloaded)
    updater.on('error', this.handleUpdaterError)
  }

  getState(): UpdateState {
    return { ...this.state }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 启动自动检查调度；只有打包版本且用户开启 autoCheck 时才真正发起 */
  start(): void {
    if (this.started || !this.state.supported) return
    this.started = true
    const delay = this.options.autoCheckDelayMs ?? 15_000
    const interval = this.options.autoCheckIntervalMs ?? 4 * 60 * 60 * 1000
    this.timeoutId = this.timers.setTimeout(() => {
      void this.runScheduledCheck()
    }, delay)
    this.intervalId = this.timers.setInterval(() => {
      void this.runScheduledCheck()
    }, interval)
  }

  dispose(): void {
    if (this.timeoutId !== null) {
      this.timers.clearTimeout(this.timeoutId)
      this.timeoutId = null
    }
    if (this.intervalId !== null) {
      this.timers.clearInterval(this.intervalId)
      this.intervalId = null
    }
    const { updater } = this.options
    updater.removeListener('checking-for-update', this.handleCheckingStarted)
    updater.removeListener('update-available', this.handleUpdateAvailable)
    updater.removeListener('update-not-available', this.handleUpdateNotAvailable)
    updater.removeListener('download-progress', this.handleDownloadProgress)
    updater.removeListener('update-downloaded', this.handleUpdateDownloaded)
    updater.removeListener('error', this.handleUpdaterError)
    this.listeners.clear()
    this.started = false
  }

  check(): Promise<ApiResult<UpdateState>> {
    return this.performCheck('manual')
  }

  async download(): Promise<ApiResult<UpdateState>> {
    if (!this.state.supported) return this.failure(this.state.unsupportedReason ?? '当前环境不支持自动更新')
    const canDownload = this.state.status === 'available' ||
      (this.state.status === 'error' && this.state.lastFailedAction === 'download')
    if (!canDownload) return this.failure('当前没有可下载的新版本，请先检查更新。')
    if (this.downloadInFlight) return { ok: true, value: this.getState() }

    this.applyEvent({ type: 'download-started' })
    try {
      this.downloadInFlight = this.options.updater.downloadUpdate()
      await this.downloadInFlight
      return { ok: true, value: this.getState() }
    } catch (error) {
      const message = this.state.status === 'error' && this.state.error
        ? this.state.error
        : describeUpdateError(error)
      if (this.state.status !== 'error') {
        this.applyEvent({ type: 'error', message, action: 'download', silent: false })
      }
      return this.failure(message)
    } finally {
      this.downloadInFlight = null
    }
  }

  async install(): Promise<ApiResult<null>> {
    if (this.state.status !== 'downloaded' || this.installing) {
      return this.failure('请等待更新包下载完成后再重启安装。')
    }
    this.installing = true
    try {
      await this.options.beforeInstall?.()
      if (!this.recovery) this.options.updater.quitAndInstall(false, true)
      if (this.recovery) {
        await this.recovery
        return this.failure('更新安装失败，请重试。')
      }
      return { ok: true, value: null }
    } catch (error) {
      await this.recoverAfterInstallFailure()
      return this.failure(describeUpdateError(error))
    }
  }

  async openReleasePage(): Promise<ApiResult<null>> {
    const url = this.state.releaseUrl ?? `${UPDATE_RELEASES_PAGE_URL}/latest`
    try {
      await this.options.openExternal(url)
      return { ok: true, value: null }
    } catch {
      return this.failure('无法打开浏览器，请稍后再试。')
    }
  }

  private runScheduledCheck(): Promise<void> {
    if (!this.state.supported) return Promise.resolve()
    let autoCheck = false
    try {
      autoCheck = this.options.getAutoCheck()
    } catch {
      autoCheck = false
    }
    if (!autoCheck || this.state.status === 'downloading' || this.state.status === 'downloaded') {
      return Promise.resolve()
    }
    this.autoCheckingInFlight = this.performCheck('auto')
    return this.autoCheckingInFlight.then(() => undefined, () => undefined)
  }

  private async performCheck(trigger: 'auto' | 'manual'): Promise<ApiResult<UpdateState>> {
    if (!this.state.supported) return this.failure(this.state.unsupportedReason ?? '当前环境不支持自动更新')
    if (this.state.status === 'downloading' || this.state.status === 'downloaded') {
      return { ok: true, value: this.getState() }
    }
    if (this.state.status === 'checking' && this.autoCheckingInFlight) {
      // 自动检查进行中，手动点击时升级为手动语义（失败要反馈）
      if (trigger === 'manual' && this.state.lastCheckTrigger === 'auto') {
        this.applyEvent({ type: 'check-started', trigger: 'manual' })
      }
      return { ok: true, value: this.getState() }
    }

    this.applyEvent({ type: 'check-started', trigger })
    try {
      await this.options.updater.checkForUpdates()
      return { ok: true, value: this.getState() }
    } catch (error) {
      const message = this.state.status === 'error' && this.state.error
        ? this.state.error
        : describeUpdateError(error)
      if (this.state.status !== 'error') {
        this.applyEvent({
          type: 'error',
          message,
          action: 'check',
          silent: trigger === 'auto' && this.state.lastCheckTrigger !== 'manual'
        })
      }
      return this.failure(message)
    }
  }

  private failure<T = UpdateState>(message: string): ApiResult<T> {
    return { ok: false, error: { code: 'UPDATE_UNAVAILABLE', message } }
  }

  private applyEvent(event: UpdateEvent): void {
    this.state = reduceUpdateState(this.state, event)
    const snapshot = this.getState()
    for (const listener of this.listeners) listener(snapshot)
  }

  private readonly handleCheckingStarted = (): void => {
    // electron-updater 自身发出 checking-for-update 时，若与 performCheck 重复也保持幂等
  }

  private readonly handleUpdateAvailable = (info: unknown): void => {
    const raw = (info ?? {}) as { version?: unknown; releaseNotes?: unknown }
    const version = typeof raw.version === 'string' ? raw.version : ''
    if (!version || !isNewerVersion(this.state.currentVersion, version)) {
      this.applyEvent({ type: 'update-not-available', checkedAt: this.now() })
      return
    }
    this.applyEvent({
      type: 'update-available',
      version,
      releaseNotes: raw.releaseNotes,
      checkedAt: this.now()
    })
  }

  private readonly handleUpdateNotAvailable = (): void => {
    this.applyEvent({ type: 'update-not-available', checkedAt: this.now() })
  }

  private readonly handleDownloadProgress = (raw: unknown): void => {
    const info = (raw ?? {}) as Partial<UpdateProgress>
    this.applyEvent({
      type: 'download-progress',
      progress: {
        percent: typeof info.percent === 'number' ? info.percent : 0,
        bytesPerSecond: typeof info.bytesPerSecond === 'number' ? info.bytesPerSecond : 0,
        transferred: typeof info.transferred === 'number' ? info.transferred : 0,
        total: typeof info.total === 'number' ? info.total : 0
      }
    })
  }

  private readonly handleUpdateDownloaded = (): void => {
    this.applyEvent({ type: 'update-downloaded' })
  }

  private recoverAfterInstallFailure(): Promise<void> {
    this.recovery ??= Promise.resolve()
      .then(() => this.options.onInstallFailure?.())
      .catch((error) => { this.options.onError?.('安装失败后无法恢复本地服务', error) })
      .finally(() => {
        this.installing = false
        this.recovery = undefined
      })
    return this.recovery
  }

  private readonly handleUpdaterError = (error: unknown): void => {
    if (this.installing) {
      void this.recoverAfterInstallFailure()
      this.options.onError?.(describeUpdateError(error), error)
      return
    }
    const message = describeUpdateError(error)
    const action: 'check' | 'download' = this.state.status === 'downloading' || this.downloadInFlight
      ? 'download'
      : this.state.lastFailedAction ?? 'check'
    const silent = action === 'check' && this.state.lastCheckTrigger === 'auto'
    this.applyEvent({ type: 'error', message, action, silent })
    if (!silent) this.options.onError?.(message, error)
  }
}
