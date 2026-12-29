import { DatabaseSync } from 'node:sqlite'
import { runAppStorageSchemaMigrations } from './schema'

let defaultAppDatabase: DatabaseSync | null = null
let defaultAppDatabasePath: string | null = null

/** 打开一个独立的应用配置库连接（仅建应用存储表，绝不触碰业务表迁移）。 */
export function openApplicationDatabase(filePath: string, options: { initializeSchema?: boolean } = {}): DatabaseSync {
  const database = new DatabaseSync(filePath)
  database.exec('PRAGMA foreign_keys = ON')
  database.exec('PRAGMA journal_mode = WAL')
  if (options.initializeSchema !== false) runAppStorageSchemaMigrations(database)
  return database
}

/** 注册全局默认应用库连接（供 IPC 注册默认参数与运行期读取使用）。 */
export function setDefaultApplicationDatabase(database: DatabaseSync, filePath: string): void {
  defaultAppDatabase = database
  defaultAppDatabasePath = filePath
}

export function getAppDatabase(): DatabaseSync {
  if (!defaultAppDatabase) {
    throw new Error('Application storage database is not initialized')
  }
  return defaultAppDatabase
}

export function getAppDatabasePath(): string | null {
  return defaultAppDatabasePath
}

export function closeDefaultApplicationDatabase(): void {
  const current = defaultAppDatabase
  defaultAppDatabase = null
  defaultAppDatabasePath = null
  if (current) {
    try { current.close() } catch { /* 已经关闭 */ }
  }
}
