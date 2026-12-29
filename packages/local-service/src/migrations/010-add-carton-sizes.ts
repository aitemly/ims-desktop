import type { DatabaseSync } from 'node:sqlite'

export function up(database: DatabaseSync): void {
  database.exec(`
    ALTER TABLE goods ADD COLUMN carton_size TEXT NOT NULL DEFAULT '';
    ALTER TABLE goods_colors ADD COLUMN carton_size TEXT NOT NULL DEFAULT '';
  `)
}
