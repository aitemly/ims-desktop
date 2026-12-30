import type { DatabaseSync } from 'node:sqlite'

export function initializeAppSchema(database: DatabaseSync): void {
  database.exec(`
    BEGIN IMMEDIATE;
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
    PRAGMA user_version = 1;
    COMMIT;
  `)
}
