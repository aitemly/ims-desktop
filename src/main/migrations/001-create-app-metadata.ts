import type { DatabaseSync } from 'node:sqlite'

export function up(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE app_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)
}
