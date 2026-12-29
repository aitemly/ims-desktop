import type { DatabaseSync } from 'node:sqlite'

export const APP_STORAGE_SCHEMA_VERSION = 1
export const APP_STORAGE_DB_FILE = 'ims-app.db'
export const APP_STORAGE_MARKER_FILE = 'ims-app.migration.json'

export interface AppStorageMetaKey {
  readonly storeInstanceId: 'store_instance_id'
  readonly migrationCompleted: 'migration_completed'
  readonly sourceFingerprint: 'source_fingerprint'
  readonly sourceSchemaVersion: 'source_schema_version'
}

export const APP_STORAGE_META_KEYS: AppStorageMetaKey = {
  storeInstanceId: 'store_instance_id',
  migrationCompleted: 'migration_completed',
  sourceFingerprint: 'source_fingerprint',
  sourceSchemaVersion: 'source_schema_version'
}

/** 应用存储 schema 与业务库 001–014 迁移完全分离；仅建应用锁、应用设置、元数据与内部状态表。 */
export function runAppStorageSchemaMigrations(database: DatabaseSync): number {
  database.exec(`
    CREATE TABLE IF NOT EXISTS app_storage_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `)

  const row = database
    .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM app_storage_migrations')
    .get() as { version: number }
  if (row.version > APP_STORAGE_SCHEMA_VERSION) {
    throw new Error(`Application storage schema version ${row.version} is newer than supported ${APP_STORAGE_SCHEMA_VERSION}`)
  }

  if (row.version < 1) {
    database.exec('BEGIN IMMEDIATE')
    try {
      database.exec(`
        CREATE TABLE auth_user (
          id               INTEGER PRIMARY KEY CHECK (id = 1),
          username         TEXT NOT NULL CHECK (length(username) BETWEEN 1 AND 64),
          password_hash    TEXT NOT NULL,
          password_version INTEGER NOT NULL DEFAULT 1 CHECK (password_version > 0),
          created_at       TEXT NOT NULL,
          updated_at       TEXT NOT NULL
        );
        CREATE TABLE app_settings (
          section    TEXT NOT NULL CHECK (length(section) BETWEEN 1 AND 64),
          "key"      TEXT NOT NULL CHECK (length("key") BETWEEN 1 AND 64),
          value      TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (section, "key")
        );
        CREATE TABLE app_metadata (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE app_storage_meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `)
      database.prepare('INSERT INTO app_storage_migrations (version, name, applied_at) VALUES (1, ?, ?)')
        .run('create-app-storage', new Date().toISOString())
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
  }

  const verify = database
    .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM app_storage_migrations')
    .get() as { version: number }
  return verify.version
}

export function getAppStorageMeta(database: DatabaseSync, key: string): string | null {
  const table = database
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_storage_meta'`)
    .get()
  if (!table) return null
  const row = database.prepare('SELECT value FROM app_storage_meta WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value ?? null
}

export function getAppStorageSchemaVersion(database: DatabaseSync): number {
  const table = database
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_storage_migrations'`)
    .get()
  if (!table) return 0
  const row = database.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM app_storage_migrations').get() as { version: number }
  return row.version
}
