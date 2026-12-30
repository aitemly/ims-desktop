import {
  GOODS_IMAGE_EXTENSIONS, GOODS_IMAGE_MAX_BYTES, IMPORT_IMAGE_MAX_TOTAL_BYTES, MEASUREMENT_DECIMALS,
  normalizeCartonSize, volumeFromCartonSize,
  type Goods, type GoodsAttributes, type ColorInput, type GoodsImageChange, type GoodsInput
} from '@ims/contracts'

export class GoodsValidationError extends Error {}

const COLOR_HEX_PATTERN = /^#[0-9a-fA-F]{6}$/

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

export function requireNumber(value: unknown, label: string, decimals: number, max = Number.MAX_SAFE_INTEGER): number {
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
    volume: calculatedVolume,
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

export function normalizeInput(value: unknown, existing?: Goods): GoodsInput {
  const input = value as Partial<Record<keyof GoodsInput, unknown>> | null
  // 更新时省略的货品级字段一律沿用现有值，避免部分提交悄悄清空名称或属性
  const attributes = normalizeAttributes({
    unitPrice: input?.unitPrice === undefined ? existing?.unitPrice : input.unitPrice,
    cartonSize: input?.cartonSize === undefined ? existing?.cartonSize ?? '' : input.cartonSize,
    capacity: input?.capacity === undefined ? existing?.capacity ?? 0 : input.capacity,
    weight: input?.weight === undefined ? existing?.weight : input.weight
  }, '货品')
  return {
    name: optionalText(input?.name === undefined ? existing?.name ?? '' : input.name, '货品名称', 200),
    articleNumber: requireText(input?.articleNumber, '货号', 100),
    image: normalizeImage(input?.image),
    ...attributes,
    colors: normalizeColors(input?.colors, attributes)
  }
}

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


