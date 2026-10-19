import { ipcMain } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import {
  PRODUCT_CHANNELS,
  PRODUCT_IMAGE_EXTENSIONS,
  PRODUCT_IMAGE_MAX_BYTES,
  type Product,
  type ProductImageChange,
  type ProductInput,
  type ProductMutationResult,
  type Sku,
  type SkuInput
} from '../shared/products'
import { getDatabase } from './database'
import { deleteProductImage, productImageUrl, saveProductImage } from './product-images'

interface ProductRow {
  id: number
  name: string
  article_number: string
  image_file: string | null
  created_at: string
  updated_at: string
}

interface SkuRow {
  id: number
  product_id: number
  code: string
  color_name: string
  color_hex: string
}

class ProductValidationError extends Error {}

const PRODUCT_COLUMNS = 'id, name, article_number, image_file, created_at, updated_at'
const SKU_COLUMNS = 'id, product_id, code, color_name, color_hex'
const COLOR_HEX_PATTERN = /^#[0-9a-fA-F]{6}$/

function toSku(row: SkuRow): Sku {
  return { id: row.id, code: row.code, colorName: row.color_name, colorHex: row.color_hex }
}

function toProduct(row: ProductRow, skus: Sku[]): Product {
  return {
    id: row.id,
    name: row.name,
    articleNumber: row.article_number,
    imageUrl: row.image_file ? productImageUrl(row.image_file) : null,
    skus,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function listProducts(database: DatabaseSync): Product[] {
  const productRows = database
    .prepare(`SELECT ${PRODUCT_COLUMNS} FROM products ORDER BY updated_at DESC, id DESC`)
    .all() as unknown as ProductRow[]
  const skuRows = database
    .prepare(`SELECT ${SKU_COLUMNS} FROM product_skus ORDER BY product_id, sort_order`)
    .all() as unknown as SkuRow[]

  const skusByProduct = new Map<number, Sku[]>()
  for (const row of skuRows) {
    const skus = skusByProduct.get(row.product_id) ?? []
    skus.push(toSku(row))
    skusByProduct.set(row.product_id, skus)
  }

  return productRows.map((row) => toProduct(row, skusByProduct.get(row.id) ?? []))
}

function getProduct(database: DatabaseSync, id: number): Product {
  const row = database.prepare(`SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = ?`).get(id) as unknown as
    | ProductRow
    | undefined
  if (!row) {
    throw new ProductValidationError('商品不存在或已被删除')
  }
  const skuRows = database
    .prepare(`SELECT ${SKU_COLUMNS} FROM product_skus WHERE product_id = ? ORDER BY sort_order`)
    .all(id) as unknown as SkuRow[]
  return toProduct(row, skuRows.map(toSku))
}

function requireText(value: unknown, label: string, maxLength: number): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) {
    throw new ProductValidationError(`${label}不能为空`)
  }
  if (text.length > maxLength) {
    throw new ProductValidationError(`${label}不能超过 ${maxLength} 个字符`)
  }
  return text
}

function requireId(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new ProductValidationError('商品 ID 无效')
  }
  return value as number
}

function normalizeImage(value: unknown): ProductImageChange {
  const image = value as Partial<{ kind: string; extension: unknown; data: unknown }> | null
  if (image?.kind === 'keep' || image?.kind === 'remove') {
    return { kind: image.kind }
  }
  if (image?.kind !== 'replace') {
    throw new ProductValidationError('主图参数无效')
  }

  const extension = typeof image.extension === 'string' ? image.extension.toLowerCase() : ''
  if (!(PRODUCT_IMAGE_EXTENSIONS as readonly string[]).includes(extension)) {
    throw new ProductValidationError(`主图仅支持 ${PRODUCT_IMAGE_EXTENSIONS.join('、')} 格式`)
  }
  if (!(image.data instanceof Uint8Array) || image.data.byteLength === 0) {
    throw new ProductValidationError('主图文件为空')
  }
  if (image.data.byteLength > PRODUCT_IMAGE_MAX_BYTES) {
    throw new ProductValidationError(`主图不能超过 ${PRODUCT_IMAGE_MAX_BYTES / 1024 / 1024} MB`)
  }
  return { kind: 'replace', extension, data: image.data }
}

function normalizeSkus(value: unknown): SkuInput[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ProductValidationError('至少需要一个 SKU')
  }

  const codes = new Set<string>()
  return value.map((item: Partial<Record<keyof SkuInput, unknown>>, index) => {
    const label = `第 ${index + 1} 个 SKU 的`
    const code = requireText(item?.code, `${label}编码`, 100)
    const colorName = requireText(item?.colorName, `${label}颜色名称`, 50)
    const colorHex = typeof item?.colorHex === 'string' ? item.colorHex.trim() : ''

    if (!COLOR_HEX_PATTERN.test(colorHex)) {
      throw new ProductValidationError(`${label}色值格式应为 #RRGGBB`)
    }
    if (codes.has(code)) {
      throw new ProductValidationError(`SKU 编码重复：${code}`)
    }
    codes.add(code)
    return { code, colorName, colorHex: colorHex.toUpperCase() }
  })
}

function normalizeInput(value: unknown): ProductInput {
  const input = value as Partial<Record<keyof ProductInput, unknown>> | null
  return {
    name: requireText(input?.name, '商品名称', 200),
    articleNumber: requireText(input?.articleNumber, '货号', 100),
    image: normalizeImage(input?.image),
    skus: normalizeSkus(input?.skus)
  }
}

function inTransaction<T>(database: DatabaseSync, work: () => T): T {
  database.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    database.exec('COMMIT')
    return result
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

function assertNoConflicts(database: DatabaseSync, input: ProductInput, productId: number | null): void {
  const articleOwner = database
    .prepare('SELECT id FROM products WHERE article_number = ? AND id IS NOT ?')
    .get(input.articleNumber, productId)
  if (articleOwner) {
    throw new ProductValidationError(`货号已存在：${input.articleNumber}`)
  }

  const findSkuOwner = database.prepare('SELECT id FROM product_skus WHERE code = ? AND product_id IS NOT ?')
  for (const sku of input.skus) {
    if (findSkuOwner.get(sku.code, productId)) {
      throw new ProductValidationError(`SKU 编码已被其他商品使用：${sku.code}`)
    }
  }
}

function insertSkus(database: DatabaseSync, productId: number, skus: SkuInput[]): void {
  const insert = database.prepare(
    'INSERT INTO product_skus (product_id, code, color_name, color_hex, sort_order) VALUES (?, ?, ?, ?, ?)'
  )
  skus.forEach((sku, index) => {
    insert.run(productId, sku.code, sku.colorName, sku.colorHex, index)
  })
}

async function saveImageIfReplaced(image: ProductImageChange): Promise<string | null> {
  return image.kind === 'replace' ? saveProductImage(image.extension, image.data) : null
}

async function createProduct(input: ProductInput): Promise<Product> {
  const database = getDatabase()
  const newImageFile = await saveImageIfReplaced(input.image)
  let id: number

  try {
    id = inTransaction(database, () => {
      assertNoConflicts(database, input, null)
      const now = new Date().toISOString()
      const result = database
        .prepare(
          'INSERT INTO products (name, article_number, image_file, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
        )
        .run(input.name, input.articleNumber, newImageFile, now, now)
      const productId = Number(result.lastInsertRowid)
      insertSkus(database, productId, input.skus)
      return productId
    })
  } catch (error) {
    if (newImageFile) {
      await deleteProductImage(newImageFile)
    }
    throw error
  }

  return getProduct(database, id)
}

async function updateProduct(id: number, input: ProductInput): Promise<Product> {
  const database = getDatabase()
  const newImageFile = await saveImageIfReplaced(input.image)
  let previousImageFile: string | null

  try {
    // 旧图在事务内读取，避免与并发保存交错时误删或遗留文件
    previousImageFile = inTransaction(database, () => {
      const existing = database.prepare('SELECT image_file FROM products WHERE id = ?').get(id) as unknown as
        | Pick<ProductRow, 'image_file'>
        | undefined
      if (!existing) {
        throw new ProductValidationError('商品不存在或已被删除')
      }
      assertNoConflicts(database, input, id)

      const nextImageFile =
        input.image.kind === 'replace' ? newImageFile : input.image.kind === 'remove' ? null : existing.image_file
      database
        .prepare('UPDATE products SET name = ?, article_number = ?, image_file = ?, updated_at = ? WHERE id = ?')
        .run(input.name, input.articleNumber, nextImageFile, new Date().toISOString(), id)
      database.prepare('DELETE FROM product_skus WHERE product_id = ?').run(id)
      insertSkus(database, id, input.skus)

      return existing.image_file !== nextImageFile ? existing.image_file : null
    })
  } catch (error) {
    if (newImageFile) {
      await deleteProductImage(newImageFile)
    }
    throw error
  }

  if (previousImageFile) {
    await deleteProductImage(previousImageFile)
  }
  return getProduct(database, id)
}

async function removeProduct(id: number): Promise<void> {
  const database = getDatabase()
  const imageFile = inTransaction(database, () => {
    const existing = database.prepare('SELECT image_file FROM products WHERE id = ?').get(id) as unknown as
      | Pick<ProductRow, 'image_file'>
      | undefined
    database.prepare('DELETE FROM products WHERE id = ?').run(id)
    return existing?.image_file ?? null
  })

  if (imageFile) {
    await deleteProductImage(imageFile)
  }
}

async function toMutationResult(work: () => Promise<Product>): Promise<ProductMutationResult> {
  try {
    return { ok: true, product: await work() }
  } catch (error) {
    if (error instanceof ProductValidationError) {
      return { ok: false, message: error.message }
    }
    throw error
  }
}

export function registerProductHandlers(): void {
  ipcMain.handle(PRODUCT_CHANNELS.list, () => listProducts(getDatabase()))
  ipcMain.handle(PRODUCT_CHANNELS.create, (_event, input: unknown) =>
    toMutationResult(() => createProduct(normalizeInput(input)))
  )
  ipcMain.handle(PRODUCT_CHANNELS.update, (_event, id: unknown, input: unknown) =>
    toMutationResult(() => updateProduct(requireId(id), normalizeInput(input)))
  )
  ipcMain.handle(PRODUCT_CHANNELS.remove, (_event, id: unknown) => removeProduct(requireId(id)))
}
