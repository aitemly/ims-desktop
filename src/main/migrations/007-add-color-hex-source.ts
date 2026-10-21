import type { DatabaseSync } from 'node:sqlite'

export function up(database: DatabaseSync): void {
  // Existing records have no reliable provenance. Preserve them as manual values.
  database.exec(`ALTER TABLE goods_colors ADD COLUMN color_hex_source TEXT NOT NULL DEFAULT 'input'
    CHECK (color_hex_source IN ('auto', 'picker', 'input'))`)
}
