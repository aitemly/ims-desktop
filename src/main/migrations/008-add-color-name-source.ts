import type { DatabaseSync } from 'node:sqlite'

export function up(database: DatabaseSync): void {
  database.exec(`ALTER TABLE goods_colors ADD COLUMN color_name_source TEXT NOT NULL DEFAULT 'input'
    CHECK (color_name_source IN ('auto', 'input'))`)
  // Preserve existing names. Empty names can be filled during subsequent color generation.
  database.exec("UPDATE goods_colors SET color_name_source = 'auto' WHERE trim(color_name) = ''")
}
