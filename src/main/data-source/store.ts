import type { DatabaseSync } from 'node:sqlite'
import type { DataSource } from '@ims/contracts'
import type { DataSourcePersistence } from '@ims/adapter/router'

export const ACTIVE_DATA_SOURCE_KEY = 'active_data_source'

export function createAppMetadataDataSourcePersistence(database: DatabaseSync): DataSourcePersistence {
  if (!database) throw new Error('createAppMetadataDataSourcePersistence 必须显式传入数据库连接')
  return {
    loadActive: async () => {
      const row = database
        .prepare('SELECT value FROM app_metadata WHERE key = ?')
        .get(ACTIVE_DATA_SOURCE_KEY) as { value: string } | undefined
      return row?.value ?? null
    },
    saveActive: async (source: DataSource) => {
      database
        .prepare(`
          INSERT INTO app_metadata (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `)
        .run(ACTIVE_DATA_SOURCE_KEY, source)
    }
  }
}
