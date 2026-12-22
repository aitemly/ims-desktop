import type { DatabaseSync } from 'node:sqlite'
import {
  GOODS_CHANNELS,
  GOODS_IMAGE_EXTENSIONS,
  GOODS_IMAGE_MAX_BYTES,
  MEASUREMENT_DECIMALS,
  cartonsForStock,
  normalizeCartonSize,
  volumeFromCartonSize,
  type Goods,
  type GoodsAttributes,
  type GoodsImageChange,
  type GoodsInput,
  type GoodsMutationResult,
  type GoodsOverview,
  type GoodsPage,
  type GoodsSort,
  type GoodsSortField,
  type Color,
  type ColorInput,
  type ColorHexSource,
  type ColorNameSource,
  type ColorStockInput,
  type GoodsUndoResult
} from '../shared/goods'
import { getDatabase } from './database'
import { protectedHandle } from './auth-guard'
import type { GoodsDataAccess, GoodsDataDispatcher } from './data-access/types'
import { deleteGoodsImage, goodsImageFileName, goodsImageUrl, restoreGoodsImage, saveGoodsImage, trashGoodsImage } from './goods-images'
import { planGoodsImport } from './goods-import-plan'
import { IMPORT_IMAGE_MAX_TOTAL_BYTES, type ImportResult } from '../shared/goods-transfer'

interface GoodsRow {
  id: number
  name: string
  article_number: string
  image_file: string | null
  unit_price_cents: number
  carton_size: string
  volume: number
  capacity: number
  weight: number
  created_at: string
  updated_at: string
}

interface ColorRow {
  id: number
  goods_id: number
  code: string
  color_name: string
  color_name_source: ColorNameSource
  color_hex: string
  color_hex_source: ColorHexSource
  image_file: string | null
  stock: number
  unit_price_cents: number
  weight: number
}

class GoodsValidationError extends Error {}

const GOODS_COLUMNS = 'id, name, article_number, image_file, unit_price_cents, carton_size, volume, capacity, weight, created_at, updated_at'
const COLOR_COLUMNS = 'id, goods_id, code, color_name, color_name_source, color_hex, color_hex_source, image_file, stock, unit_price_cents, weight'
const COLOR_HEX_PATTERN = /^#[0-9a-fA-F]{6}$/

function toColor(row: ColorRow): Color {
  return {
    id: row.id,
    code: row.code,
    colorName: row.color_name,
    colorNameSource: row.color_name_source,
    colorHex: row.color_hex,
    colorHexSource: row.color_hex_source,
    imageUrl: row.image_file ? goodsImageUrl(row.image_file) : null,
    stock: row.stock,
    unitPrice: row.unit_price_cents / 100,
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
    cartonSize: row.carton_size,
    volume: row.volume,
    capacity: row.capacity,
    weight: row.weight,
    stock: colors.reduce((total, color) => total + color.stock, 0),
    colors,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

export function listGoods(database: DatabaseSync): Goods[] {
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

export function listCartonSizes(database: DatabaseSync): string[] {
  const rows = database.prepare("SELECT DISTINCT carton_size FROM goods WHERE carton_size <> ''").all()
  const sizes = new Set<string>()
  for (const row of rows) {
    const size = normalizeCartonSize(row.carton_size)
    if (size && volumeFromCartonSize(size) !== null) sizes.add(size)
  }
  return [...sizes].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
}

// Sort expressions are fixed SQL, never user input; the request only picks one of them.
const GOODS_SORT_EXPRESSIONS: Record<GoodsSortField, string> = {
  articleNumber: 'article_number COLLATE NOCASE',
  stock: '(SELECT COALESCE(SUM(stock), 0) FROM goods_colors WHERE goods_id = goods.id)',
  unitPrice: 'unit_price_cents',
  updatedAt: 'updated_at'
}

function parseGoodsSort(value: unknown): GoodsSort | null {
  if (typeof value !== 'object' || value === null) return null
  const { field, order } = value as { field?: unknown; order?: unknown }
  // hasOwn keeps inherited names such as "toString" out of the SQL.
  if (typeof field !== 'string' || !Object.hasOwn(GOODS_SORT_EXPRESSIONS, field)) return null
  if (order !== 'asc' && order !== 'desc') return null
  return { field: field as GoodsSortField, order }
}

function goodsOrderBy(sort: GoodsSort | null): string {
  if (!sort) return 'updated_at DESC, id DESC'
  const direction = sort.order === 'asc' ? 'ASC' : 'DESC'
  // The id tiebreaker keeps paging stable when several goods share a sort value.
  return `${GOODS_SORT_EXPRESSIONS[sort.field]} ${direction}, id ${direction}`
}

function listGoodsPage(database: DatabaseSync, value: unknown): GoodsPage {
  const query = value as Partial<{ page: unknown; pageSize: unknown; keyword: unknown; sort: unknown }> | null
  const requestedPage = requireId(query?.page, '页码')
  const pageSize = requireId(query?.pageSize, '每页条数')
  if (pageSize > 100) {
    throw new GoodsValidationError('每页最多加载 100 件货品')
  }
  if (query?.keyword !== undefined && typeof query.keyword !== 'string') {
    throw new GoodsValidationError('搜索关键词无效')
  }
  const keyword = ((query?.keyword as string | undefined) ?? '').trim().toLowerCase()
  // instr treats %, _ and backslashes as literal search text, just like the search input.
  const where = keyword ? `WHERE instr(lower(name), ?) > 0 OR instr(lower(article_number), ?) > 0
    OR EXISTS (SELECT 1 FROM goods_colors WHERE goods_id = goods.id AND instr(lower(code), ?) > 0)` : ''
  const parameters = keyword ? [keyword, keyword, keyword] : []
  const { total } = database.prepare(`SELECT COUNT(*) AS total FROM goods ${where}`)
    .get(...parameters) as { total: number }
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / pageSize)))
  const rows = database.prepare(
    `SELECT ${GOODS_COLUMNS} FROM goods ${where} ORDER BY ${goodsOrderBy(parseGoodsSort(query?.sort))} LIMIT ? OFFSET ?`
  ).all(...parameters, pageSize, (page - 1) * pageSize) as unknown as GoodsRow[]
  const colorsByGoods = new Map<number, Color[]>()
  if (rows.length > 0) {
    const colorRows = database.prepare(
      `SELECT ${COLOR_COLUMNS} FROM goods_colors WHERE goods_id IN (${rows.map(() => '?').join(',')})
       ORDER BY goods_id, sort_order`
    ).all(...rows.map((row) => row.id)) as unknown as ColorRow[]
    for (const row of colorRows) {
      const colors = colorsByGoods.get(row.goods_id) ?? []
      colors.push(toColor(row))
      colorsByGoods.set(row.goods_id, colors)
    }
  }
  const overview = database.prepare(`
    SELECT COUNT(*) AS total,
      (SELECT COUNT(*) FROM goods_colors) AS colors,
      (SELECT COALESCE(SUM(stock), 0) FROM goods_colors) AS stock
    FROM goods
  `).get() as unknown as Omit<GoodsOverview, 'totalValueCents' | 'stockVolume' | 'stockCartons'>
  const packaging = database.prepare(`
    SELECT volume, capacity,
      (SELECT COALESCE(SUM(stock), 0) FROM goods_colors WHERE goods_id = goods.id) AS stock
    FROM goods WHERE capacity > 0
  `).all() as unknown as Array<{ volume: number, capacity: number, stock: number }>
  let stockVolume: number | null = null
  let stockCartons: number | null = null
  if (packaging.length > 0) {
    stockVolume = 0
    stockCartons = 0
    for (const row of packaging) {
      const cartons = cartonsForStock(row.stock, row.capacity) ?? 0
      stockCartons += cartons
      stockVolume += cartons * row.volume
    }
    stockVolume = Number(stockVolume.toFixed(MEASUREMENT_DECIMALS))
  }
  // Individual prices and stocks are valid integers, but their products and
  // catalog sum can exceed both JavaScript's safe range and SQLite's int64.
  const valuation = database.prepare('SELECT unit_price_cents, stock FROM goods_colors')
  valuation.setReadBigInts(true)
  let totalValueCents = 0n
  for (const row of valuation.iterate()) totalValueCents += (row.unit_price_cents as bigint) * (row.stock as bigint)
  return {
    items: rows.map((row) => toGoods(row, colorsByGoods.get(row.id) ?? [])),
    total, page, pageSize, overview: { ...overview, stockVolume, stockCartons, totalValueCents: totalValueCents.toString() }
  }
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

function optionalText(value: unknown, label: string, maxLength: number): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length > maxLength) {
    throw new GoodsValidationError(`${label}不能超过 ${maxLength} 个字符`)
  }
  return text
}

function requireId(value: unknown, label = '货品'): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new GoodsValidationError(`${label} ID 无效`)
  }
  return value as number
}

function normalizeImage(value: unknown, label = '主图'): GoodsImageChange {
  const image = value as Partial<{ kind: string; extension: unknown; data: unknown }> | null
  if (image?.kind === 'keep' || image?.kind === 'remove') {
    return { kind: image.kind }
  }
  if (image?.kind !== 'replace') {
    throw new GoodsValidationError(`${label}参数无效`)
  }

  const extension = typeof image.extension === 'string' ? image.extension.toLowerCase() : ''
  if (!(GOODS_IMAGE_EXTENSIONS as readonly string[]).includes(extension)) {
    throw new GoodsValidationError(`${label}仅支持 ${GOODS_IMAGE_EXTENSIONS.join('、')} 格式`)
  }
  if (!(image.data instanceof Uint8Array) || image.data.byteLength === 0) {
    throw new GoodsValidationError(`${label}文件为空`)
  }
  if (image.data.byteLength > GOODS_IMAGE_MAX_BYTES) {
    throw new GoodsValidationError(`${label}不能超过 ${GOODS_IMAGE_MAX_BYTES / 1024 / 1024} MB`)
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
  label: string,
  legacyVolume = 0
): GoodsAttributes {
  const cartonSize = normalizeCartonSize(input?.cartonSize === undefined ? '' : input.cartonSize)
  if (cartonSize === null) {
    throw new GoodsValidationError(`${label}箱规格式应为 长*宽*高（cm），例如 75*44*74，尺寸最多保留 4 位小数`)
  }
  const calculatedVolume = volumeFromCartonSize(cartonSize)
  if (calculatedVolume === null) {
    throw new GoodsValidationError(`${label}箱规体积超出允许范围`)
  }
  return {
    unitPrice: requireNumber(input?.unitPrice, `${label}单价`, 2, Number.MAX_SAFE_INTEGER / 100),
    cartonSize,
    volume: cartonSize === '' ? requireNumber(legacyVolume, `${label}单箱体积`, MEASUREMENT_DECIMALS) : calculatedVolume,
    capacity: requireNumber(input?.capacity, `${label}容量`, 0),
    weight: requireNumber(input?.weight, `${label}重量`, MEASUREMENT_DECIMALS)
  }
}

function normalizeColors(value: unknown, defaults: GoodsAttributes): ColorInput[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new GoodsValidationError('至少需要一种颜色')
  }

  const codes = new Set<string>()
  const ids = new Set<number>()
  const colors = value.map<ColorInput>((item: Partial<Record<keyof ColorInput, unknown>>, index) => {
    const label = `第 ${index + 1} 种颜色的`
    const code = requireText(item?.code, `${label}编码`, 100)
    const colorName = optionalText(item?.colorName, `${label}名称`, 50)
    const colorNameSource = item.colorNameSource
    if (colorNameSource !== undefined && colorNameSource !== 'auto' && colorNameSource !== 'input') {
      throw new GoodsValidationError(`${label}颜色名称来源无效`)
    }
    const colorHex = typeof item?.colorHex === 'string' ? item.colorHex.trim() : ''

    if (!COLOR_HEX_PATTERN.test(colorHex)) {
      throw new GoodsValidationError(`${label}色值格式应为 #RRGGBB`)
    }
    const colorHexSource = item.colorHexSource
    if (colorHexSource !== undefined && colorHexSource !== 'auto' && colorHexSource !== 'picker' && colorHexSource !== 'input') {
      throw new GoodsValidationError(`${label}色值来源无效`)
    }
    if (codes.has(code)) {
      throw new GoodsValidationError(`颜色编码重复：${code}`)
    }
    codes.add(code)
    const id = item.id === undefined ? undefined : requireId(item.id, '颜色')
    if (id !== undefined && ids.has(id)) {
      throw new GoodsValidationError(`${label}记录重复`)
    }
    if (id !== undefined) ids.add(id)
    return {
      id,
      code,
      colorName,
      colorNameSource,
      colorHex: colorHex.toUpperCase(),
      colorHexSource,
      image: normalizeImage(item.image === undefined ? { kind: 'keep' } : item.image, `${label}缩略图`),
      stock: requireNumber(item.stock === undefined ? 0 : item.stock, `${label}库存`, 0),
      unitPrice: requireNumber(item.unitPrice === undefined ? defaults.unitPrice : item.unitPrice, `${label}单价`, 2, Number.MAX_SAFE_INTEGER / 100),
      weight: requireNumber(item.weight === undefined ? defaults.weight : item.weight, `${label}重量`, MEASUREMENT_DECIMALS)
    }
  })
  if (!Number.isSafeInteger(colors.reduce((total, color) => total + color.stock, 0))) {
    throw new GoodsValidationError('货品总库存超出允许范围')
  }
  return colors
}

function normalizeInput(value: unknown, existing?: Goods): GoodsInput {
  const input = value as Partial<Record<keyof GoodsInput, unknown>> | null
  // 更新时省略的货品级字段一律沿用现有值，避免部分提交悄悄清空名称或属性
  const attributes = normalizeAttributes({
    unitPrice: input?.unitPrice === undefined ? existing?.unitPrice : input.unitPrice,
    cartonSize: input?.cartonSize === undefined ? existing?.cartonSize ?? '' : input.cartonSize,
    capacity: input?.capacity === undefined ? existing?.capacity ?? 0 : input.capacity,
    weight: input?.weight === undefined ? existing?.weight : input.weight
  }, '货品', existing?.cartonSize === '' ? existing.volume : 0)
  return {
    name: optionalText(input?.name === undefined ? existing?.name ?? '' : input.name, '货品名称', 200),
    articleNumber: requireText(input?.articleNumber, '货号', 100),
    image: normalizeImage(input?.image),
    ...attributes,
    colors: normalizeColors(input?.colors, attributes)
  }
}

// Import matches identifiers itself; blank pictures preserve existing images.
export function validateGoodsBatch(values: unknown[], current: readonly Goods[] = []): GoodsInput[] {
  if (values.length === 0 || values.length > 10000) throw new GoodsValidationError('每批需包含 1–10000 件货品')
  const byArticle = new Map(current.map((goods) => [goods.articleNumber, goods]))
  const articles = new Set<string>()
  const codes = new Set<string>()
  let imageBytes = 0
  return values.map((value) => {
    let input = normalizeInput(value)
    const existing = byArticle.get(input.articleNumber)
    if (existing) input = normalizeInput(value, existing)
    if (input.image.kind === 'remove' || input.colors.some((color) => color.id !== undefined || color.image?.kind === 'remove')) {
      throw new GoodsValidationError('Excel 导入不支持删除图片或指定颜色记录 ID')
    }
    for (const image of [input.image, ...input.colors.map((color) => color.image)]) {
      if (image?.kind === 'replace') imageBytes += image.data.byteLength
    }
    if (imageBytes > IMPORT_IMAGE_MAX_TOTAL_BYTES) throw new GoodsValidationError('每批图片总大小不能超过 80 MB')
    if (articles.has(input.articleNumber)) throw new GoodsValidationError(`货号重复：${input.articleNumber}`)
    articles.add(input.articleNumber)
    for (const color of input.colors) {
      if (codes.has(color.code)) throw new GoodsValidationError(`颜色编码重复：${color.code}`)
      codes.add(color.code)
    }
    return input
  })
}

export function previewGoodsBatch(values: unknown[]) {
  const current = listGoods(getDatabase())
  return planGoodsImport(validateGoodsBatch(values, current), current)
}

export async function importGoodsBatch(values: unknown[], expectedBaseline?: string): Promise<ImportResult> {
  const database = getDatabase()
  const plan = previewGoodsBatch(values)
  const baseline = expectedBaseline ?? plan.baseline
  if (plan.baseline !== baseline) throw new GoodsValidationError('相关货品在预览后发生变化，请重新选择文件并核对变化后导入')
  const staged: Awaited<ReturnType<typeof stageImages>>[] = []
  const obsolete: string[] = []
  try {
    for (const item of plan.items) staged.push(await stageImages({ ...item.input, colors: item.colors.map((color) => color.input) }))
    const result = inTransaction(database, () => {
      // Staging yields to other mutations. Recheck the entire snapshot inside the transaction.
      if (previewGoodsBatch(values).baseline !== baseline) {
        throw new GoodsValidationError('相关货品在预览后发生变化，请重新选择文件并核对变化后导入')
      }
      const now = new Date().toISOString()
      const insert = database.prepare(`INSERT INTO goods
        (name, article_number, image_file, unit_price_cents, carton_size, volume, capacity, weight, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      const updateGoods = database.prepare('UPDATE goods SET name = ?, unit_price_cents = ?, carton_size = ?, volume = ?, capacity = ?, weight = ?, updated_at = ?, image_file = ? WHERE id = ?')
      const updateColor = database.prepare('UPDATE goods_colors SET color_name = ?, color_name_source = ?, color_hex = ?, color_hex_source = ?, stock = ?, unit_price_cents = ?, weight = ?, image_file = ? WHERE id = ?')
      const insertColor = database.prepare(`INSERT INTO goods_colors (goods_id, code, color_name, color_name_source, color_hex, color_hex_source, sort_order, stock, unit_price_cents, weight, image_file)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      for (const [index, { input, existing, goodsChanged, colors }] of plan.items.entries()) {
        const images = staged[index]
        if (!existing) {
          const result = insert.run(input.name, input.articleNumber, images.main, Math.round(input.unitPrice * 100), input.cartonSize, input.volume, input.capacity, input.weight, now, now)
          insertColors(database, Number(result.lastInsertRowid), colors.map(({ input: color }, i) => ({ ...color, imageFile: images.colors[i] })))
          continue
        }
        if (!goodsChanged && colors.every((color) => !color.changed)) continue
        const mainFile = input.image.kind === 'replace' ? images.main : existing.imageUrl ? goodsImageFileName(existing.imageUrl) : null
        if (input.image.kind === 'replace' && existing.imageUrl) obsolete.push(goodsImageFileName(existing.imageUrl))
        if (goodsChanged) updateGoods.run(input.name, Math.round(input.unitPrice * 100), input.cartonSize, input.volume, input.capacity, input.weight, now, mainFile, existing.id)
        else database.prepare('UPDATE goods SET updated_at = ? WHERE id = ?').run(now, existing.id)
        let sortOrder = (database.prepare('SELECT COALESCE(MAX(sort_order), -1) AS last FROM goods_colors WHERE goods_id = ?').get(existing.id) as { last: number }).last
        for (const [i, { input: color, existing: previous, changed }] of colors.entries()) {
          if (!changed) continue
          const imageFile = color.image?.kind === 'replace' ? images.colors[i] : previous?.imageUrl ? goodsImageFileName(previous.imageUrl) : null
          if (color.image?.kind === 'replace' && previous?.imageUrl) obsolete.push(goodsImageFileName(previous.imageUrl))
          if (previous) updateColor.run(color.colorName, color.colorNameSource!, color.colorHex, color.colorHexSource!, color.stock, Math.round(color.unitPrice * 100), color.weight, imageFile, previous.id)
          else insertColor.run(existing.id, color.code, color.colorName, color.colorNameSource!, color.colorHex, color.colorHexSource!, ++sortOrder, color.stock, Math.round(color.unitPrice * 100), color.weight, imageFile)
        }
      }
      return { ...plan.summary, goodsCount: plan.summary.createdGoodsCount + plan.summary.updatedGoodsCount, colorCount: plan.summary.createdColorCount + plan.summary.updatedColorCount }
    })
    await deleteImages(obsolete)
    return result
  } catch (error) {
    await deleteImages(staged.flatMap((images) => images.files))
    throw error
  }
}

function normalizeStocks(value: unknown): ColorStockInput[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new GoodsValidationError('库存记录不能为空')
  }
  const ids = new Set<number>()
  const stocks = value.map((item: Partial<Record<keyof ColorStockInput, unknown>> | null, index) => {
    const label = `第 ${index + 1} 种颜色的`
    const id = requireId(item?.id, '颜色')
    if (ids.has(id)) {
      throw new GoodsValidationError(`${label}记录重复`)
    }
    ids.add(id)
    return { id, stock: requireNumber(item?.stock, `${label}库存`, 0) }
  })
  if (!Number.isSafeInteger(stocks.reduce((total, item) => total + item.stock, 0))) {
    throw new GoodsValidationError('货品总库存超出允许范围')
  }
  return stocks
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

interface SavedColor extends ColorInput {
  imageFile: string | null
}

function insertColors(database: DatabaseSync, goodsId: number, colors: SavedColor[]): void {
  const insert = database.prepare(
    `INSERT INTO goods_colors (id, goods_id, code, color_name, color_name_source, color_hex, color_hex_source, sort_order, stock, unit_price_cents, weight, image_file)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  colors.forEach((color, index) => {
    insert.run(
      color.id ?? null, goodsId, color.code, color.colorName, color.colorNameSource ?? (color.colorName ? 'input' : 'auto'), color.colorHex, color.colorHexSource ?? 'input', index,
      color.stock, Math.round(color.unitPrice * 100), color.weight, color.imageFile
    )
  })
}

async function deleteImages(files: Iterable<string | null>): Promise<void> {
  await Promise.all([...new Set(files)].filter((file): file is string => file !== null).map(deleteGoodsImage))
}

async function stageImages(input: GoodsInput) {
  const files: string[] = []
  async function stage(image: GoodsImageChange | undefined): Promise<string | null> {
    if (image?.kind !== 'replace') return null
    const file = await saveGoodsImage(image.extension, image.data)
    files.push(file)
    return file
  }
  try {
    const main = await stage(input.image)
    const colors: Array<string | null> = []
    for (const color of input.colors) colors.push(await stage(color.image))
    return { main, colors, files }
  } catch (error) {
    await deleteImages(files)
    throw error
  }
}

function resolveColors(input: ColorInput[], images: Array<string | null>, existing: ColorRow[]): SavedColor[] {
  const byId = new Map(existing.map((color) => [color.id, color]))
  const resolvedIds = new Set<number>()
  return input.map((color, index) => {
    const previous = color.id === undefined ? undefined : byId.get(color.id)
    if (color.id !== undefined && !previous) {
      throw new GoodsValidationError('颜色不存在或不属于当前货品')
    }
    if (previous && previous.code !== color.code) {
      throw new GoodsValidationError('颜色编码创建后不可修改')
    }
    if (previous && resolvedIds.has(previous.id)) {
      throw new GoodsValidationError('颜色记录重复')
    }
    if (previous) resolvedIds.add(previous.id)
    return {
      ...color,
      id: previous?.id,
      colorNameSource: color.colorNameSource ?? (previous?.color_name === color.colorName ? previous.color_name_source : color.colorName ? 'input' : 'auto'),
      colorHexSource: color.colorHexSource ?? (previous?.color_hex === color.colorHex ? previous.color_hex_source : 'input'),
      imageFile: color.image?.kind === 'replace' ? images[index] : color.image?.kind === 'remove' ? null : previous?.image_file ?? null
    }
  })
}

async function createGoods(input: GoodsInput): Promise<Goods> {
  const database = getDatabase()
  const staged = await stageImages(input)
  let id: number

  try {
    id = inTransaction(database, () => {
      assertNoConflicts(database, input, null)
      const colors = resolveColors(input.colors, staged.colors, [])
      const now = new Date().toISOString()
      const result = database
        .prepare(
          `INSERT INTO goods (name, article_number, image_file, unit_price_cents, carton_size, volume, capacity, weight, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.name, input.articleNumber, staged.main,
          Math.round(input.unitPrice * 100), input.cartonSize, input.volume, input.capacity, input.weight, now, now
        )
      const goodsId = Number(result.lastInsertRowid)
      insertColors(database, goodsId, colors)
      return goodsId
    })
  } catch (error) {
    await deleteImages(staged.files)
    throw error
  }

  return getGoods(database, id)
}

async function updateGoods(id: number, input: GoodsInput): Promise<Goods> {
  const database = getDatabase()
  const staged = await stageImages(input)
  let obsoleteImages: Array<string | null>

  try {
    // 旧图在事务内读取，避免与并发保存交错时误删或遗留文件
    obsoleteImages = inTransaction(database, () => {
      const existing = database.prepare('SELECT image_file, article_number FROM goods WHERE id = ?').get(id) as unknown as
        | Pick<GoodsRow, 'image_file' | 'article_number'>
        | undefined
      if (!existing) {
        throw new GoodsValidationError('货品不存在或已被删除')
      }
      if (input.articleNumber !== existing.article_number) {
        throw new GoodsValidationError('货号创建后不可修改')
      }
      assertNoConflicts(database, input, id)
      const previousColors = database.prepare(`SELECT ${COLOR_COLUMNS} FROM goods_colors WHERE goods_id = ?`)
        .all(id) as unknown as ColorRow[]
      const colors = resolveColors(input.colors, staged.colors, previousColors)

      const nextImageFile =
        input.image.kind === 'replace' ? staged.main : input.image.kind === 'remove' ? null : existing.image_file
      database
        .prepare(`UPDATE goods SET name = ?, article_number = ?, image_file = ?, unit_price_cents = ?,
                  carton_size = ?, volume = ?, capacity = ?, weight = ?, updated_at = ? WHERE id = ?`)
        .run(
          input.name, input.articleNumber, nextImageFile,
          Math.round(input.unitPrice * 100), input.cartonSize, input.volume, input.capacity, input.weight, new Date().toISOString(), id
        )
      database.prepare('DELETE FROM goods_colors WHERE goods_id = ?').run(id)
      insertColors(database, id, colors)

      const retained = new Set([nextImageFile, ...colors.map((color) => color.imageFile)])
      return [existing.image_file, ...previousColors.map((color) => color.image_file)]
        .filter((file) => !retained.has(file))
    })
  } catch (error) {
    await deleteImages(staged.files)
    throw error
  }

  await deleteImages(obsoleteImages)
  return getGoods(database, id)
}

type DeletedGoods = { goods: GoodsRow; colors: ColorRow[] }

type UndoOperation =
  | { kind: 'delete'; items: DeletedGoods[] }
  | { kind: 'stock'; goodsId: number; previous: ColorStockInput[]; applied: ColorStockInput[] }

// 撤销历史只保留最近的操作，避免长时间运行后无限增长
const UNDO_HISTORY_LIMIT = 100
const undoStack: UndoOperation[] = []

function rememberUndo(operation: UndoOperation): void {
  undoStack.push(operation)
  if (undoStack.length > UNDO_HISTORY_LIMIT) undoStack.shift()
}

async function updateColorStocks(id: number, stocks: ColorStockInput[]): Promise<Goods> {
  const database = getDatabase()
  // 库存没有变化时不写库、不入撤销栈，空保存不应改变排序或占用撤销步骤
  const previous = inTransaction(database, () => {
    const existing = database.prepare('SELECT id FROM goods WHERE id = ?').get(id)
    if (!existing) {
      throw new GoodsValidationError('货品不存在或已被删除')
    }
    const owned = database.prepare('SELECT id, stock FROM goods_colors WHERE goods_id = ?')
      .all(id) as unknown as Array<Pick<ColorRow, 'id' | 'stock'>>
    const ownedIds = new Map(owned.map((color) => [color.id, color.stock]))
    if (stocks.length !== ownedIds.size || stocks.some((item) => !ownedIds.has(item.id))) {
      throw new GoodsValidationError('颜色不存在或不属于当前货品')
    }
    if (stocks.every((item) => ownedIds.get(item.id) === item.stock)) return null
    const update = database.prepare('UPDATE goods_colors SET stock = ? WHERE id = ?')
    for (const item of stocks) {
      update.run(item.stock, item.id)
    }
    database.prepare('UPDATE goods SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), id)
    return stocks.map((item) => ({ id: item.id, stock: ownedIds.get(item.id) as number }))
  })
  if (previous) rememberUndo({ kind: 'stock', goodsId: id, previous, applied: stocks })
  return getGoods(database, id)
}

async function removeGoods(ids: number[]): Promise<void> {
  const database = getDatabase()
  // 删除保持幂等：货品不存在时不推入撤销栈，直接视为已删除
  const items = inTransaction(database, () => {
    const snapshots: DeletedGoods[] = []
    for (const id of ids) {
      const goods = database.prepare(`SELECT ${GOODS_COLUMNS} FROM goods WHERE id = ?`).get(id) as unknown as GoodsRow | undefined
      if (!goods) continue
      const colors = database.prepare(`SELECT ${COLOR_COLUMNS} FROM goods_colors WHERE goods_id = ? ORDER BY sort_order`)
        .all(id) as unknown as ColorRow[]
      database.prepare('DELETE FROM goods WHERE id = ?').run(id)
      snapshots.push({ goods, colors })
    }
    return snapshots
  })
  if (items.length === 0) return
  const imageFiles = items.flatMap(({ goods, colors }) => [goods.image_file, ...colors.map((color) => color.image_file)])
  await Promise.all(imageFiles.filter((file): file is string => file !== null).map(trashGoodsImage))
  rememberUndo({ kind: 'delete', items })
}

function undoDelete(operation: Extract<UndoOperation, { kind: 'delete' }>): GoodsUndoResult {
  const database = getDatabase()
  inTransaction(database, () => {
    for (const { goods, colors } of operation.items) {
      if (database.prepare('SELECT id FROM goods WHERE id = ?').get(goods.id)) {
        throw new GoodsValidationError('货品已被恢复，无法重复撤销')
      }
      if (database.prepare('SELECT id FROM goods WHERE article_number = ?').get(goods.article_number)) {
        throw new GoodsValidationError(`货号已被使用，无法撤销删除：${goods.article_number}`)
      }
      const findCodeOwner = database.prepare('SELECT id FROM goods_colors WHERE code = ?')
      for (const color of colors) {
        if (findCodeOwner.get(color.code)) {
          throw new GoodsValidationError(`颜色编码已被使用，无法撤销删除：${color.code}`)
        }
      }
      database.prepare(
        `INSERT INTO goods (id, name, article_number, image_file, unit_price_cents, carton_size, volume, capacity, weight, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        goods.id, goods.name, goods.article_number, goods.image_file,
        goods.unit_price_cents, goods.carton_size, goods.volume, goods.capacity, goods.weight, goods.created_at, goods.updated_at
      )
      insertColors(database, goods.id, colors.map((color) => ({
        id: color.id,
        code: color.code,
        colorName: color.color_name,
        colorNameSource: color.color_name_source,
        colorHex: color.color_hex,
        colorHexSource: color.color_hex_source,
        stock: color.stock,
        unitPrice: color.unit_price_cents / 100,
        weight: color.weight,
        imageFile: color.image_file
      })))
    }
  })
  if (operation.items.length > 1) return { ok: true, summary: `已撤销删除 ${operation.items.length} 件货品` }
  const { goods } = operation.items[0]
  return { ok: true, summary: `已撤销删除货品「${goods.article_number}${goods.name ? `（${goods.name}）` : ''}」` }
}

function undoStock(operation: Extract<UndoOperation, { kind: 'stock' }>): GoodsUndoResult {
  const database = getDatabase()
  inTransaction(database, () => {
    if (!database.prepare('SELECT id FROM goods WHERE id = ?').get(operation.goodsId)) {
      throw new GoodsValidationError('货品不存在或已被删除，无法撤销库存修改')
    }
    const owned = database.prepare('SELECT id, stock FROM goods_colors WHERE goods_id = ?')
      .all(operation.goodsId) as unknown as Array<Pick<ColorRow, 'id' | 'stock'>>
    const ownedStocks = new Map(owned.map((color) => [color.id, color.stock]))
    if (owned.length !== operation.applied.length || operation.applied.some((item) => !ownedStocks.has(item.id))) {
      throw new GoodsValidationError('颜色已被编辑，无法撤销库存修改')
    }
    // Edits and imports retain color IDs. Only undo while the complete stock
    // snapshot still matches this operation, before writing any previous value.
    if (operation.applied.some((item) => ownedStocks.get(item.id) !== item.stock)) {
      throw new GoodsValidationError('库存已发生变化，无法撤销此前的库存修改')
    }
    const update = database.prepare('UPDATE goods_colors SET stock = ? WHERE id = ?')
    for (const item of operation.previous) {
      update.run(item.stock, item.id)
    }
    database.prepare('UPDATE goods SET updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), operation.goodsId)
  })
  return { ok: true, summary: '已撤销库存修改' }
}

async function undoLastOperation(): Promise<GoodsUndoResult> {
  const operation = undoStack.pop()
  if (!operation) {
    return { ok: false, message: '没有可撤销的操作' }
  }
  try {
    const result = operation.kind === 'delete' ? undoDelete(operation) : undoStock(operation)
    if (operation.kind === 'delete') {
      const imageFiles = operation.items.flatMap(({ goods, colors }) => [goods.image_file, ...colors.map((color) => color.image_file)])
      await Promise.all(imageFiles.filter((file): file is string => file !== null).map(restoreGoodsImage))
    }
    return result
  } catch (error) {
    if (error instanceof GoodsValidationError) {
      return { ok: false, message: error.message }
    }
    throw error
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

/**
 * 本地货品数据访问：现有 SQLite 逻辑的服务化封装，行为与原通道处理函数一致。
 * 入参保持 IPC 原始值，校验与业务错误包装（`GoodsMutationResult`）都在实现内完成。
 */
export function createLocalGoodsDataAccess(): GoodsDataAccess {
  return {
    list: () => listGoods(getDatabase()),
    listPage: (_context, query: unknown) => listGoodsPage(getDatabase(), query),
    listCartonSizes: () => listCartonSizes(getDatabase()),
    create: (_context, input: unknown) =>
      toMutationResult(() => createGoods(normalizeInput(input))),
    update: (_context, id: unknown, input: unknown) =>
      toMutationResult(async () => {
        const goodsId = requireId(id)
        const existing = getGoods(getDatabase(), goodsId)
        return updateGoods(goodsId, normalizeInput(input, existing))
      }),
    updateStock: (_context, id: unknown, stocks: unknown) =>
      toMutationResult(() => updateColorStocks(requireId(id), normalizeStocks(stocks))),
    remove: (_context, id: unknown) => removeGoods([requireId(id)]),
    removeMany: (_context, ids: unknown) => {
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) {
        throw new GoodsValidationError('每批需选择 1–100 件货品')
      }
      return removeGoods([...new Set(ids.map((id) => requireId(id)))])
    },
    undo: () => undoLastOperation()
  }
}

/**
 * 业务通道只注册一次，并始终委托给注入的调度入口（生产环境为 DataSourceManager）。
 * 通道本身不感知数据源，也不会在切换时更换处理函数。
 */
export function registerGoodsHandlers(dispatcher: GoodsDataDispatcher): void {
  protectedHandle(GOODS_CHANNELS.list, () => dispatcher.list())
  protectedHandle(GOODS_CHANNELS.listPage, (_event, query: unknown) => dispatcher.listPage(query))
  protectedHandle(GOODS_CHANNELS.listCartonSizes, () => dispatcher.listCartonSizes())
  protectedHandle(GOODS_CHANNELS.create, (_event, input: unknown) => dispatcher.create(input))
  protectedHandle(GOODS_CHANNELS.update, (_event, id: unknown, input: unknown) => dispatcher.update(id, input))
  protectedHandle(GOODS_CHANNELS.updateStock, (_event, id: unknown, stocks: unknown) => dispatcher.updateStock(id, stocks))
  protectedHandle(GOODS_CHANNELS.remove, (_event, id: unknown) => dispatcher.remove(id))
  protectedHandle(GOODS_CHANNELS.removeMany, (_event, ids: unknown) => dispatcher.removeMany(ids))
  protectedHandle(GOODS_CHANNELS.undo, () => dispatcher.undo())
}
