import type { DatabaseSync } from 'node:sqlite'

// 保留历史迁移，通过新版本原地更名，继续保留记录、主键及外键关系。
export function up(database: DatabaseSync): void {
  database.exec(`
    ALTER TABLE products RENAME TO goods;
    ALTER TABLE product_skus RENAME TO goods_skus;
    ALTER TABLE goods_skus RENAME COLUMN product_id TO goods_id;

    DROP INDEX idx_product_skus_product_id;
    CREATE INDEX idx_goods_skus_goods_id ON goods_skus(goods_id);
  `)
}
