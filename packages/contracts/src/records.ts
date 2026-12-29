import type { ColorHexSource, ColorNameSource } from './goods.ts'

/**
 * 存储层记录类型（对应 SQLite 行字段与单位：unit_price_cents 为整数分、image_file 为文件名），
 * 与面向 UI 的 camelCase `Goods` / `Color` DTO（金额元、imageUrl 协议地址）分离。
 * 仅为类型声明，不包含任何数据库驱动或 Node 类型引用。
 */
export interface GoodsRecord {
  readonly id: number
  readonly name: string
  readonly article_number: string
  readonly image_file: string | null
  readonly unit_price_cents: number
  readonly carton_size: string
  readonly volume: number
  readonly capacity: number
  readonly weight: number
  readonly created_at: string
  readonly updated_at: string
}

export interface ColorRecord {
  readonly id: number
  readonly goods_id: number
  readonly code: string
  readonly color_name: string
  readonly color_name_source: ColorNameSource
  readonly color_hex: string
  readonly color_hex_source: ColorHexSource
  readonly image_file: string | null
  readonly sort_order: number
  readonly stock: number
  readonly unit_price_cents: number
  readonly weight: number
}
