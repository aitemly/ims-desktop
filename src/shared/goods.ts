export interface ColorAttributes {
  readonly unitPrice: number
  readonly weight: number
}

export interface GoodsAttributes extends ColorAttributes {
  readonly cartonSize: string
  readonly volume: number
  /** Pieces per carton; zero means not configured. */
  readonly capacity: number
}

export type ColorHexSource = 'auto' | 'picker' | 'input'
export type ColorNameSource = 'auto' | 'input'

export interface Color extends ColorAttributes {
  readonly id: number
  readonly stock: number
  readonly code: string
  readonly colorName: string
  readonly colorNameSource: ColorNameSource
  readonly colorHex: string
  readonly colorHexSource: ColorHexSource
  readonly imageUrl: string | null
}

export interface Goods extends GoodsAttributes {
  readonly id: number
  /** 远端货品版本；本地模型保持可选兼容 */
  readonly version?: string
  readonly stock: number
  readonly name: string
  readonly articleNumber: string
  readonly imageUrl: string | null
  readonly colors: readonly Color[]
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ColorInput extends ColorAttributes {
  id?: number
  stock: number
  code: string
  colorName: string
  colorNameSource?: ColorNameSource
  colorHex: string
  colorHexSource?: ColorHexSource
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

export interface ColorStockInput {
  id: number
  stock: number
}

export type GoodsMutationResult =
  | { ok: true; goods: Goods }
  | { ok: false; message: string }

export const OUTCOME_UNKNOWN_CODE = 'OUTCOME_UNKNOWN'
export const OUTCOME_UNKNOWN_MESSAGE = '远端写入结果未确认，请恢复连接并刷新列表核对，确认前请勿重复提交'

/**
 * 判断跨 IPC 或直连抛出的错误是否为写入结果未知。
 * Electron IPC 只保留错误 message，因此同时识别错误码和固定提示语前缀。
 */
export function isOutcomeUnknownError(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const record = value as { code?: unknown; message?: unknown }
  if (record.code === OUTCOME_UNKNOWN_CODE) return true
  return typeof record.message === 'string' && record.message.includes('远端写入结果未确认')
}

export type GoodsUndoResult =
  | { ok: true; summary: string }
  | { ok: false; message: string }

export type GoodsSortField = 'articleNumber' | 'stock' | 'unitPrice' | 'updatedAt'

export type GoodsSortOrder = 'asc' | 'desc'

export interface GoodsSort {
  field: GoodsSortField
  order: GoodsSortOrder
}

export interface GoodsPageQuery {
  page: number
  pageSize: number
  keyword?: string
  sort?: GoodsSort
}

export interface GoodsOverview {
  total: number
  stock: number
  colors: number
  /** Cubic meters occupied by stock; null when no goods configures capacity. */
  stockVolume: number | null
  /** Cartons needed for the stock; null when no goods configures capacity. */
  stockCartons: number | null
  totalValueCents: string
}

export interface GoodsPage {
  items: Goods[]
  total: number
  page: number
  pageSize: number
  overview: GoodsOverview
}

export interface GoodsBridge {
  list(): Promise<Goods[]>
  listPage(query: GoodsPageQuery): Promise<GoodsPage>
  listCartonSizes(): Promise<string[]>
  create(input: GoodsInput): Promise<GoodsMutationResult>
  update(id: number, input: GoodsInput): Promise<GoodsMutationResult>
  updateStock(id: number, stocks: ColorStockInput[]): Promise<GoodsMutationResult>
  remove(id: number): Promise<void>
  removeMany(ids: number[]): Promise<void>
  undo(): Promise<GoodsUndoResult>
}

export const GOODS_CHANNELS = {
  list: 'goods:list',
  listPage: 'goods:list-page',
  listCartonSizes: 'goods:list-carton-sizes',
  create: 'goods:create',
  update: 'goods:update',
  updateStock: 'goods:update-stock',
  remove: 'goods:remove',
  removeMany: 'goods:remove-many',
  undo: 'goods:undo'
} as const

export const GOODS_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif'] as const
export const GOODS_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const DEFAULT_COLOR_HEX = '#000000'
export const MEASUREMENT_DECIMALS = 4
export const CARTON_SIZE_MAX_LENGTH = 100

const CARTON_SIZE_PATTERN = /^(?:\d+(?:\.\d{1,4})?|\.\d{1,4})\*(?:\d+(?:\.\d{1,4})?|\.\d{1,4})\*(?:\d+(?:\.\d{1,4})?|\.\d{1,4})$/

export function normalizeCartonSize(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().replace(/\s+/g, '').replace(/[xX×]/g, '*')
  if (normalized === '') return ''
  if (normalized.length > CARTON_SIZE_MAX_LENGTH || !CARTON_SIZE_PATTERN.test(normalized)) return null
  return normalized
}

export function volumeFromCartonSize(value: string): number | null {
  const normalized = normalizeCartonSize(value)
  if (normalized === null) return null
  if (normalized === '') return 0
  const volume = normalized.split('*').reduce((total, dimension) => total * Number(dimension), 1) / 1_000_000
  if (!Number.isFinite(volume) || volume > Number.MAX_SAFE_INTEGER) return null
  return Number(volume.toFixed(MEASUREMENT_DECIMALS))
}

export function cartonsForStock(stock: number, capacity: number): number | null {
  if (!Number.isSafeInteger(stock) || stock < 0 || !Number.isSafeInteger(capacity) || capacity <= 0) return null
  // Integer quotient + remainder avoids rounding at the safe-integer boundary.
  return Math.floor(stock / capacity) + (stock % capacity === 0 ? 0 : 1)
}
