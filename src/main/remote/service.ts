import { Buffer } from 'node:buffer'
import type { RemoteConnectionError, RemoteConnectionState, RemoteResult } from '@ims/contracts'
import { RemoteHttpClient, type RemoteHttpClientOptions } from './client'
import type { RemoteRequester, RemoteRequestOptions } from '@ims/adapter/http'
import { DataSourceError } from '@ims/adapter/errors'
import type { RemoteConnectionConfig, RemoteConnectionConfigStore } from './config-store'
import { RemoteConfigurationError, RemoteHttpError } from './errors'
import type { RemoteSession, RemoteSessionStore } from './session-store'

const META_TIMEOUT_MS = 10_000
const MAX_TIMER_DELAY_MS = 2_147_483_647
const USERNAME_MAX = 64
const LOGIN_USERNAME_MAX = 128
const LOGIN_PASSWORD_MAX = 128
const NEW_PASSWORD_MIN_BYTES = 8
const NEW_PASSWORD_MAX_BYTES = 72
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

const MEMORY_ONLY_WARNING = '此设备无法安全保存远端会话，重启后需重新登录'
const LOGOUT_UNCONFIRMED_WARNING = '本机已退出，服务端会话撤销未确认'

export interface RemoteConnectionServiceOptions {
  readonly config: Pick<RemoteConnectionConfigStore, 'load' | 'save'>
  readonly sessions: Pick<
    RemoteSessionStore,
    'get' | 'getAccessToken' | 'restore' | 'save' | 'clear' | 'getPersistenceStatus'
  >
  readonly createClient?: (options: RemoteHttpClientOptions) => RemoteRequester
  readonly now?: () => number
}

type RemoteListener = (state: RemoteConnectionState) => void

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function codePointLength(value: string): number {
  return Array.from(value).length
}

function failure(error: RemoteConnectionError): RemoteResult<never> {
  return { ok: false, error }
}

function error(code: string, message: string, path?: string, requestId?: string): RemoteConnectionError {
  return {
    code,
    message,
    ...(path ? { path } : {}),
    ...(requestId ? { requestId } : {})
  }
}

function invalidServerResponse(): RemoteHttpError {
  return new RemoteHttpError('INVALID_SERVER_RESPONSE', '远端服务返回了无法识别的响应')
}

function parseFutureTimestamp(value: unknown, now: number): string {
  if (typeof value !== 'string') throw invalidServerResponse()
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed) || parsed <= now) throw invalidServerResponse()
  return new Date(parsed).toISOString()
}

function parseUsername(value: unknown, max: number): string {
  if (!isRecord(value) || typeof value.username !== 'string') throw invalidServerResponse()
  const username = value.username
  if (codePointLength(username) < 1 || codePointLength(username) > max || CONTROL_CHARACTERS.test(username)) {
    throw invalidServerResponse()
  }
  return username
}

function validateMeta(value: unknown): void {
  if (!isRecord(value) || value.service !== 'ims-service' || value.apiVersion !== 'v1' || value.authRequired !== true) {
    throw invalidServerResponse()
  }
  if (value.clientContractVersion !== 1) {
    throw new RemoteHttpError('API_VERSION_UNSUPPORTED', '远端服务与当前客户端版本不兼容')
  }
}

function parseSessionState(value: unknown, now: number): { username: string; expiresAt: string } {
  if (!isRecord(value)) throw invalidServerResponse()
  return { username: parseUsername(value.user, USERNAME_MAX), expiresAt: parseFutureTimestamp(value.expiresAt, now) }
}

function parseLoginSession(value: unknown, serviceUrl: string, now: number): RemoteSession {
  if (!isRecord(value) || value.tokenType !== 'Bearer' || typeof value.token !== 'string') {
    throw invalidServerResponse()
  }
  if (value.token.length === 0 || value.token.length > 4096 || CONTROL_CHARACTERS.test(value.token)) {
    throw invalidServerResponse()
  }
  return {
    serviceUrl,
    username: parseUsername(value.user, USERNAME_MAX),
    token: value.token,
    expiresAt: parseFutureTimestamp(value.expiresAt, now)
  }
}

function parseCredentialsResult(value: unknown): { username: string; revokedOtherTokens: boolean } {
  if (!isRecord(value) || typeof value.revokedOtherTokens !== 'boolean') throw invalidServerResponse()
  return { username: parseUsername(value.user, USERNAME_MAX), revokedOtherTokens: value.revokedOtherTokens }
}

/**
 * 远端连接与认证编排。
 *
 * 只管理配置、会话和认证请求，不提供货品数据访问，也不决定活动数据源。
 * 所有失败都保持当前数据源不变；会话失效只会进入远端未登录状态。
 */
export class RemoteConnectionService {
  private readonly listeners = new Set<RemoteListener>()
  private readonly createClient: (options: RemoteHttpClientOptions) => RemoteRequester
  private readonly now: () => number
  private queue: Promise<unknown> = Promise.resolve()
  private startPromise: Promise<void> | null = null
  private revision = 0
  private expiryTimer: ReturnType<typeof setTimeout> | null = null
  private config: RemoteConnectionConfig = { serviceUrl: '', username: '' }
  private state: RemoteConnectionState = {
    status: 'checking',
    serviceUrl: '',
    username: '',
    sessionExpiresAt: null,
    sessionPersistence: 'none',
    warning: null,
    error: null
  }

  private sessionContextSeq = 0
  private lastTrackedToken: string | null = null
  private lastTrackedUrl: string | null = null

  constructor(private readonly options: RemoteConnectionServiceOptions) {
    this.createClient = options.createClient ?? ((clientOptions) => new RemoteHttpClient(clientOptions))
    this.now = options.now ?? Date.now
  }

  subscribe(listener: RemoteListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * 非敏感会话上下文键：serviceUrl 变化、Token 变更、会话清除/重建时序号递增。
   * 用于按会话隔离远端适配器实例与 ETag 缓存，绝不暴露 Token 本身。
   */
  getSessionContextKey(): string {
    this.trackSessionContext()
    return `${this.config.serviceUrl}#${this.sessionContextSeq}`
  }

  private trackSessionContext(): void {
    const token = this.options.sessions.get()?.token ?? null
    if (token !== this.lastTrackedToken || this.config.serviceUrl !== this.lastTrackedUrl) {
      this.sessionContextSeq += 1
      this.lastTrackedToken = token
      this.lastTrackedUrl = this.config.serviceUrl
    }
  }

  /** 只等待本地配置与加密会话恢复；远端网络校验在后台进行，不阻塞应用启动。 */
  start(): Promise<void> {
    this.startPromise ??= this.enqueue(async () => {
      try {
        this.config = this.options.config.load()
        const session = this.config.serviceUrl.length === 0
          ? null
          : await this.options.sessions.restore(this.config.serviceUrl)
        if (this.config.serviceUrl.length === 0) {
          this.publish({
            status: 'unconfigured',
            serviceUrl: '',
            username: '',
            sessionExpiresAt: null,
            sessionPersistence: 'none',
            warning: null,
            error: null
          })
          return
        }
        if (session === null) {
          this.publish({
            status: 'unauthenticated',
            serviceUrl: this.config.serviceUrl,
            username: this.config.username,
            sessionExpiresAt: null,
            sessionPersistence: 'none',
            warning: null,
            error: null
          })
          return
        }
        this.applySession(session, 'persistent')
        this.publish({ status: 'checking' })
        const revision = this.revision
        void this.verifyRestoredSession(session, revision)
      } catch (cause) {
        this.handleError(cause)
      }
    })
    return this.startPromise
  }

  async getState(): Promise<RemoteConnectionState> {
    await this.start()
    this.synchronizeExpiredSession()
    return this.state
  }

  /** 仅供主进程内部（如远端图片解析）同步读取当前有效会话；Token 不跨 IPC */
  getImageSession(): { serviceUrl: string; token: string } | null {
    this.synchronizeExpiredSession()
    const session = this.options.sessions.get()
    if (!session || session.serviceUrl !== this.config.serviceUrl || !session.token) return null
    return { serviceUrl: session.serviceUrl, token: session.token }
  }

  /** 二进制请求收到 401 时按 Token 匹配清理会话，避免旧请求误清新登录的会话 */
  async invalidateSessionToken(token: string): Promise<void> {
    if (!token || this.options.sessions.getAccessToken() !== token) return
    try {
      await this.clearSession()
    } catch {
      console.warn('Failed to clear the rejected remote session')
    }
    if (this.options.sessions.getAccessToken() === null) {
      this.handleSessionInvalidated()
    }
  }

  configure(input: unknown): Promise<RemoteResult<RemoteConnectionState>> {
    return this.operation(() => this.configureInternal(input))
  }

  check(): Promise<RemoteResult<RemoteConnectionState>> {
    return this.operation(() => this.checkInternal())
  }

  login(input: unknown): Promise<RemoteResult<RemoteConnectionState>> {
    return this.operation(() => this.loginInternal(input))
  }

  logout(): Promise<RemoteResult<RemoteConnectionState>> {
    return this.operation(() => this.logoutInternal())
  }

  updateCredentials(input: unknown): Promise<RemoteResult<RemoteConnectionState>> {
    return this.operation(() => this.updateCredentialsInternal(input))
  }

  private async operation(run: () => Promise<RemoteResult<RemoteConnectionState>>): Promise<RemoteResult<RemoteConnectionState>> {
    await this.start()
    return this.enqueue(async () => {
      this.revision += 1
      try {
        return await run()
      } catch (cause) {
        return this.handleError(cause)
      }
    })
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(run, run)
    this.queue = pending.then(() => undefined, () => undefined)
    return pending
  }

  /** 仅供主进程内部（如首次迁移编排）获取绑定当前会话的鉴权请求器；不跨 IPC */
  authenticatedClient(): RemoteRequester {
    const key = this.getSessionContextKey()
    const client = this.client()
    return {
      request: async <T>(options: RemoteRequestOptions) => {
        if (key !== this.getSessionContextKey()) {
          throw new DataSourceError('STALE_DATA_SOURCE', '远端会话或服务地址已变更，请重新加载')
        }
        return client.request<T>(options)
      }
    }
  }

  private client(): RemoteRequester {
    return this.createClient({
      serviceUrl: this.config.serviceUrl,
      session: this.options.sessions,
      onUnauthenticated: () => this.handleSessionInvalidated()
    })
  }

  private async verifyConnection(session: RemoteSession | null): Promise<RemoteResult<{ username: string; expiresAt: string } | null>> {
    const client = this.client()
    const meta = await client.request<unknown>({ path: '/api/v1/meta', authenticated: false, timeoutMs: META_TIMEOUT_MS })
    if (!meta.ok) return failure(meta.error)
    validateMeta(meta.value)
    if (session === null) return { ok: true, value: null }

    const current = await client.request<unknown>({ path: '/api/v1/auth/session' })
    if (!current.ok) return failure(current.error)
    return { ok: true, value: parseSessionState(current.value, this.now()) }
  }

  private async verifyRestoredSession(session: RemoteSession, revision: number): Promise<void> {
    try {
      const verified = await this.verifyConnection(session)
      if (revision !== this.revision) return
      if (!verified.ok) {
        this.publish({ status: 'unavailable', error: verified.error })
        return
      }
      // 网络校验不占操作队列；最终写会话文件时重新排队并核对世代，
      // 避免用户同时修改配置或会话后，旧校验结果覆盖新状态或重新写回旧 Token。
      const updated = { ...session, ...verified.value! }
      void this.enqueue(async () => {
        if (revision !== this.revision) return
        try {
          await this.persistSession(updated)
        } catch (cause) {
          if (revision === this.revision) this.handleError(cause)
        }
      })
    } catch (cause) {
      if (revision === this.revision) this.handleError(cause)
    }
  }

  private async checkInternal(): Promise<RemoteResult<RemoteConnectionState>> {
    if (this.config.serviceUrl.length === 0) {
      this.publish({ status: 'unconfigured', error: error('REMOTE_NOT_CONFIGURED', '请先配置远端服务地址') })
      return failure(error('REMOTE_NOT_CONFIGURED', '请先配置远端服务地址'))
    }

    const session = this.options.sessions.get()
    this.publish({ status: 'checking', error: null })
    const verified = await this.verifyConnection(session)
    if (!verified.ok) {
      this.publish({ status: 'unavailable', error: verified.error })
      return failure(verified.error)
    }
    if (session === null || verified.value === null) {
      this.publish({
        status: 'unauthenticated',
        username: this.config.username,
        sessionExpiresAt: null,
        sessionPersistence: 'none',
        warning: null,
        error: null
      })
      return { ok: true, value: this.state }
    }
    await this.persistSession({ ...session, ...verified.value })
    return { ok: true, value: this.state }
  }

  private async configureInternal(input: unknown): Promise<RemoteResult<RemoteConnectionState>> {
    if (!isRecord(input) || typeof input.serviceUrl !== 'string') {
      return failure(error('INVALID_INPUT', '请输入远端服务地址', 'serviceUrl'))
    }
    const previous = this.config
    const next = this.options.config.save({
      serviceUrl: input.serviceUrl,
      username: typeof input.username === 'string' ? input.username : previous.username
    })
    this.config = next

    if (next.serviceUrl !== previous.serviceUrl) {
      try {
        await this.clearSession()
      } catch {
        const clearError = error('SESSION_CLEAR_FAILED', '旧远端会话清理失败，请检查本机文件权限后重试')
        this.publish({ status: next.serviceUrl ? 'unauthenticated' : 'unconfigured', sessionExpiresAt: null, sessionPersistence: 'none', warning: null, error: clearError })
        return failure(clearError)
      }
      this.publish({
        status: next.serviceUrl ? 'unauthenticated' : 'unconfigured',
        serviceUrl: next.serviceUrl,
        username: next.username,
        sessionExpiresAt: null,
        sessionPersistence: 'none',
        warning: null,
        error: null
      })
      return { ok: true, value: this.state }
    }

    const session = this.options.sessions.get()
    this.publish({
      serviceUrl: next.serviceUrl,
      username: session?.username ?? next.username,
      status: next.serviceUrl.length === 0 ? 'unconfigured' : session ? 'authenticated' : this.state.status,
      error: null
    })
    return { ok: true, value: this.state }
  }

  private async loginInternal(input: unknown): Promise<RemoteResult<RemoteConnectionState>> {
    if (this.config.serviceUrl.length === 0) {
      return failure(error('REMOTE_NOT_CONFIGURED', '请先配置远端服务地址', 'serviceUrl'))
    }
    if (!isRecord(input)) return failure(error('INVALID_INPUT', '请输入远端用户名和密码'))
    const username = input.username
    const password = input.password
    if (typeof username !== 'string' || codePointLength(username.trim()) < 1 || codePointLength(username.trim()) > LOGIN_USERNAME_MAX) {
      return failure(error('INVALID_INPUT', '请输入远端用户名', 'username'))
    }
    if (typeof password !== 'string' || password.length < 1 || password.length > LOGIN_PASSWORD_MAX) {
      return failure(error('INVALID_INPUT', '密码长度应为 1–128 位', 'password'))
    }

    const existing = this.options.sessions.get()
    this.publish({ status: 'checking', error: null })
    const client = this.client()
    const meta = await client.request<unknown>({ path: '/api/v1/meta', authenticated: false, timeoutMs: META_TIMEOUT_MS })
    if (!meta.ok) {
      this.publish({ status: 'unavailable', error: meta.error })
      return failure(meta.error)
    }
    validateMeta(meta.value)

    const result = await client.request<unknown>({
      method: 'POST',
      path: '/api/v1/auth/login',
      authenticated: false,
      body: { username: username.trim(), password }
    })
    if (!result.ok) {
      // 登录端点的无效凭据不能破坏仍然有效的既有会话。
      this.publish({ status: existing ? 'authenticated' : 'unauthenticated', error: result.error })
      return failure(result.error)
    }

    const session = parseLoginSession(result.value, this.config.serviceUrl, this.now())
    await this.persistSession(session)
    this.saveUsernameHint(session.username)
    return { ok: true, value: this.state }
  }

  private async logoutInternal(): Promise<RemoteResult<RemoteConnectionState>> {
    const session = this.options.sessions.get()
    if (session === null) {
      this.publish({ status: this.config.serviceUrl ? 'unauthenticated' : 'unconfigured', sessionExpiresAt: null, sessionPersistence: 'none', warning: null, error: null })
      return { ok: true, value: this.state }
    }

    let serverRevoked = false
    let warning: string | null = null
    try {
      const result = await this.client().request<unknown>({ method: 'DELETE', path: '/api/v1/auth/session' })
      serverRevoked = result.ok || result.error.code === 'UNAUTHENTICATED'
      if (!serverRevoked) warning = LOGOUT_UNCONFIRMED_WARNING
    } catch (cause) {
      serverRevoked = cause instanceof RemoteHttpError && cause.code === 'UNAUTHENTICATED'
      if (!serverRevoked) warning = LOGOUT_UNCONFIRMED_WARNING
    }

    try {
      await this.clearSession()
    } catch {
      const clearError = error('SESSION_CLEAR_FAILED', '本机会话文件清理失败，请检查文件权限后重试')
      this.publish({ status: 'unauthenticated', sessionExpiresAt: null, sessionPersistence: 'none', warning, error: clearError })
      return failure(clearError)
    }

    this.publish({
      status: 'unauthenticated',
      username: this.config.username,
      sessionExpiresAt: null,
      sessionPersistence: 'none',
      warning,
      error: null
    })
    return { ok: true, value: this.state }
  }

  private async updateCredentialsInternal(input: unknown): Promise<RemoteResult<RemoteConnectionState>> {
    const session = this.options.sessions.get()
    if (session === null) {
      const missing = error('UNAUTHENTICATED', '远端会话未登录')
      this.publish({ status: 'unauthenticated', sessionExpiresAt: null, sessionPersistence: 'none', error: missing })
      return failure(missing)
    }
    if (!isRecord(input)) return failure(error('INVALID_INPUT', '请填写远端账户信息'))

    if (typeof input.username !== 'string') return failure(error('INVALID_INPUT', '请输入远端用户名', 'username'))
    const username = input.username.trim()
    if (codePointLength(username) < 1 || codePointLength(username) > USERNAME_MAX || CONTROL_CHARACTERS.test(username)) {
      return failure(error('INVALID_INPUT', '用户名应为 1–64 个字符', 'username'))
    }
    const currentPassword = input.currentPassword
    if (typeof currentPassword !== 'string' || currentPassword.length < 1 || currentPassword.length > LOGIN_PASSWORD_MAX) {
      return failure(error('INVALID_INPUT', '请输入当前密码', 'currentPassword'))
    }

    const newPassword = input.password
    const confirmPassword = input.confirmPassword
    const hasNewPassword = newPassword !== undefined || confirmPassword !== undefined
    if (hasNewPassword) {
      if (typeof newPassword !== 'string' || typeof confirmPassword !== 'string') {
        return failure(error('PASSWORD_MISMATCH', '两次输入的密码不一致', 'confirmPassword'))
      }
      if (newPassword !== confirmPassword) {
        return failure(error('PASSWORD_MISMATCH', '两次输入的密码不一致', 'confirmPassword'))
      }
      const bytes = Buffer.byteLength(newPassword, 'utf8')
      if (bytes < NEW_PASSWORD_MIN_BYTES || bytes > NEW_PASSWORD_MAX_BYTES) {
        return failure(error('INVALID_INPUT', '新密码长度应为 8–72 字节', 'password'))
      }
    }

    const result = await this.client().request<unknown>({
      method: 'PATCH',
      path: '/api/v1/auth/credentials',
      body: {
        username,
        currentPassword,
        ...(hasNewPassword ? { password: newPassword, confirmPassword } : {})
      }
    })
    if (!result.ok) {
      this.publish({ error: result.error })
      return failure(result.error)
    }

    const updated = parseCredentialsResult(result.value)
    await this.persistSession({ ...session, username: updated.username })
    this.saveUsernameHint(updated.username)
    return { ok: true, value: this.state }
  }

  private async persistSession(session: RemoteSession): Promise<void> {
    const saved = await this.options.sessions.save(session)
    this.applySession(session, saved.persisted ? 'persistent' : 'memory-only')
  }

  private applySession(session: RemoteSession, persistence: 'persistent' | 'memory-only'): void {
    this.publish({
      status: 'authenticated',
      serviceUrl: this.config.serviceUrl,
      username: session.username,
      sessionExpiresAt: session.expiresAt,
      sessionPersistence: persistence,
      warning: persistence === 'memory-only' ? MEMORY_ONLY_WARNING : null,
      error: null
    })
    this.scheduleExpiry(session.expiresAt)
  }

  private saveUsernameHint(username: string): void {
    try {
      this.config = this.options.config.save({ serviceUrl: this.config.serviceUrl, username })
    } catch {
      // 登录名提示失败不影响已经建立的会话。
      console.warn('Failed to persist the remote username hint')
    }
  }

  private async clearSession(): Promise<void> {
    this.clearExpiryTimer()
    await this.options.sessions.clear()
  }

  private handleSessionInvalidated(): void {
    this.revision += 1
    this.clearExpiryTimer()
    this.publish({
      status: this.config.serviceUrl ? 'unauthenticated' : 'unconfigured',
      sessionExpiresAt: null,
      sessionPersistence: 'none',
      warning: null,
      error: error('UNAUTHENTICATED', '远端登录状态已失效，请重新登录')
    })
  }

  private synchronizeExpiredSession(): void {
    if (this.state.status !== 'authenticated') return
    if (this.options.sessions.get() !== null) return
    this.handleSessionInvalidated()
  }

  private scheduleExpiry(expiresAt: string): void {
    this.clearExpiryTimer()
    const remaining = Date.parse(expiresAt) - this.now()
    if (remaining <= 0) {
      this.expireSession()
      return
    }
    this.expiryTimer = setTimeout(() => {
      if (remaining > MAX_TIMER_DELAY_MS) this.scheduleExpiry(expiresAt)
      else this.expireSession()
    }, Math.min(remaining, MAX_TIMER_DELAY_MS))
    this.expiryTimer.unref?.()
  }

  private expireSession(): void {
    void this.enqueue(async () => {
      this.revision += 1
      try {
        await this.clearSession()
        this.publish({
          status: this.config.serviceUrl ? 'unauthenticated' : 'unconfigured',
          sessionExpiresAt: null,
          sessionPersistence: 'none',
          warning: null,
          error: error('UNAUTHENTICATED', '远端登录已过期，请重新登录')
        })
      } catch {
        this.publish({ error: error('SESSION_CLEAR_FAILED', '过期远端会话清理失败，请检查本机文件权限') })
      }
    })
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer === null) return
    clearTimeout(this.expiryTimer)
    this.expiryTimer = null
  }

  private handleError(cause: unknown): RemoteResult<RemoteConnectionState> {
    let remoteError: RemoteConnectionError
    if (cause instanceof RemoteHttpError) {
      remoteError = error(cause.code, cause.message, undefined, cause.requestId)
      this.publish({ status: cause.code === 'UNAUTHENTICATED' ? 'unauthenticated' : 'unavailable', error: remoteError })
    } else if (cause instanceof RemoteConfigurationError) {
      remoteError = error(cause.code, cause.message)
      this.publish({ error: remoteError })
    } else {
      console.error('Remote connection operation failed:', cause)
      remoteError = error('INTERNAL_ERROR', '远端操作失败，请重试')
      this.publish({ status: 'unavailable', error: remoteError })
    }
    return failure(remoteError)
  }

  private publish(patch: Partial<RemoteConnectionState>): void {
    this.state = { ...this.state, ...patch }
    this.trackSessionContext()
    for (const listener of this.listeners) {
      try {
        listener(this.state)
      } catch (cause) {
        console.error('Remote connection listener failed:', cause)
      }
    }
  }
}
