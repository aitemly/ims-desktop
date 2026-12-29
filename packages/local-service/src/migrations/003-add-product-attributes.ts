import type { DatabaseSync } from 'node:sqlite'

export function up(database: DatabaseSync): void {
  database.exec(`
    ALTER TABLE products ADD COLUMN unit_price_cents INTEGER NOT NULL DEFAULT 0
      CHECK (typeof(unit_price_cents) = 'integer' AND unit_price_cents >= 0);
    ALTER TABLE products ADD COLUMN volume REAL NOT NULL DEFAULT 0 CHECK (volume >= 0);
    ALTER TABLE products ADD COLUMN weight REAL NOT NULL DEFAULT 0 CHECK (weight >= 0);

    ALTER TABLE product_skus ADD COLUMN stock INTEGER NOT NULL DEFAULT 0
      CHECK (typeof(stock) = 'integer' AND stock >= 0);
    ALTER TABLE product_skus ADD COLUMN unit_price_cents INTEGER NOT NULL DEFAULT 0
      CHECK (typeof(unit_price_cents) = 'integer' AND unit_price_cents >= 0);
    ALTER TABLE product_skus ADD COLUMN volume REAL NOT NULL DEFAULT 0 CHECK (volume >= 0);
    ALTER TABLE product_skus ADD COLUMN weight REAL NOT NULL DEFAULT 0 CHECK (weight >= 0);
  `)
}
