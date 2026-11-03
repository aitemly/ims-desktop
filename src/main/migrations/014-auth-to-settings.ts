import type { DatabaseSync } from 'node:sqlite'

/**
 * 从「首次强制改密」模型迁移到「登录开关」模型：
 * 1. 重建 auth_user：去掉 `CHECK (username = 'admin')` 与已退役的 must_change_password；
 * 2. 只保留用户真正设置过的凭据（must_change_password = 0），丢弃从未个性化的种子行；
 * 3. 保留凭据的安装写入 loginEnabled = true，避免把已设密码的用户静默降级为免登录。
 */
export function up(database: DatabaseSync): void {
  const now = new Date().toISOString()

  database.exec(`
    CREATE TABLE auth_user_v2 (
      id               INTEGER PRIMARY KEY CHECK (id = 1),
      username         TEXT NOT NULL CHECK (length(username) BETWEEN 1 AND 64),
      password_hash    TEXT NOT NULL,
      password_version INTEGER NOT NULL DEFAULT 1 CHECK (password_version > 0),
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    );
  `)

  database.exec(`
    INSERT INTO auth_user_v2 (id, username, password_hash, password_version, created_at, updated_at)
    SELECT id, username, password_hash, password_version, created_at, updated_at
    FROM auth_user
    WHERE must_change_password = 0;
  `)

  database.exec('DROP TABLE auth_user;')
  database.exec('ALTER TABLE auth_user_v2 RENAME TO auth_user;')

  database
    .prepare(`
      INSERT INTO app_settings (section, "key", value, updated_at)
      SELECT 'auth', 'loginEnabled', 'true', ?
      WHERE EXISTS (SELECT 1 FROM auth_user)
    `)
    .run(now)
}
