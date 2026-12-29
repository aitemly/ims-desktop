import type { DatabaseSync } from 'node:sqlite'

export function up(database: DatabaseSync): void {
  database.exec(`
    ALTER TABLE goods ADD COLUMN capacity INTEGER NOT NULL DEFAULT 0
      CHECK (typeof(capacity) = 'integer' AND capacity >= 0 AND capacity <= 9007199254740991);
    UPDATE goods SET volume = ROUND(volume / 1000000.0, 4);
    ALTER TABLE goods_colors DROP COLUMN carton_size;
    ALTER TABLE goods_colors DROP COLUMN volume;
  `)
}
