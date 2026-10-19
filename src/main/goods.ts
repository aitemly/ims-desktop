import { ipcMain } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import {
  GOODS_CHANNELS,
  GOODS_IMAGE_EXTENSIONS,
  GOODS_IMAGE_MAX_BYTES,
  type Goods,
  type GoodsAttributes,
  type GoodsImageChange,
  type GoodsInput,
  type GoodsMutationResult,
  type Color,
  type ColorInput
} from '../shared/goods'
import { getDatabase } from './database'
import { deleteGoodsImage, goodsImageUrl, saveGoodsImage } from './goods-images'

interface GoodsRow {
  id: number
  name: string
  article_number: string
  image_file: string | null
  unit_price_cents: number
  volume: number
  weight: number
  created_at: string
  updated_at: string
}

interface ColorRow {
  id: number
  goods_id: number
  code: string
  color_name: string
  color_hex: string
  stock: number
  unit_price_cents: number
  volume: number
  weight: number
}

class GoodsValidationError extends Error {}

const GOODS_COLUMNS = 'id, name, article_number, image_file, unit_price_cents, volume, weight, created_at, updated_at'
const COLOR_COLUMNS = 'id, goods_id, code, color_name, color_hex, stock, unit_price_cents, volume, weight'
const COLOR_HEX_PATTERN = /^#[0-9a-fA-F]{6}$/

function toColor(row: ColorRow): Color {
  return {
    id: row.id,
    code: row.code,
    colorName: row.color_name,
    colorHex: row.color_hex,
    stock: row.stock,
    unitPrice: row.unit_price_cents / 100,
    volume: row.volume,
    weight: row.weight
  }
}

function toGoods(row: GoodsRow, colors: Color[]): Goods {
  return {
    id: row.id,
    name: row.name,
    articleNumber: row.article_number,
    imageUrl: row.image_file ? goodsImageUrl(row.image_file) : null,
    unitPrice: row.unit_price_cents / 100,
    volume: row.volume,
    weight: row.weight,
    stock: colors.reduce((total, color) => total + color.stock, 0),
    colors,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function listGoods(database: DatabaseSync): Goods[] {
  const goodsRows = database
    .prepare(`SELECT ${GOODS_COLUMNS} FROM goods ORDER BY updated_at DESC, id DESC`)
    .all() as unknown as GoodsRow[]
  const colorRows = database
    .prepare(`SELECT ${COLOR_COLUMNS} FROM goods_colors ORDER BY goods_id, sort_order`)
    .all() as unknown as ColorRow[]

  const colorsByGoods = new Map<number, Color[]>()
  for (const row of colorRows) {
    const colors = colorsByGoods.get(row.goods_id) ?? []
    colors.push(toColor(row))
    colorsByGoods.set(row.goods_id, colors)
  }

  return goodsRows.map((row) => toGoods(row, colorsByGoods.get(row.id) ?? []))
}

function getGoods(database: DatabaseSync, id: number): Goods {
  const row = database.prepare(`SELECT ${GOODS_COLUMNS} FROM goods WHERE id = ?`).get(id) as unknown as
    | GoodsRow
    | undefined
  if (!row) {
    throw new GoodsValidationError('货品不存在或已被删除')
  }
  const colorRows = database
    .prepare(`SELECT ${COLOR_COLUMNS} FROM goods_colors WHERE goods_id = ? ORDER BY sort_order`)
    .all(id) as unknown as ColorRow[]
  return toGoods(row, colorRows.map(toColor))
}

function requireText(value: unknown, label: string, maxLength: number): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) {
    throw new GoodsValidationError(`${label}不能为空`)
  }
  if (text.length > maxLength) {
    throw new GoodsValidationError(`${label}不能超过 ${maxLength} 个字符`)
  }
  return text
}

function requireId(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new GoodsValidationError('货品 ID 无效')
  }
  return value as number
}

function normalizeImage(value: unknown): GoodsImageChange {
  const image = value as Partial<{ kind: string; extension: unknown; data: unknown }> | null
  if (image?.kind === 'keep' || image?.kind === 'remove') {
    return { kind: image.kind }
  }
  if (image?.kind !== 'replace') {
    throw new GoodsValidationError('主图参数无效')
  }

  const extension = typeof image.extension === 'string' ? image.extension.toLowerCase() : ''
  if (!(GOODS_IMAGE_EXTENSIONS as readonly string[]).includes(extension)) {
    throw new GoodsValidationError(`主图仅支持 ${GOODS_IMAGE_EXTENSIONS.join('、')} 格式`)
  }
  if (!(image.data instanceof Uint8Array) || image.data.byteLength === 0) {
    throw new GoodsValidationError('主图文件为空')
  }
  if (image.data.byteLength > GOODS_IMAGE_MAX_BYTES) {
    throw new GoodsValidationError(`主图不能超过 ${GOODS_IMAGE_MAX_BYTES / 1024 / 1024} MB`)
  }
  return { kind: 'replace', extension, data: image.data }
}

function requireNumber(value: unknown, label: string, decimals: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    throw new GoodsValidationError(`${label}必须为有效的非负数`)
  }
  if (Number(value.toFixed(decimals)) !== value) {
    throw new GoodsValidationError(`${label}最多保留 ${decimals} 位小数`)
  }
  if (decimals === 0 && !Number.isSafeInteger(value)) {
    throw new GoodsValidationError(`${label}必须为非负整数`)
  }
  return value
}

function normalizeAttributes(
  input: Partial<Record<keyof GoodsAttributes, unknown>> | null,
  label: string
): GoodsAttributes {
  return {
    unitPrice: requireNumber(input?.unitPrice, `${label}单价`, 2, Number.MAX_SAFE_INTEGER / 100),
    volume: requireNumber(input?.volume, `${label}体积`, 6),
    weight: requireNumber(input?.weight, `${label}重量`, 6)
  }
}

function normalizeColors(value: unknown, defaults: GoodsAttributes): ColorInput[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new GoodsValidationError('至少需要一种颜色')
  }

  const codes = new Set<string>()
  const colors = value.map((item: Partial<Record<keyof ColorInput, unknown>>, index) => {
    const label = `第 ${index + 1} 种颜色的`
    const code = requireText(item?.code, `${label}编码`, 100)
    const colorName = requireText(item?.colorName, `${label}名称`, 50)
    const colorHex = typeof item?.colorHex === 'string' ? item.colorHex.trim() : ''

    if (!COLOR_HEX_PATTERN.test(colorHex)) {
      throw new GoodsValidationError(`${label}色值格式应为 #RRGGBB`)
    }
    if (codes.has(code)) {
      throw new GoodsValidationError(`颜色编码重复：${code}`)
    }
    codes.add(code)
    return {
      code,
      colorName,
      colorHex: colorHex.toUpperCase(),
      stock: requireNumber(item.stock === undefined ? 0 : item.stock, `${label}库存`, 0),
      ...normalizeAttributes(
        {
          unitPrice: item.unitPrice === undefined ? defaults.unitPrice : item.unitPrice,
          volume: item.volume === undefined ? defaults.volume : item.volume,
          weight: item.weight === undefined ? defaults.weight : item.weight
        },
        label
      )
    }
  })
  if (!Number.isSafeInteger(colors.reduce((total, color) => total + color.stock, 0))) {
    throw new GoodsValidationError('货品总库存超出允许范围')
  }
  return colors
}

function normalizeInput(value: unknown): GoodsInput {
  const input = value as Partial<Record<keyof GoodsInput, unknown>> | null
  const attributes = normalizeAttributes(input, '货品')
  return {
    name: requireText(input?.name, '货品名称', 200),
    articleNumber: requireText(input?.articleNumber, '货号', 100),
    image: normalizeImage(input?.image),
    ...attributes,
    colors: normalizeColors(input?.colors, attributes)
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

function assertNoConflicts(database: DatabaseSync, input: GoodsInput, goodsId: number | null): void {
  const articleOwner = database
    .prepare('SELECT id FROM goods WHERE article_number = ? AND id IS NOT ?')
    .get(input.articleNumber, goodsId)
  if (articleOwner) {
    throw new GoodsValidationError(`货号已存在：${input.articleNumber}`)
  }

  const findColorOwner = database.prepare('SELECT id FROM goods_colors WHERE code = ? AND goods_id IS NOT ?')
  for (const color of input.colors) {
    if (findColorOwner.get(color.code, goodsId)) {
      throw new GoodsValidationError(`颜色编码已被其他货品使用：${color.code}`)
    }
  }
}

function insertColors(database: DatabaseSync, goodsId: number, colors: ColorInput[]): void {
  const insert = database.prepare(
    `INSERT INTO goods_colors (goods_id, code, color_name, color_hex, sort_order, stock, unit_price_cents, volume, weight)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  colors.forEach((color, index) => {
    insert.run(
      goodsId, color.code, color.colorName, color.colorHex, index,
      color.stock, Math.round(color.unitPrice * 100), color.volume, color.weight
    )
  })
}

async function saveImageIfReplaced(image: GoodsImageChange): Promise<string | null> {
  return image.kind === 'replace' ? saveGoodsImage(image.extension, image.data) : null
}

async function createGoods(input: GoodsInput): Promise<Goods> {
  const database = getDatabase()
  const newImageFile = await saveImageIfReplaced(input.image)
  let id: number

  try {
    id = inTransaction(database, () => {
      assertNoConflicts(database, input, null)
      const now = new Date().toISOString()
      const result = database
        .prepare(
          `INSERT INTO goods (name, article_number, image_file, unit_price_cents, volume, weight, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.name, input.articleNumber, newImageFile,
          Math.round(input.unitPrice * 100), input.volume, input.weight, now, now
        )
      const goodsId = Number(result.lastInsertRowid)
      insertColors(database, goodsId, input.colors)
      return goodsId
    })
  } catch (error) {
    if (newImageFile) {
      await deleteGoodsImage(newImageFile)
    }
    throw error
  }

  return getGoods(database, id)
}

async function updateGoods(id: number, input: GoodsInput): Promise<Goods> {
  const database = getDatabase()
  const newImageFile = await saveImageIfReplaced(input.image)
  let previousImageFile: string | null

  try {
    // 旧图在事务内读取，避免与并发保存交错时误删或遗留文件
    previousImageFile = inTransaction(database, () => {
      const existing = database.prepare('SELECT image_file FROM goods WHERE id = ?').get(id) as unknown as
        | Pick<GoodsRow, 'image_file'>
        | undefined
      if (!existing) {
        throw new GoodsValidationError('货品不存在或已被删除')
      }
      assertNoConflicts(database, input, id)

      const nextImageFile =
        input.image.kind === 'replace' ? newImageFile : input.image.kind === 'remove' ? null : existing.image_file
      database
        .prepare(`UPDATE goods SET name = ?, article_number = ?, image_file = ?, unit_price_cents = ?,
                  volume = ?, weight = ?, updated_at = ? WHERE id = ?`)
        .run(
          input.name, input.articleNumber, nextImageFile,
          Math.round(input.unitPrice * 100), input.volume, input.weight, new Date().toISOString(), id
        )
      database.prepare('DELETE FROM goods_colors WHERE goods_id = ?').run(id)
      insertColors(database, id, input.colors)

      return existing.image_file !== nextImageFile ? existing.image_file : null
    })
  } catch (error) {
    if (newImageFile) {
      await deleteGoodsImage(newImageFile)
    }
    throw error
  }

  if (previousImageFile) {
    await deleteGoodsImage(previousImageFile)
  }
  return getGoods(database, id)
}

async function removeGoods(id: number): Promise<void> {
  const database = getDatabase()
  const imageFile = inTransaction(database, () => {
    const existing = database.prepare('SELECT image_file FROM goods WHERE id = ?').get(id) as unknown as
      | Pick<GoodsRow, 'image_file'>
      | undefined
    database.prepare('DELETE FROM goods WHERE id = ?').run(id)
    return existing?.image_file ?? null
  })

  if (imageFile) {
    await deleteGoodsImage(imageFile)
  }
}

async function toMutationResult(work: () => Promise<Goods>): Promise<GoodsMutationResult> {
  try {
    return { ok: true, goods: await work() }
  } catch (error) {
    if (error instanceof GoodsValidationError) {
      return { ok: false, message: error.message }
    }
    throw error
  }
}

export function registerGoodsHandlers(): void {
  ipcMain.handle(GOODS_CHANNELS.list, () => listGoods(getDatabase()))
  ipcMain.handle(GOODS_CHANNELS.create, (_event, input: unknown) =>
    toMutationResult(() => createGoods(normalizeInput(input)))
  )
  ipcMain.handle(GOODS_CHANNELS.update, (_event, id: unknown, input: unknown) =>
    toMutationResult(() => updateGoods(requireId(id), normalizeInput(input)))
  )
  ipcMain.handle(GOODS_CHANNELS.remove, (_event, id: unknown) => removeGoods(requireId(id)))
}
