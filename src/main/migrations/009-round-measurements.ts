import type { DatabaseSync } from 'node:sqlite'

export function up(database: DatabaseSync): void {
  database.exec(`
    UPDATE goods SET volume = ROUND(volume, 4), weight = ROUND(weight, 4);
    UPDATE goods_colors SET volume = ROUND(volume, 4), weight = ROUND(weight, 4);
  `)
}
