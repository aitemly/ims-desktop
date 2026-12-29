import type { DatabaseSync } from 'node:sqlite'
import type { DataSource } from '../../shared/data-source'
import { getDatabase } from '../database'
import type { DataSourcePersistence } from './manager'

export const ACTIVE_DATA_SOURCE_KEY = 'active_data_source'

/**
 * 生产持久化：复用既有 `app_metadata` 键值表，不新增迁移。
 * `loadActive` 原样返回存储值，是否合法由 DataSourceManager 判断。
 */
export function createAppMetadataDataSourcePersistence(database?: DatabaseSync): DataSourcePersistence {
  const resolveDb = () => database ?? getDatabase()
  return {
    loadActive: () => {
      const row = resolveDb()
        .prepare('SELECT value FROM app_metadata WHERE key = ?')
        .get(ACTIVE_DATA_SOURCE_KEY) as { value: string } | undefined
      return row?.value ?? null
    },
    saveActive: (source: DataSource) => {
      resolveDb()
        .prepare(`
          INSERT INTO app_metadata (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `)
        .run(ACTIVE_DATA_SOURCE_KEY, source)
    }
  }
}
