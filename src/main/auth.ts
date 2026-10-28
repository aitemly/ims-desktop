import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { WebContents } from 'electron'
import { ipcMain } from 'electron'
import {
  AUTH_CHANNELS,
  type AuthFailure,
  type AuthResult,
  type AuthSession,
  type AuthenticatedSession,
  type LoginSession
} from '../shared/auth'
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from './password'
import { getDatabase } from './database'

interface AccountRow {
  id: number
  username: 'admin'
  password_hash: string
  must_change_password: number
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

function failure(code: AuthFailure['error']['code'], message: string, field?: AuthFailure['error']['field']): AuthFailure {
  return { ok: false, error: { code, message, ...(field ? { field } : {}) } }
}

export class AuthService {
  private readonly sessions = new Map<number, ManagedSession>()

  constructor(private readonly database: DatabaseSync) {}

  private readAccount(): AccountRow | undefined {
    return this.database.prepare('SELECT * FROM auth_user WHERE id = 1').get() as AccountRow | undefined
  }

  private notify(sender: WebContents, session: AuthSession): void {
    if (!sender.isDestroyed()) sender.send(AUTH_CHANNELS.sessionChanged, session)
  }

  private removeSession(webContentsId: number): void {
    const managed = this.sessions.get(webContentsId)
    if (!managed) return
    managed.sender.removeListener('destroyed', managed.onDestroyed)
    this.sessions.delete(webContentsId)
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

  private current(sender: WebContents): { managed?: ManagedSession; account?: AccountRow } {
    const account = this.readAccount()
    const managed = this.sessions.get(sender.id)
    if (!managed || !account || managed.record.passwordVersion !== account.password_version) {
      this.removeSession(sender.id)
      return { account }
    }
    return { managed, account }
  }

  getSession(sender: WebContents): AuthSession {
    const { managed, account } = this.current(sender)
    if (!managed || !account) return { status: 'unauthenticated' }
    return account.must_change_password === 1
      ? { status: 'password-change-required', username: 'admin' }
      : { status: 'authenticated', username: 'admin' }
  }

  async login(sender: WebContents, input: unknown): Promise<AuthResult<LoginSession>> {
    if (!input || typeof input !== 'object') return failure('INVALID_INPUT', '请输入用户名和密码')
    const { username, password } = input as Record<string, unknown>
    if (typeof username !== 'string' || username.trim().length === 0) {
      return failure('INVALID_INPUT', '请输入用户名', 'username')
    }
    if (typeof password !== 'string' || password.length < 1 || password.length > 128) {
      return failure('INVALID_INPUT', '密码长度应为 1–128 位')
    }

    const account = this.readAccount()
    const passwordMatches = await verifyPassword(password, account?.password_hash ?? DUMMY_PASSWORD_HASH)
    if (!account || username.trim() !== 'admin' || !passwordMatches) {
      return failure('INVALID_CREDENTIALS', '用户名或密码错误')
    }

    this.storeSession(sender, account.password_version)
    const session = this.getSession(sender) as LoginSession
    this.notify(sender, session)
    return { ok: true, value: session }
  }

  async changePassword(sender: WebContents, input: unknown): Promise<AuthResult<AuthenticatedSession>> {
    const { managed, account } = this.current(sender)
    if (!managed || !account) return failure('UNAUTHENTICATED', '登录状态已失效，请重新登录')
    if (!input || typeof input !== 'object') return failure('INVALID_INPUT', '请填写完整的密码信息')
    const { currentPassword, newPassword, confirmPassword } = input as Record<string, unknown>
    if (typeof currentPassword !== 'string' || currentPassword.length < 1 || currentPassword.length > 128) {
      return failure('INVALID_INPUT', '请输入当前密码', 'currentPassword')
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128) {
      return failure('INVALID_INPUT', '新密码长度应为 8–128 位', 'newPassword')
    }
    if (typeof confirmPassword !== 'string') {
      return failure('INVALID_INPUT', '请再次输入新密码', 'confirmPassword')
    }
    if (newPassword !== confirmPassword) {
      return failure('PASSWORD_MISMATCH', '两次输入的新密码不一致', 'confirmPassword')
    }
    if (newPassword === currentPassword) {
      return failure('PASSWORD_UNCHANGED', '新密码不能与当前密码相同', 'newPassword')
    }
    if (!await verifyPassword(currentPassword, account.password_hash)) {
      return failure('INVALID_CREDENTIALS', '当前密码错误', 'currentPassword')
    }

    const nextHash = await hashPassword(newPassword)
    this.database.exec('BEGIN IMMEDIATE')
    try {
      const latest = this.readAccount()
      if (!latest || latest.password_version !== account.password_version) {
        this.database.exec('ROLLBACK')
        return failure('UNAUTHENTICATED', '登录状态已失效，请重新登录')
      }
      const updated = this.database.prepare(`
        UPDATE auth_user
        SET password_hash = ?, must_change_password = 0,
            password_version = password_version + 1, updated_at = ?
        WHERE id = 1 AND password_version = ?
      `).run(nextHash, new Date().toISOString(), account.password_version)
      if (updated.changes !== 1) throw new Error('Password version changed during update')
      this.database.exec('COMMIT')
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    }

    for (const webContentsId of [...this.sessions.keys()]) {
      if (webContentsId === sender.id) continue
      const other = this.sessions.get(webContentsId)
      this.removeSession(webContentsId)
      if (other) this.notify(other.sender, { status: 'unauthenticated' })
    }
    const latest = this.readAccount()!
    this.storeSession(sender, latest.password_version)
    const session: AuthenticatedSession = { status: 'authenticated', username: 'admin' }
    this.notify(sender, session)
    return { ok: true, value: session }
  }

  logout(sender: WebContents): { status: 'unauthenticated' } {
    this.removeSession(sender.id)
    const session = { status: 'unauthenticated' } as const
    this.notify(sender, session)
    return session
  }

  requireAuthenticated(sender: WebContents): void {
    const session = this.getSession(sender)
    if (session.status === 'authenticated') return
    this.notify(sender, session)
    if (session.status === 'password-change-required') {
      throw new Error('PASSWORD_CHANGE_REQUIRED: 请先修改初始密码')
    }
    throw new Error('UNAUTHENTICATED: 登录状态已失效，请重新登录')
  }

  hasAuthenticatedSession(): boolean {
    for (const { sender } of [...this.sessions.values()]) {
      if (this.getSession(sender).status === 'authenticated') return true
    }
    return false
  }
}

let activeService: AuthService | null = null

function getActiveService(): AuthService {
  if (!activeService) throw new Error('Authentication service is not initialized')
  return activeService
}

export function registerAuthHandlers(service: AuthService = new AuthService(getDatabase())): void {
  activeService = service
  ipcMain.handle(AUTH_CHANNELS.getSession, (event) => service.getSession(event.sender))
  ipcMain.handle(AUTH_CHANNELS.login, (event, input: unknown) => service.login(event.sender, input))
  ipcMain.handle(AUTH_CHANNELS.changePassword, (event, input: unknown) => service.changePassword(event.sender, input))
  ipcMain.handle(AUTH_CHANNELS.logout, (event) => service.logout(event.sender))
}

export function requireAuthenticatedSession(sender: WebContents): void {
  getActiveService().requireAuthenticated(sender)
}

export function hasAuthenticatedSession(): boolean {
  return getActiveService().hasAuthenticatedSession()
}
