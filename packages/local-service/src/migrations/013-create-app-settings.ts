import type { DatabaseSync } from 'node:sqlite'

/**
 * 全局设置存储：每行一个「节 + 字段」，值统一是 JSON 文本。
 * 只存覆盖值，默认值在 `src/main/settings/registry.ts`；新增设置项不需要写迁移。
 */
export function up(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      section    TEXT NOT NULL CHECK (length(section) BETWEEN 1 AND 64),
      "key"      TEXT NOT NULL CHECK (length("key") BETWEEN 1 AND 64),
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (section, "key")
    );
  `)
}
