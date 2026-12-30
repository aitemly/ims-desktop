import type { DatabaseSync } from 'node:sqlite'

export function initializeCatalog(database: DatabaseSync): number {
  const version = database.prepare('PRAGMA user_version').get()!.user_version
  if (version === 1) return 1
  if (version !== 0) throw new Error('不支持的货品库版本')
  database.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE app_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE goods (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      article_number TEXT NOT NULL UNIQUE,
      image_file TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      unit_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (typeof(unit_price_cents) = 'integer' AND unit_price_cents >= 0),
      volume REAL NOT NULL DEFAULT 0 CHECK (volume >= 0),
      weight REAL NOT NULL DEFAULT 0 CHECK (weight >= 0),
      carton_size TEXT NOT NULL DEFAULT '',
      capacity INTEGER NOT NULL DEFAULT 0 CHECK (typeof(capacity) = 'integer' AND capacity BETWEEN 0 AND 9007199254740991)
    );
    CREATE TABLE goods_colors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      goods_id INTEGER NOT NULL REFERENCES goods(id) ON DELETE CASCADE,
      code TEXT NOT NULL UNIQUE,
      color_name TEXT NOT NULL,
      color_hex TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      stock INTEGER NOT NULL DEFAULT 0 CHECK (typeof(stock) = 'integer' AND stock >= 0),
      unit_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (typeof(unit_price_cents) = 'integer' AND unit_price_cents >= 0),
      weight REAL NOT NULL DEFAULT 0 CHECK (weight >= 0),
      image_file TEXT,
      color_hex_source TEXT NOT NULL DEFAULT 'input' CHECK (color_hex_source IN ('auto', 'picker', 'input')),
      color_name_source TEXT NOT NULL DEFAULT 'input' CHECK (color_name_source IN ('auto', 'input'))
    );
    CREATE INDEX idx_goods_colors_goods_id ON goods_colors(goods_id);
    PRAGMA user_version = 1;
    COMMIT;
  `)
  return 1
}
