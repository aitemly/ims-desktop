import type { DatabaseSync } from 'node:sqlite'
import { up as createAppMetadata } from './001-create-app-metadata'

interface Migration {
  version: number
  name: string
  up: (database: DatabaseSync) => void
}

const migrations: Migration[] = [
  {
    version: 1,
    name: 'create-app-metadata',
    up: createAppMetadata
  }
]

export function runMigrations(database: DatabaseSync): number {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `)

  const appliedRows = database
    .prepare('SELECT version FROM schema_migrations')
    .all() as Array<{ version: number }>
  const appliedVersions = new Set(appliedRows.map((row) => row.version))

  for (const migration of migrations) {
    if (appliedVersions.has(migration.version)) {
      continue
    }

    database.exec('BEGIN IMMEDIATE')

    try {
      migration.up(database)
      database
        .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, new Date().toISOString())
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw new Error(`Migration ${migration.version} (${migration.name}) failed`, { cause: error })
    }
  }

  const result = database
    .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
    .get() as { version: number }

  return result.version
}
