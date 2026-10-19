import type { DatabaseSync } from 'node:sqlite'

// 历史迁移保持不变，原地更名以保留颜色记录、库存及唯一约束。
export function up(database: DatabaseSync): void {
  database.exec(`
    ALTER TABLE goods_skus RENAME TO goods_colors;
    DROP INDEX idx_goods_skus_goods_id;
    CREATE INDEX idx_goods_colors_goods_id ON goods_colors(goods_id);
  `)
}
