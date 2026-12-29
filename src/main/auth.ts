import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import { AUTH_CHANNELS } from './ipc/channels'
import { type AuthState } from '../shared/auth'
import type { ApiFailure, ApiResult } from '../shared/api'
import { SETTINGS_CHANNELS } from './ipc/channels'
import { type SettingsMutation } from '../shared/settings'
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from './password'
import { getAppDatabase } from './app-storage/connection'
import { readSettings, setStoredValue } from './settings/store'

const USERNAME_MAX = 64
const PASSWORD_MIN = 8
const PASSWORD_MAX = 128
const LOGIN_PASSWORD_MAX = 128
const LOGIN_USERNAME_MAX = 128
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

interface AccountRow {
  id: number
  username: string
  password_hash: string
  password_version: number
  created_at: string
  updated_at: string
}

interface SessionRecord {
  id: string
  webContentsId: number
  passwordVersion: number
  createdAt: number
}

interface ManagedSession {
  record: SessionRecord
  sender: WebContents
  onDestroyed: () => void
}

function failure(code: ApiFailure['error']['code'], message: string, path?: string): ApiFailure {
  return { ok: false, error: { code, message, ...(path ? { path } : {}) } }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function codePointLength(value: string): number {
  return Array.from(value).length
}

export class AuthService {
  private readonly sessions = new Map<number, ManagedSession>()
  /** 凭据写入是异步 scrypt，必须串行化，避免用旧快照覆盖新版本 */
  private credentialQueue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly database: DatabaseSync,
    private recoveryLockMessage: string | null = null
  ) {}

  setLockRecovery(message: string | null): void {
    this.recoveryLockMessage = message
  }

  private readAccount(): AccountRow | undefined {
    return this.database.prepare('SELECT * FROM auth_user WHERE id = 1').get() as AccountRow | undefined
  }

  private windowSenders(): WebContents[] {
    return BrowserWindow.getAllWindows()
      .filter((window) => !window.isDestroyed())
      .map((window) => window.webContents)
  }

  private send(sender: WebContents, channel: string, payload: unknown): void {
    if (!sender.isDestroyed()) sender.send(channel, payload)
  }

  private sendAuthState(sender: WebContents): void {
    this.send(sender, AUTH_CHANNELS.stateChanged, this.getAuthState(sender))
  }

  private removeSession(webContentsId: number): void {
    const managed = this.sessions.get(webContentsId)
    if (!managed) return
    managed.sender.removeListener('destroyed', managed.onDestroyed)
    this.sessions.delete(webContentsId)
  }

  private clearSessions(): void {
    for (const webContentsId of [...this.sessions.keys()]) this.removeSession(webContentsId)
  }

  private storeSession(sender: WebContents, passwordVersion: number): void {
    this.removeSession(sender.id)
    const onDestroyed = () => this.removeSession(sender.id)
    const record: SessionRecord = {
      id: randomUUID(),
      webContentsId: sender.id,
      passwordVersion,
      createdAt: Date.now()
    }
    this.sessions.set(sender.id, { record, sender, onDestroyed })
    sender.once('destroyed', onDestroyed)
  }

  /** 每次实时读设置，不做缓存，避免设置写入后策略滞后 */
  isLoginEnabled(): boolean {
    if (this.recoveryLockMessage !== null) return true
    return readSettings(this.database).auth.loginEnabled
  }

  hasValidSession(sender: WebContents): boolean {
    if (this.recoveryLockMessage !== null) return false
    const managed = this.sessions.get(sender.id)
    const account = this.readAccount()
    return managed !== undefined && account !== undefined && managed.record.passwordVersion === account.password_version
  }

  getAuthState(sender: WebContents): AuthState {
    if (this.recoveryLockMessage !== null) {
      const account = this.readAccount()
      return { loginEnabled: true, username: account?.username ?? 'admin', signedIn: false, recoveryNotice: this.recoveryLockMessage }
    }
    if (!this.isLoginEnabled()) return { loginEnabled: false }
    const account = this.readAccount()
    // 有效 loginEnabled 已包含“必须有凭据”，这里只是防御性降级
    if (!account) return { loginEnabled: false }
    return { loginEnabled: true, username: account.username, signedIn: this.hasValidSession(sender) }
  }

  logout(sender: WebContents): AuthState {
    this.removeSession(sender.id)
    const state = this.getAuthState(sender)
    this.sendAuthState(sender)
    return state
  }

  /** 业务通道守卫：免登录直接放行，开启后必须已认证（抛异常风格） */
  requireAccess(sender: WebContents): void {
    if (this.recoveryLockMessage !== null) {
      this.sendAuthState(sender)
      throw new Error(`UNAUTHENTICATED: ${this.recoveryLockMessage}`)
    }
    if (!this.isLoginEnabled()) return
    if (this.hasValidSession(sender)) return
    this.sendAuthState(sender)
    throw new Error('UNAUTHENTICATED: 登录状态已失效，请重新登录')
  }

  /** 设置类通道守卫：返回失败而不是抛异常 */
  settingsAccessFailure(sender: WebContents): ApiFailure | null {
    if (this.recoveryLockMessage !== null) {
      this.sendAuthState(sender)
      return failure('UNAUTHENTICATED', this.recoveryLockMessage)
    }
    if (!this.isLoginEnabled() || this.hasValidSession(sender)) return null
    this.sendAuthState(sender)
    return failure('UNAUTHENTICATED', '登录状态已失效，请重新登录')
  }

  /** 供图片协议使用：应用内存在任一有效会话 */
  isAccessAllowed(): boolean {
    if (this.recoveryLockMessage !== null) return false
    if (!this.isLoginEnabled()) return true
    for (const id of [...this.sessions.keys()]) {
      const sender = this.sessions.get(id)?.sender
      if (sender !== undefined && this.hasValidSession(sender)) return true
    }
    return false
  }

  /** 开启登录时为当前窗口建立会话；关闭登录时清空全部会话 */
  applyLoginEnabled(enabled: boolean, sender: WebContents): void {
    if (!enabled) {
      this.clearSessions()
      return
    }
    const account = this.readAccount()
    if (account) this.storeSession(sender, account.password_version)
  }

  /** 任一操作同时影响设置与认证时，先推 settings:changed 再推 auth:state-changed */
  publishAuthAndSettings(): void {
    const settings = readSettings(this.database)
    const loginEnabled = settings.auth.loginEnabled
    for (const sender of this.windowSenders()) {
      if (loginEnabled && !this.hasValidSession(sender)) continue
      this.send(sender, SETTINGS_CHANNELS.changed, settings)
    }
    for (const sender of this.windowSenders()) this.sendAuthState(sender)
  }

  async login(sender: WebContents, input: unknown): Promise<ApiResult<AuthState>> {
    if (!isPlainObject(input)) return failure('INVALID_INPUT', '请输入用户名和密码')
    const { username, password } = input
    if (typeof username !== 'string' || username.trim().length === 0 || codePointLength(username.trim()) > LOGIN_USERNAME_MAX) {
      return failure('INVALID_INPUT', '请输入用户名', 'username')
    }
    if (typeof password !== 'string' || password.length < 1 || password.length > LOGIN_PASSWORD_MAX) {
      return failure('INVALID_INPUT', '密码长度应为 1–128 位', 'password')
    }
    if (this.recoveryLockMessage !== null) return failure('UNAUTHENTICATED', this.recoveryLockMessage)
    if (!this.isLoginEnabled()) return failure('LOGIN_DISABLED', '密码登录未开启')

    const account = this.readAccount()
    // 未配置凭据也走一次 scrypt，避免账号存在性带来的时序差异
    const passwordMatches = await verifyPassword(password, account?.password_hash ?? DUMMY_PASSWORD_HASH)
    if (!account || username.trim() !== account.username || !passwordMatches) {
      return failure('INVALID_CREDENTIALS', '用户名或密码错误')
    }

    this.storeSession(sender, account.password_version)
    const state = this.getAuthState(sender)
    this.sendAuthState(sender)
    return { ok: true, value: state }
  }

  setCredentials(sender: WebContents, input: unknown): Promise<ApiResult<SettingsMutation>> {
    const run = this.credentialQueue.then(
      () => this.applyCredentials(sender, input),
      () => this.applyCredentials(sender, input)
    )
    this.credentialQueue = run.then(() => undefined, () => undefined)
    return run
  }

  disableLogin(sender: WebContents, input: unknown): Promise<ApiResult<SettingsMutation>> {
    const run = this.credentialQueue.then(
      () => this.applyDisableLogin(sender, input),
      () => this.applyDisableLogin(sender, input)
    )
    this.credentialQueue = run.then(() => undefined, () => undefined)
    return run
  }

  private async applyDisableLogin(sender: WebContents, input: unknown): Promise<ApiResult<SettingsMutation>> {
    if (this.recoveryLockMessage !== null) return failure('UNAUTHENTICATED', this.recoveryLockMessage)
    if (!this.isLoginEnabled()) return failure('LOGIN_DISABLED', '密码登录未开启')
    const accessFailure = this.settingsAccessFailure(sender)
    if (accessFailure) return accessFailure
    if (!isPlainObject(input) || typeof input.currentPassword !== 'string' ||
      input.currentPassword.length === 0 || input.currentPassword.length > LOGIN_PASSWORD_MAX) {
      return failure('INVALID_INPUT', '请输入当前密码', 'currentPassword')
    }

    const account = this.readAccount()!
    if (!await verifyPassword(input.currentPassword, account.password_hash)) {
      return failure('INVALID_CREDENTIALS', '当前密码错误', 'currentPassword')
    }

    const now = new Date().toISOString()
    this.database.exec('BEGIN IMMEDIATE')
    try {
      const latest = this.readAccount()
      if (!this.isLoginEnabled() || latest?.password_version !== account.password_version) {
        this.database.exec('ROLLBACK')
        return failure('UNAUTHENTICATED', '登录状态已失效，请重新登录')
      }
      const stored = setStoredValue(this.database, 'auth', 'loginEnabled', false, now)
      if (!stored.ok) {
        this.database.exec('ROLLBACK')
        return stored
      }
      const deleted = this.database
        .prepare('DELETE FROM auth_user WHERE id = 1 AND password_version = ?')
        .run(account.password_version)
      if (deleted.changes !== 1) throw new Error('Credential version changed during disable')
      this.database.exec('COMMIT')
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    }

    this.applyLoginEnabled(false, sender)
    this.publishAuthAndSettings()
    return {
      ok: true,
      value: { settings: readSettings(this.database), auth: this.getAuthState(sender) }
    }
  }

  private async applyCredentials(sender: WebContents, input: unknown): Promise<ApiResult<SettingsMutation>> {
    if (this.recoveryLockMessage !== null) return failure('UNAUTHENTICATED', this.recoveryLockMessage)
    if (!isPlainObject(input)) return failure('INVALID_INPUT', '请填写登录账户信息')

    // 1. 用户名：trim 后按 Unicode 码点计 1–64，禁止控制字符
    if (typeof input.username !== 'string') return failure('INVALID_INPUT', '请输入用户名', 'username')
    const username = input.username.trim()
    if (codePointLength(username) < 1 || codePointLength(username) > USERNAME_MAX) {
      return failure('INVALID_INPUT', '用户名应为 1–64 个字符', 'username')
    }
    if (CONTROL_CHARACTERS.test(username)) return failure('INVALID_INPUT', '用户名不能包含控制字符', 'username')

    // 2/3. 密码：可选（省略表示保留现有密码），8–128，两次必须一致
    let newPassword: string | undefined
    if (input.password !== undefined) {
      if (typeof input.password !== 'string' || input.password.length < PASSWORD_MIN || input.password.length > PASSWORD_MAX) {
        return failure('INVALID_INPUT', '密码长度应为 8–128 位', 'password')
      }
      newPassword = input.password
    }
    if (newPassword !== undefined && input.confirmPassword !== newPassword) {
      return failure('PASSWORD_MISMATCH', '两次输入的密码不一致', 'confirmPassword')
    }

    const account = this.readAccount()
    // 4. 首次设置必须提供密码
    if (!account && newPassword === undefined) return failure('INVALID_INPUT', '请设置登录密码', 'password')

    // 5. 从免登录开启时必须重设密码，不能静默沿用已有凭据
    const loginEnabled = this.isLoginEnabled()
    if (!loginEnabled && input.enableLogin === true && newPassword === undefined) {
      return failure('INVALID_INPUT', '开启密码登录前请设置新密码', 'password')
    }

    // 6. 已开启登录：必须已认证且校验当前密码
    if (loginEnabled) {
      if (!this.hasValidSession(sender)) return failure('UNAUTHENTICATED', '登录状态已失效，请重新登录')
      const currentPassword = input.currentPassword
      if (typeof currentPassword !== 'string' || currentPassword.length === 0 || currentPassword.length > LOGIN_PASSWORD_MAX) {
        return failure('INVALID_INPUT', '请输入当前密码', 'currentPassword')
      }
      if (!await verifyPassword(currentPassword, account!.password_hash)) {
        return failure('INVALID_CREDENTIALS', '当前密码错误', 'currentPassword')
      }
      if (newPassword !== undefined && newPassword === currentPassword) {
        return failure('PASSWORD_UNCHANGED', '新密码不能与当前密码相同', 'password')
      }
    }

    // 7. 本次操作后的登录开关：原有效值为 true 时保持，否则取 enableLogin
    const nextLoginEnabled = loginEnabled || input.enableLogin === true
    const usernameChanged = account?.username !== username
    // 只有真实的新密码才重哈希并递增版本；免登录时重复提交相同密码也应保持幂等
    const passwordChanged = newPassword !== undefined && (
      account === undefined || !await verifyPassword(newPassword, account.password_hash)
    )
    const hadSession = this.hasValidSession(sender)
    const enteringVersion = account?.password_version

    // 并发要求：hashPassword 必须在事务外完成
    const nextHash = passwordChanged ? await hashPassword(newPassword!) : undefined
    const now = new Date().toISOString()
    let settingsChanged = false

    this.database.exec('BEGIN IMMEDIATE')
    try {
      const latest = this.readAccount()
      if (latest?.password_version !== enteringVersion) {
        this.database.exec('ROLLBACK')
        return failure('UNAUTHENTICATED', '登录状态已失效，请重新登录')
      }

      if (usernameChanged || passwordChanged) {
        if (!latest) {
          this.database
            .prepare(`
              INSERT INTO auth_user (id, username, password_hash, password_version, created_at, updated_at)
              VALUES (1, ?, ?, 1, ?, ?)
            `)
            .run(username, nextHash!, now, now)
        } else {
          const updated = this.database
            .prepare(`
              UPDATE auth_user
              SET username = ?, password_hash = ?, password_version = password_version + 1, updated_at = ?
              WHERE id = 1 AND password_version = ?
            `)
            .run(username, nextHash ?? latest.password_hash, now, latest.password_version)
          if (updated.changes !== 1) throw new Error('Credential version changed during update')
        }
        // 凭据变更会影响设置投影中的 username / credentialConfigured
        settingsChanged = true
      }

      const stored = setStoredValue(this.database, 'auth', 'loginEnabled', nextLoginEnabled, now)
      if (!stored.ok) {
        this.database.exec('ROLLBACK')
        return stored
      }
      if (stored.changed) settingsChanged = true

      this.database.exec('COMMIT')
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    }

    const updatedAccount = this.readAccount()!

    if (usernameChanged || passwordChanged) {
      for (const webContentsId of [...this.sessions.keys()]) {
        if (webContentsId === sender.id) continue
        this.removeSession(webContentsId)
      }
    }

    // 当前窗口原本已认证则用新版本重建会话；首次开启登录时直接建立会话
    if (hadSession || nextLoginEnabled) {
      this.storeSession(sender, updatedAccount.password_version)
    }

    if (settingsChanged) this.publishAuthAndSettings()
    else this.sendAuthState(sender)

    return {
      ok: true,
      value: { settings: readSettings(this.database), auth: this.getAuthState(sender) }
    }
  }
}

let activeService: AuthService | null = null

export function getActiveAuthService(): AuthService {
  if (!activeService) throw new Error('Authentication service is not initialized')
  return activeService
}

export function registerAuthHandlers(service: AuthService = new AuthService(getAppDatabase())): void {
  activeService = service
  ipcMain.handle(AUTH_CHANNELS.getState, (event) => service.getAuthState(event.sender))
  ipcMain.handle(AUTH_CHANNELS.login, (event, input: unknown) => service.login(event.sender, input))
  ipcMain.handle(AUTH_CHANNELS.logout, (event) => service.logout(event.sender))
  ipcMain.handle(AUTH_CHANNELS.setCredentials, (event, input: unknown) => service.setCredentials(event.sender, input))
  ipcMain.handle(AUTH_CHANNELS.disableLogin, (event, input: unknown) => service.disableLogin(event.sender, input))
}

export function requireAccess(sender: WebContents): void {
  getActiveAuthService().requireAccess(sender)
}

export function isAccessAllowed(): boolean {
  return getActiveAuthService().isAccessAllowed()
}
