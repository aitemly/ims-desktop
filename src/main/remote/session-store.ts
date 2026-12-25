import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { RemoteConfigurationError } from './errors'
import { normalizeRemoteServiceUrl } from './url'

export const REMOTE_SESSION_FILE_NAME = 'remote-session.enc'

const MAX_TOKEN_LENGTH = 4096
const MAX_USERNAME_LENGTH = 128
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

export interface RemoteSession {
  readonly serviceUrl: string
  readonly username: string
  /** 仅保存在主进程内存与 safeStorage 加密文件中 */
  readonly token: string
  /** 规范化后的 ISO 8601 时间 */
  readonly expiresAt: string
}

/** Electron safeStorage 的最小能力面，便于在 Node 测试中注入。 */
export interface SecureStorage {
  isEncryptionAvailable(): boolean
  getSelectedStorageBackend?(): string
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

export type SessionPersistenceStatus =
  | { readonly available: true }
  | { readonly available: false; readonly reason: 'UNAVAILABLE' | 'BASIC_TEXT' | 'UNKNOWN_BACKEND' }

export type SessionSaveResult =
  | { readonly persisted: true }
  | { readonly persisted: false; readonly reason: 'UNAVAILABLE' | 'WRITE_FAILED' }

export interface RemoteSessionStoreOptions {
  readonly directory: string
  readonly secureStorage: SecureStorage
  readonly now?: () => number
  /** 仅用于测试平台差异；生产默认使用当前进程平台 */
  readonly platform?: NodeJS.Platform
}

function invalidSession(): RemoteConfigurationError {
  return new RemoteConfigurationError('INVALID_REMOTE_SESSION', '远端会话格式不正确')
}

async function removeIfPresent(path: string): Promise<void> {
  try {
    await rm(path, { force: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
  }
}

function normalizeSession(value: unknown, now: number): RemoteSession {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalidSession()
  const { serviceUrl, username, token, expiresAt } = value as Record<string, unknown>

  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH || CONTROL_CHARACTERS.test(token)) {
    throw invalidSession()
  }
  if (typeof username !== 'string' || username.length === 0 || username.length > MAX_USERNAME_LENGTH || CONTROL_CHARACTERS.test(username)) {
    throw invalidSession()
  }
  if (typeof expiresAt !== 'string') throw invalidSession()

  const expiresAtMs = Date.parse(expiresAt)
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) throw invalidSession()

  let normalizedServiceUrl: string
  try {
    normalizedServiceUrl = normalizeRemoteServiceUrl(serviceUrl)
  } catch {
    throw invalidSession()
  }

  return {
    serviceUrl: normalizedServiceUrl,
    username,
    token,
    expiresAt: new Date(expiresAtMs).toISOString()
  }
}

/**
 * 远端会话：完整 Token 只存在于主进程内存和 safeStorage 加密文件。
 * 无法安全持久化时退化为仅内存，绝不回退为明文文件或 SQLite 字段。
 */
export class RemoteSessionStore {
  private session: RemoteSession | null = null
  private readonly filePath: string
  private readonly now: () => number
  private readonly platform: NodeJS.Platform

  constructor(private readonly options: RemoteSessionStoreOptions) {
    this.filePath = join(options.directory, REMOTE_SESSION_FILE_NAME)
    this.now = options.now ?? Date.now
    this.platform = options.platform ?? process.platform
  }

  getPersistenceStatus(): SessionPersistenceStatus {
    try {
      if (!this.options.secureStorage.isEncryptionAvailable()) return { available: false, reason: 'UNAVAILABLE' }
      if (this.platform === 'linux') {
        const backend = this.options.secureStorage.getSelectedStorageBackend?.()
        if (backend === 'basic_text') return { available: false, reason: 'BASIC_TEXT' }
        if (backend === undefined || backend === 'unknown') return { available: false, reason: 'UNKNOWN_BACKEND' }
      }
      return { available: true }
    } catch {
      return { available: false, reason: 'UNAVAILABLE' }
    }
  }

  /** 返回未过期的内存会话；发现过期时立即作废并清理加密文件。 */
  get(): RemoteSession | null {
    if (this.session && Date.parse(this.session.expiresAt) <= this.now()) {
      this.session = null
      void this.clear().catch(() => console.warn('Failed to clear the expired remote session'))
    }
    return this.session
  }

  getAccessToken(): string | null {
    return this.get()?.token ?? null
  }

  /**
   * 从加密文件恢复会话。配置地址不一致、格式损坏或已经过期时，
   * 一律删除本机会话且不发出网络请求。
   */
  async restore(expectedServiceUrl: string): Promise<RemoteSession | null> {
    const expected = expectedServiceUrl.length === 0 ? '' : normalizeRemoteServiceUrl(expectedServiceUrl)
    const current = this.get()
    if (current) {
      if (current.serviceUrl !== expected) {
        await this.clear()
        return null
      }
      return current
    }

    const status = this.getPersistenceStatus()
    if (!status.available) return null

    let encrypted: Buffer
    try {
      if (this.platform !== 'win32') {
        const metadata = await stat(this.filePath)
        if ((metadata.mode & 0o077) !== 0) {
          await this.clear()
          return null
        }
      }
      encrypted = await readFile(this.filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }

    try {
      const parsed: unknown = JSON.parse(this.options.secureStorage.decryptString(encrypted))
      const restored = normalizeSession(parsed, this.now())
      if (restored.serviceUrl !== expected) {
        await this.clear()
        return null
      }
      this.session = restored
      return restored
    } catch (error) {
      await this.clear()
      if (error instanceof RemoteConfigurationError) return null
      console.warn('Ignoring an unreadable encrypted remote session')
      return null
    }
  }

  /** 保存内存会话，并在安全存储可用时原子替换加密文件。 */
  async save(input: unknown): Promise<SessionSaveResult> {
    const session = normalizeSession(input, this.now())
    this.session = session

    const status = this.getPersistenceStatus()
    if (!status.available) {
      return this.removePersistedFile('UNAVAILABLE')
    }

    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`
    try {
      const encrypted = this.options.secureStorage.encryptString(JSON.stringify(session))
      await mkdir(this.options.directory, { recursive: true, mode: 0o700 })
      const handle = await open(temporaryPath, 'wx', 0o600)
      try {
        await handle.writeFile(encrypted)
        await handle.sync()
      } finally {
        await handle.close()
      }
      // rename 在同一目录内原子替换旧文件；不先删除旧文件，避免崩溃时出现无会话窗口。
      await rename(temporaryPath, this.filePath)
      return { persisted: true }
    } catch {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
      // 新会话未能落盘时不能保留旧 Token，否则重启后会恢复一个已不应使用的会话。
      await rm(this.filePath, { force: true }).catch(() => undefined)
      console.warn('Failed to persist the encrypted remote session; keeping it in memory only')
      return { persisted: false, reason: 'WRITE_FAILED' }
    }
  }

  /** 清除内存与磁盘会话；文件删除失败必须向调用方报告。 */
  async clear(): Promise<void> {
    this.session = null
    await removeIfPresent(this.filePath)
  }

  private async removePersistedFile(reason: 'UNAVAILABLE'): Promise<SessionSaveResult> {
    try {
      await removeIfPresent(this.filePath)
      return { persisted: false, reason }
    } catch {
      console.warn('Failed to remove a stale encrypted remote session')
      return { persisted: false, reason: 'WRITE_FAILED' }
    }
  }
}
