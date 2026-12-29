import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createAppMetadataDataSourcePersistence } from '../data-source/store'
import { initializeAppSchema } from './schema'

export type AppStorageHandle = ReturnType<typeof bootstrapApplicationStorage>

export function bootstrapApplicationStorage({ userDataDir }: { userDataDir: string }) {
  mkdirSync(userDataDir, { recursive: true })
  const filePath = join(userDataDir, 'ims-app.db')
  const fresh = !existsSync(filePath)
  let database: DatabaseSync | undefined
  let lockRecoveryMessage: string | null = null
  try {
    database = new DatabaseSync(filePath)
    if (fresh) initializeAppSchema(database)
    if (database.prepare('PRAGMA user_version').get()?.user_version !== 1 ||
        database.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') {
      throw new Error('应用配置库版本或完整性异常')
    }
    const account = database.prepare('SELECT username, password_hash, password_version FROM auth_user WHERE id = 1').get()
    const lock = database.prepare("SELECT value FROM app_settings WHERE section = 'auth' AND key = 'loginEnabled'").get()
    if (lock && !(lock.value === 'false' || (lock.value === 'true' && account))) {
      throw new Error('应用锁配置异常')
    }
    database.prepare('SELECT key, value FROM app_metadata LIMIT 1').get()
    database.exec('PRAGMA journal_mode = WAL')
  } catch (error) {
    database?.close()
    console.error('Cannot open application settings:', error)
    // 保留故障文件。临时配置仅供宿主显示锁定页面，业务入口由 AuthService 拒绝。
    lockRecoveryMessage = '无法读取应用配置库，请修复 ims-app.db 后重启。'
    database = new DatabaseSync(':memory:')
    initializeAppSchema(database)
  }
  const connection = database
  return {
    database, filePath, lockRecoveryMessage,
    dataSourcePersistence: createAppMetadataDataSourcePersistence(database),
    close: () => connection.close()
  }
}
