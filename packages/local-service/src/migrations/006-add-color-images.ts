import type { DatabaseSync } from 'node:sqlite'

export function up(database: DatabaseSync): void {
  database.exec('ALTER TABLE goods_colors ADD COLUMN image_file TEXT')
}
