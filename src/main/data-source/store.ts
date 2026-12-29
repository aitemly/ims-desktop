import type { DatabaseSync } from 'node:sqlite'
import type { DataSource } from '@ims/contracts'
import type { DataSourcePersistence } from './manager'

export const ACTIVE_DATA_SOURCE_KEY = 'active_data_source'

/**
 * 历史业务库 app_metadata 持久化（仅显式测试夹具使用；生产装配使用 ims-app.db 的 appStorage.dataSourcePersistence）。
 * 强制显式传入数据库连接，不隐式回退到本地业务库单例；`loadActive` 原样返回存储值，合法性由 DataSourceManager 判断。
 */
export function createAppMetadataDataSourcePersistence(database: DatabaseSync): DataSourcePersistence {
  if (!database) throw new Error('createAppMetadataDataSourcePersistence 必须显式传入数据库连接')
  return {
    loadActive: () => {
      const row = database
        .prepare('SELECT value FROM app_metadata WHERE key = ?')
        .get(ACTIVE_DATA_SOURCE_KEY) as { value: string } | undefined
      return row?.value ?? null
    },
    saveActive: (source: DataSource) => {
      database
        .prepare(`
          INSERT INTO app_metadata (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `)
        .run(ACTIVE_DATA_SOURCE_KEY, source)
    }
  }
}
