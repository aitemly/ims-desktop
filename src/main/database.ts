import { app } from 'electron'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from './migrations'

export interface DatabaseInfo {
  filePath: string
  schemaVersion: number
}

let openDatabase: DatabaseSync | null = null

export function initializeDatabase(): DatabaseInfo {
  const filePath = join(app.getPath('userData'), 'ims-local.db')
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
    return { filePath, schemaVersion }
  } catch (error) {
    database.close()
    throw error
  }
}

export function getDatabase(): DatabaseSync {
  if (!openDatabase) {
    throw new Error('SQLite database is not initialized')
  }
  return openDatabase
}

export function closeDatabase(): void {
  if (openDatabase) {
    openDatabase.close()
    openDatabase = null
  }
}
