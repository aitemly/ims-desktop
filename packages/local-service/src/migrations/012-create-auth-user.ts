import type { DatabaseSync } from 'node:sqlite'
import { hashPasswordSync } from '../password.ts'

export function up(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS auth_user (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      username TEXT NOT NULL UNIQUE CHECK (username = 'admin'),
      password_hash TEXT NOT NULL,
      must_change_password INTEGER NOT NULL DEFAULT 1
        CHECK (must_change_password IN (0, 1)),
      password_version INTEGER NOT NULL DEFAULT 1
        CHECK (password_version > 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `)

  const now = new Date().toISOString()
  database.prepare(`
    INSERT INTO auth_user (
      id, username, password_hash, must_change_password,
      password_version, created_at, updated_at
    ) VALUES (1, 'admin', ?, 1, 1, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `).run(hashPasswordSync('123456'), now, now)
}
