import {
  OUTCOME_UNKNOWN_CODE,
  OUTCOME_UNKNOWN_MESSAGE,
  isOutcomeUnknownError,
  toContractError,
  type ContractResult
} from './api.ts'

export { OUTCOME_UNKNOWN_CODE, OUTCOME_UNKNOWN_MESSAGE, isOutcomeUnknownError }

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

/** UI 使用的货品颜色视图 DTO（与 SQLite 行结构分离） */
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

/** UI 使用的货品视图 DTO（版本字段仅远端存在，本地保持可选兼容） */
export interface Goods extends GoodsAttributes {
  readonly id: number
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
  return Math.floor(stock / capacity) + (stock % capacity === 0 ? 0 : 1)
}

/** 旧 GoodsMutationResult → 统一 ContractResult<Goods> */
export function fromGoodsMutationResult(result: GoodsMutationResult): ContractResult<Goods> {
  if (result.ok) return { ok: true, value: result.goods }
  return { ok: false, error: toContractError({ message: result.message }, { code: 'GOODS_MUTATION_FAILED' }) }
}

/** 旧 GoodsUndoResult → 统一 ContractResult<string>（value 为撤销摘要） */
export function fromGoodsUndoResult(result: GoodsUndoResult): ContractResult<string> {
  if (result.ok) return { ok: true, value: result.summary }
  return { ok: false, error: toContractError({ message: result.message }, { code: 'GOODS_UNDO_FAILED' }) }
}

const GOODS_IMAGE_FILE_NAME_PATTERN = new RegExp(`^[0-9a-f-]{36}\\.(${GOODS_IMAGE_EXTENSIONS.join('|')})$`)

export function goodsImageUrl(fileName: string): string {
  return `ims-image://local/${fileName}`
}

export function isGoodsImageFileName(fileName: string): boolean {
  return GOODS_IMAGE_FILE_NAME_PATTERN.test(fileName)
}

export function goodsImageFileName(url: string): string {
  if (!url.startsWith('ims-image://local/')) throw new Error('图片地址无效')
  const fileName = url.slice('ims-image://local/'.length)
  if (!GOODS_IMAGE_FILE_NAME_PATTERN.test(fileName)) throw new Error('图片地址无效')
  return fileName
}
