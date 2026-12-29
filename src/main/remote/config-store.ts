import type { DatabaseSync } from 'node:sqlite'
import { getAppDatabase } from '../app-storage/connection'
import { RemoteConfigurationError } from './errors'
import { normalizeRemoteServiceUrl } from './url'

const REMOTE_SECTION = 'remote'
const SERVICE_URL_KEY = 'serviceUrl'
const USERNAME_KEY = 'username'
const MAX_USERNAME_LENGTH = 128
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

export interface RemoteConnectionConfig {
  /** 规范化后的服务地址；空字符串表示尚未配置 */
  readonly serviceUrl: string
  /** 登录名提示，不是凭据 */
  readonly username: string
}

function normalizeUsername(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new RemoteConfigurationError('INVALID_REMOTE_USERNAME', '远端登录名格式不正确')
  }
  const username = value.trim()
  if (username.length > MAX_USERNAME_LENGTH || CONTROL_CHARACTERS.test(username)) {
    throw new RemoteConfigurationError('INVALID_REMOTE_USERNAME', '远端登录名格式不正确')
  }
  return username
}

function readStoredValue(database: DatabaseSync, key: string): unknown {
  const row = database
    .prepare('SELECT value FROM app_settings WHERE section = ? AND "key" = ?')
    .get(REMOTE_SECTION, key) as { value: string } | undefined
  if (!row) return undefined
  try {
    return JSON.parse(row.value) as unknown
  } catch {
    console.warn(`Ignoring invalid stored remote setting remote.${key}`)
    return undefined
  }
}

/**
 * 远端连接配置的唯一写入入口。
 *
 * 复用 `app_settings` 存储，但不属于通用设置注册表，因此不能经
 * `settings:update` 绕过连接校验。Token 永不写入这里。
 */
export class RemoteConnectionConfigStore {
  constructor(private readonly database: DatabaseSync) {}

  load(): RemoteConnectionConfig {
    const storedServiceUrl = readStoredValue(this.database, SERVICE_URL_KEY)
    let serviceUrl = ''
    if (storedServiceUrl !== undefined && storedServiceUrl !== '') {
      try {
        serviceUrl = normalizeRemoteServiceUrl(storedServiceUrl)
      } catch {
        console.warn('Ignoring invalid stored remote setting remote.serviceUrl')
      }
    }

    let username = ''
    try {
      username = normalizeUsername(readStoredValue(this.database, USERNAME_KEY))
    } catch {
      console.warn('Ignoring invalid stored remote setting remote.username')
    }

    return { serviceUrl, username: serviceUrl.length > 0 ? username : '' }
  }

  /** 原子保存完整连接配置；空地址会同时清空登录名提示。 */
  save(input: unknown): RemoteConnectionConfig {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      throw new RemoteConfigurationError('INVALID_REMOTE_URL', '远端连接配置格式不正确')
    }

    const { serviceUrl: rawServiceUrl, username: rawUsername } = input as Record<string, unknown>
    const raw = typeof rawServiceUrl === 'string' ? rawServiceUrl.trim() : rawServiceUrl
    const serviceUrl = raw === '' ? '' : normalizeRemoteServiceUrl(raw)
    const username = serviceUrl.length === 0 ? '' : normalizeUsername(rawUsername)
    const now = new Date().toISOString()

    this.database.exec('BEGIN IMMEDIATE')
    try {
      const upsert = this.database.prepare(`
        INSERT INTO app_settings (section, "key", value, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(section, "key") DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `)
      upsert.run(REMOTE_SECTION, SERVICE_URL_KEY, JSON.stringify(serviceUrl), now)
      upsert.run(REMOTE_SECTION, USERNAME_KEY, JSON.stringify(username), now)
      this.database.exec('COMMIT')
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    }

    return { serviceUrl, username }
  }
}

export function createRemoteConnectionConfigStore(database?: DatabaseSync): RemoteConnectionConfigStore {
  return new RemoteConnectionConfigStore(database ?? getAppDatabase())
}
