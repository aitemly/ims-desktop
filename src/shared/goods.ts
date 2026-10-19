export interface GoodsAttributes {
  readonly unitPrice: number
  readonly volume: number
  readonly weight: number
}

export interface Color extends GoodsAttributes {
  readonly id: number
  readonly stock: number
  readonly code: string
  readonly colorName: string
  readonly colorHex: string
  readonly imageUrl: string | null
}

export interface Goods extends GoodsAttributes {
  readonly id: number
  readonly stock: number
  readonly name: string
  readonly articleNumber: string
  readonly imageUrl: string | null
  readonly colors: readonly Color[]
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ColorInput extends GoodsAttributes {
  id?: number
  stock: number
  code: string
  colorName: string
  colorHex: string
  image?: GoodsImageChange
}

export type GoodsImageChange =
  | { kind: 'keep' }
  | { kind: 'remove' }
  | { kind: 'replace'; extension: string; data: Uint8Array }

export interface GoodsInput extends GoodsAttributes {
  name: string
  articleNumber: string
  image: GoodsImageChange
  colors: ColorInput[]
}

export type GoodsMutationResult =
  | { ok: true; goods: Goods }
  | { ok: false; message: string }

export interface GoodsBridge {
  list(): Promise<Goods[]>
  create(input: GoodsInput): Promise<GoodsMutationResult>
  update(id: number, input: GoodsInput): Promise<GoodsMutationResult>
  remove(id: number): Promise<void>
}

export const GOODS_CHANNELS = {
  list: 'goods:list',
  create: 'goods:create',
  update: 'goods:update',
  remove: 'goods:remove'
} as const

export const GOODS_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif'] as const
export const GOODS_IMAGE_MAX_BYTES = 10 * 1024 * 1024
