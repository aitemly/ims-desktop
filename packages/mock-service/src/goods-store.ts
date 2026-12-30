import { cartonsForStock, normalizeCartonSize, type Color, type Goods, type GoodsInput, type GoodsOverview, type GoodsPageQuery } from '@ims/contracts'

export function copyColor(color: Color): Color {
  return { ...color }
}

export function copyGoods(goods: Goods): Goods {
  return { ...goods, colors: goods.colors.map(copyColor) }
}

export function copyGoodsList(items: readonly Goods[]): Goods[] {
  return items.map(copyGoods)
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
}

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function bytesToBase64(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0
    out += BASE64_CHARS[a >> 2]
    out += BASE64_CHARS[((a & 3) << 4) | (b >> 4)]
    out += i + 1 < bytes.length ? BASE64_CHARS[((b & 15) << 2) | (c >> 6)] : '='
    out += i + 2 < bytes.length ? BASE64_CHARS[c & 63] : '='
  }
  return out
}

export function imageUrlFromChange(change: GoodsInput['image'], previous: string | null, token: string): string | null {
  if (change.kind === 'keep') return previous
  if (change.kind === 'remove') return null
  const mime = MIME_BY_EXT[change.extension.toLowerCase()] ?? 'image/png'
  if (change.data.byteLength === 0) return previous
  return `data:${mime};base64,${bytesToBase64(change.data)}`
}

export interface GoodsValidationFailure {
  readonly message: string
}

export function validateGoodsPayload(
  input: GoodsInput,
  existingGoods: readonly Goods[],
  ignoreId?: number
): GoodsValidationFailure | null {
  if (!input || typeof input !== 'object') return { message: '货品参数无效' }
  const article = typeof input.articleNumber === 'string' ? input.articleNumber.trim() : ''
  if (!article) return { message: '货号不能为空' }
  if (article.length > 100) return { message: '货号不能超过 100 个字符' }
  if (existingGoods.some((g) => g.articleNumber === article && g.id !== ignoreId)) return { message: '货号已存在' }

  if (!Number.isFinite(input.unitPrice) || input.unitPrice < 0) return { message: '货品单价须为非负数值' }
  if (!Number.isFinite(input.weight) || input.weight < 0) return { message: '货品重量须为非负数值' }
  if (!Number.isSafeInteger(input.capacity) || input.capacity < 0) return { message: '货品容量须为非负整数' }
  const carton = normalizeCartonSize(input.cartonSize)
  if (carton === null) return { message: '货品箱规格式不正确' }

  if (!Array.isArray(input.colors) || input.colors.length === 0) return { message: '请至少添加一种颜色' }
  const codes = new Set<string>()
  for (const color of input.colors) {
    const code = typeof color.code === 'string' ? color.code.trim() : ''
    if (!code) return { message: '颜色编码不能为空' }
    if (codes.has(code)) return { message: '颜色编码重复' }
    codes.add(code)
    if (!Number.isSafeInteger(color.stock) || color.stock < 0) return { message: '颜色库存须为非负整数' }
    if (!Number.isFinite(color.unitPrice) || color.unitPrice < 0) return { message: '颜色单价须为非负数值' }
    if (!Number.isFinite(color.weight) || color.weight < 0) return { message: '颜色重量须为非负数值' }
    if (!/^#[0-9a-fA-F]{6}$/.test(color.colorHex)) return { message: '颜色色值格式不正确' }
  }
  return null
}

export function buildGoodsFromInput(
  id: number,
  input: GoodsInput,
  previous: Goods | undefined,
  nextColorId: () => number,
  timestamp: string,
  token: string
): Goods {
  const usedIds = new Set<number>()
  const colors: Color[] = input.colors.map((c, index) => {
    const baseId = c.id !== undefined && !usedIds.has(c.id) ? c.id : nextColorId()
    usedIds.add(baseId)
    const prevColor = previous?.colors.find((pc) => pc.id === baseId) ?? previous?.colors[index]
    const imageUrl = c.image
      ? imageUrlFromChange(c.image, prevColor?.imageUrl ?? null, `${token}-${id}-${index}`)
      : (prevColor?.imageUrl ?? null)
    return {
      id: baseId,
      code: c.code.trim(),
      colorName: c.colorName ?? '',
      colorNameSource: c.colorNameSource ?? 'input',
      colorHex: c.colorHex,
      colorHexSource: c.colorHexSource ?? 'auto',
      imageUrl,
      stock: c.stock,
      unitPrice: c.unitPrice,
      weight: c.weight
    }
  })
  const imageUrl = imageUrlFromChange(input.image, previous?.imageUrl ?? null, `${token}-${id}-main`)
  return {
    id,
    name: input.name ?? '',
    articleNumber: input.articleNumber.trim(),
    imageUrl,
    unitPrice: input.unitPrice,
    cartonSize: normalizeCartonSize(input.cartonSize) ?? '',
    volume: input.volume,
    capacity: input.capacity,
    weight: input.weight,
    stock: colors.reduce((sum, c) => sum + c.stock, 0),
    colors,
    createdAt: previous?.createdAt ?? timestamp,
    updatedAt: timestamp
  }
}

export function computeOverview(allGoods: readonly Goods[]): GoodsOverview {
  let stock = 0
  let colors = 0
  let stockCartons = 0
  let stockVolume = 0
  let hasPackaging = false
  let totalValueCents = 0n
  for (const item of allGoods) {
    stock += item.stock
    colors += item.colors.length
    if (item.capacity > 0) {
      hasPackaging = true
      const cartons = cartonsForStock(item.stock, item.capacity) ?? 0
      stockCartons += cartons
      stockVolume += cartons * item.volume
    }
    for (const color of item.colors) {
      totalValueCents += BigInt(Math.round(color.unitPrice * 100)) * BigInt(color.stock)
    }
  }
  return {
    total: allGoods.length,
    stock,
    colors,
    stockVolume: hasPackaging ? Number(stockVolume.toFixed(4)) : null,
    stockCartons: hasPackaging ? stockCartons : null,
    totalValueCents: totalValueCents.toString()
  }
}

function compareGoods(a: Goods, b: Goods, field: string, order: 'asc' | 'desc'): number {
  let cmp = 0
  if (field === 'articleNumber') cmp = a.articleNumber.localeCompare(b.articleNumber, 'zh-CN')
  else if (field === 'stock') cmp = a.stock - b.stock
  else if (field === 'unitPrice') cmp = a.unitPrice - b.unitPrice
  else cmp = a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0
  if (cmp === 0) cmp = a.id - b.id
  return order === 'desc' ? -cmp : cmp
}

export function queryGoodsPage(allGoods: readonly Goods[], query: GoodsPageQuery): { items: Goods[]; total: number; page: number; pageSize: number; overview: GoodsOverview } {
  if (!query || typeof query !== 'object' || !Number.isSafeInteger(query.page) || query.page < 1 ||
    !Number.isSafeInteger(query.pageSize) || query.pageSize < 1 || query.pageSize > 101) {
    throw new Error('分页参数不合法')
  }
  const keyword = (query.keyword ?? '').trim().toLowerCase()
  const filtered = keyword
    ? allGoods.filter((item) =>
        item.articleNumber.toLowerCase().includes(keyword) ||
        item.name.toLowerCase().includes(keyword) ||
        item.colors.some((c) => c.code.toLowerCase().includes(keyword) || c.colorName.toLowerCase().includes(keyword)))
    : [...allGoods]

  const field = query.sort?.field ?? 'updatedAt'
  const order = query.sort?.order ?? 'desc'
  filtered.sort((a, b) => compareGoods(a, b, field, order))

  const total = filtered.length
  const pageCount = Math.max(1, Math.ceil(total / query.pageSize))
  const page = Math.min(Math.max(1, query.page), pageCount)
  const start = (page - 1) * query.pageSize
  return {
    items: filtered.slice(start, start + query.pageSize).map(copyGoods),
    total,
    page,
    pageSize: query.pageSize,
    overview: computeOverview(allGoods)
  }
}
