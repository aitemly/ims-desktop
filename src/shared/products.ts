export interface Sku {
  readonly id: number
  readonly code: string
  readonly colorName: string
  readonly colorHex: string
}

export interface Product {
  readonly id: number
  readonly name: string
  readonly articleNumber: string
  readonly imageUrl: string | null
  readonly skus: readonly Sku[]
  readonly createdAt: string
  readonly updatedAt: string
}

export interface SkuInput {
  code: string
  colorName: string
  colorHex: string
}

export type ProductImageChange =
  | { kind: 'keep' }
  | { kind: 'remove' }
  | { kind: 'replace'; extension: string; data: Uint8Array }

export interface ProductInput {
  name: string
  articleNumber: string
  image: ProductImageChange
  skus: SkuInput[]
}

export type ProductMutationResult =
  | { ok: true; product: Product }
  | { ok: false; message: string }

export interface ProductBridge {
  list(): Promise<Product[]>
  create(input: ProductInput): Promise<ProductMutationResult>
  update(id: number, input: ProductInput): Promise<ProductMutationResult>
  remove(id: number): Promise<void>
}

export const PRODUCT_CHANNELS = {
  list: 'products:list',
  create: 'products:create',
  update: 'products:update',
  remove: 'products:remove'
} as const

export const PRODUCT_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif'] as const
export const PRODUCT_IMAGE_MAX_BYTES = 10 * 1024 * 1024
