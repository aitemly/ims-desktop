import { app } from 'electron'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from './migrations'
import { emptyGoodsImageTrash } from './goods-images'

export interface DatabaseInfo {
  filePath: string
  schemaVersion: number
}

let openDatabase: DatabaseSync | null = null
let openSchemaVersion = 0

export function initializeDatabase(): DatabaseInfo {
  const filePath = join(app.getPath('userData'), 'ims-local.db')
  if (openDatabase) return { filePath, schemaVersion: openSchemaVersion }
  mkdirSync(dirname(filePath), { recursive: true })

  const database = new DatabaseSync(filePath)

  try {
    database.exec('PRAGMA foreign_keys = ON')
    database.exec('PRAGMA journal_mode = WAL')

    const schemaVersion = runMigrations(database)
    const openedAt = new Date().toISOString()

    database
      .prepare(`
        INSERT INTO app_metadata (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `)
      .run('last_opened_at', openedAt)

    const storedRow = database
      .prepare('SELECT value FROM app_metadata WHERE key = ?')
      .get('last_opened_at') as { value: string } | undefined

    if (storedRow?.value !== openedAt) {
      throw new Error('SQLite read-back verification failed')
    }

    openDatabase = database
    openSchemaVersion = schemaVersion
    // 本地业务库首次启用时才清理上一次会话遗留的图片回收区（纯远端启动绝不触碰）
    emptyGoodsImageTrash()
    return { filePath, schemaVersion }
  } catch (error) {
    database.close()
    throw error
  }
}

// 懒初始化：应用启动不再强制打开业务库，只有首次真实本地业务访问才创建/迁移 ims-local.db
export function getDatabase(): DatabaseSync {
  if (!openDatabase) initializeDatabase()
  return openDatabase!
}

export function isBusinessDatabaseOpen(): boolean {
  return openDatabase !== null
}

export function closeDatabase(): void {
  if (openDatabase) {
    openDatabase.close()
    openDatabase = null
  }
}
