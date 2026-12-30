import type {
  Color,
  ColorHexSource,
  ColorNameSource,
  Goods,
  GoodsImageChange,
  GoodsMutationResult,
  GoodsOverview,
  GoodsPage,
  GoodsSortField,
  ExportRequest,
  GoodsUndoResult
} from '@ims/contracts'
import type { AdapterContext, GoodsBackend } from './router.ts'
import { OUTCOME_UNKNOWN_MESSAGE, isOutcomeUnknownError } from '@ims/contracts'
import type { RemoteRequestOptions } from './http.ts'
import type { RemoteRequester } from './http.ts'
import { REMOTE_SOURCE_CAPABILITIES } from '@ims/contracts'

const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER
const BUSINESS_ERROR_CODES = new Set([
  'INVALID_INPUT',
  'CONFLICT',
  'ARTICLE_NUMBER_CONFLICT',
  'COLOR_CODE_CONFLICT',
  'IMMUTABLE_FIELD',
  'PAYLOAD_TOO_LARGE',
  'NOT_FOUND'
])
const IMAGE_MIMES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
}

export class RemoteGoodsError extends Error {
  readonly code: string
  readonly status?: number
  readonly requestId?: string

  constructor(code: string, message: string, options: { status?: number; requestId?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'RemoteGoodsError'
    this.code = code
    this.status = options.status
    this.requestId = options.requestId
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', `${label} 格式不正确`)
  return value
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', `${label} 格式不正确`)
  return value
}

function inputText(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new RemoteGoodsError('INVALID_INPUT', `${label} 格式不正确`)
  return value
}

function inputRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new RemoteGoodsError('INVALID_INPUT', `${label} 格式不正确`)
  return value
}

function positiveId(value: unknown, label: string): number {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) {
    throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', `${label} 不是有效的远端 ID`)
  }
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id > MAX_SAFE_INTEGER) {
    throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', `${label} 超出安全范围`)
  }
  return id
}

function versionText(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) {
    throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', '远端版本格式不正确')
  }
  return value
}

function integerValue(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_SAFE_INTEGER) {
    throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', `${label} 不是安全整数`)
  }
  return value
}

function decimalNumber(value: unknown, label: string): number {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value)) {
    throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', `${label} 不是有效十进制字符串`)
  }
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0 || number > MAX_SAFE_INTEGER) {
    throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', `${label} 超出安全范围`)
  }
  return number
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', `${label} 不是有效值`)
  }
  return value as T
}

function imageUrl(image: unknown): string | null {
  if (image === null) return null
  const value = objectValue(image, '图片')
  const id = stringValue(value.id, '图片 ID')
  return `ims-image://remote/${id}`
}

function colorFromDto(value: unknown): Color {
  const item = objectValue(value, '颜色')
  return {
    id: positiveId(item.id, '颜色 ID'),
    code: stringValue(item.code, '颜色编码'),
    colorName: stringValue(item.colorName, '颜色名称'),
    colorNameSource: enumValue(item.colorNameSource, ['auto', 'input'] as const, '颜色名称来源') as ColorNameSource,
    colorHex: stringValue(item.colorHex, '色值'),
    colorHexSource: enumValue(item.colorHexSource, ['auto', 'picker', 'input'] as const, '色值来源') as ColorHexSource,
    imageUrl: imageUrl(item.image),
    stock: integerValue(item.stock, '库存'),
    unitPrice: decimalNumber(item.unitPrice, '颜色单价'),
    weight: decimalNumber(item.weight, '颜色重量')
  }
}

function goodsFromDto(value: unknown): Goods {
  const item = objectValue(value, '货品')
  if (!Array.isArray(item.colors)) {
    throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', '货品颜色列表格式不正确')
  }
  return {
    id: positiveId(item.id, '货品 ID'),
    version: versionText(item.version),
    name: stringValue(item.name, '货品名称'),
    articleNumber: stringValue(item.articleNumber, '货号'),
    imageUrl: imageUrl(item.image),
    unitPrice: decimalNumber(item.unitPrice, '单价'),
    cartonSize: stringValue(item.cartonSize, '箱规'),
    volume: decimalNumber(item.volume, '体积'),
    capacity: integerValue(item.capacity, '容量'),
    weight: decimalNumber(item.weight, '重量'),
    stock: integerValue(item.stock, '库存'),
    colors: item.colors.map(colorFromDto),
    createdAt: stringValue(item.createdAt, '创建时间'),
    updatedAt: stringValue(item.updatedAt, '更新时间')
  }
}

function decimalInput(value: unknown, decimals: number, label: string): string {
  const number = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  if (!Number.isFinite(number) || number < 0 || number > MAX_SAFE_INTEGER) {
    throw new RemoteGoodsError('INVALID_INPUT', `${label} 必须为有效的非负数`)
  }
  const fixed = number.toFixed(decimals)
  if (Number(fixed) !== number) {
    throw new RemoteGoodsError('INVALID_INPUT', `${label} 最多保留 ${decimals} 位小数`)
  }
  return fixed.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1')
}

function safeIntInput(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_SAFE_INTEGER) {
    throw new RemoteGoodsError('INVALID_INPUT', `${label} 必须为非负安全整数`)
  }
  return value
}

/**
 * 远端 `GoodsBackend`：只负责 API DTO 转换、版本缓存和 HTTP 映射。
 * 写请求绝不重试或访问本地；未缓存版本时拒绝提交，绝不自动查询最新版本绕过乐观锁。
 */
export class RemoteGoodsDataAccess implements GoodsBackend {
  readonly capabilities = { undo: REMOTE_SOURCE_CAPABILITIES.undo, importExcel: REMOTE_SOURCE_CAPABILITIES.importExcel }
  private readonly versions = new Map<string, string>()

  constructor(private readonly client: RemoteRequester) {}

  async list(context: AdapterContext): Promise<Goods[]> {
    const first = await this.fetchPage(context, { page: 1, pageSize: 100 })
    const items = [...first.items]
    const pageCount = Math.ceil(first.total / 100)
    for (let page = 2; page <= pageCount; page += 1) {
      const next = await this.fetchPage(context, { page, pageSize: 100 })
      items.push(...next.items)
    }
    return items
  }

  async listPage(context: AdapterContext, query: unknown): Promise<GoodsPage> {
    if (!isRecord(query)) throw new RemoteGoodsError('INVALID_INPUT', '分页查询参数格式不正确')
    const page = query.page
    const pageSize = query.pageSize
    if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1) {
      throw new RemoteGoodsError('INVALID_INPUT', '页码必须为正整数')
    }
    if (typeof pageSize !== 'number' || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new RemoteGoodsError('INVALID_INPUT', '每页条数应为 1–100')
    }
    const keyword = query.keyword === undefined ? undefined : inputText(query.keyword, '搜索关键词')
    if (keyword !== undefined && keyword.length > 200) {
      throw new RemoteGoodsError('INVALID_INPUT', '搜索关键词最长 200 个字符')
    }

    let sortField: GoodsSortField | undefined
    let sortOrder: 'asc' | 'desc' | undefined
    if (query.sort !== undefined && query.sort !== null) {
      const sort = inputRecord(query.sort, '排序参数')
      const field = inputText(sort.field, '排序字段')
      const order = inputText(sort.order, '排序方向')
      if (!['articleNumber', 'stock', 'unitPrice', 'updatedAt'].includes(field)) {
        throw new RemoteGoodsError('INVALID_INPUT', '排序字段不受支持')
      }
      if (order !== 'asc' && order !== 'desc') throw new RemoteGoodsError('INVALID_INPUT', '排序方向不受支持')
      sortField = field as GoodsSortField
      sortOrder = order
    }
    return this.fetchPage(context, { page, pageSize, keyword, sortField, sortOrder })
  }

  async listCartonSizes(context: AdapterContext): Promise<string[]> {
    const value = await this.requestValue<unknown>({ path: '/api/v1/goods/carton-sizes', signal: context.signal })
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', '箱规列表格式不正确')
    }
    return value
  }

  async create(context: AdapterContext, input: unknown): Promise<GoodsMutationResult> {
    return this.mutation(async () => {
      const body = await this.toRemoteInput(input, false)
      const response = await this.client.request<unknown>({
        method: 'POST',
        path: '/api/v1/goods',
        body,
        timeoutMs: 30_000
      })
      if (!response.ok) return { ok: false as const, message: response.error.message }
      const value = objectValue(response.value, '创建结果')
      const goods = goodsFromDto(value.goods)
      this.remember(context, goods)
      return { ok: true as const, goods }
    })
  }

  async update(context: AdapterContext, id: unknown, input: unknown): Promise<GoodsMutationResult> {
    const goodsId = safeIntInput(id, '货品 ID')
    const version = this.versions.get(this.key(context, goodsId))
    if (!version) return { ok: false, message: '请重新加载货品后再保存' }

    return this.mutation(async () => {
      const body = await this.toRemoteInput(input, true)
      const response = await this.client.request<unknown>({
        method: 'PUT',
        path: `/api/v1/goods/${goodsId}`,
        ifMatch: `"${version}"`,
        body,
        timeoutMs: 30_000
      })
      if (!response.ok) return { ok: false as const, message: response.error.message }
      const value = objectValue(response.value, '更新结果')
      const goods = goodsFromDto(value.goods)
      this.remember(context, goods)
      return { ok: true as const, goods }
    })
  }

  async updateStock(context: AdapterContext, id: unknown, stocks: unknown): Promise<GoodsMutationResult> {
    const goodsId = safeIntInput(id, '货品 ID')
    const version = this.versions.get(this.key(context, goodsId))
    if (!version) return { ok: false, message: '请重新加载货品后再修改库存' }
    if (!Array.isArray(stocks)) return { ok: false, message: '库存参数格式不正确' }

    return this.mutation(async () => {
      const colors = stocks.map((item) => {
        const stock = objectValue(item, '库存项')
        const colorId = safeIntInput(stock.id, '颜色 ID')
        return { id: String(colorId), stock: safeIntInput(stock.stock, '库存') }
      })
      const response = await this.client.request<unknown>({
        method: 'PUT',
        path: `/api/v1/goods/${goodsId}/stocks`,
        ifMatch: `"${version}"`,
        undoContext: context.undoContextId,
        body: { colors },
        timeoutMs: 30_000
      })
      if (!response.ok) return { ok: false as const, message: response.error.message }
      const value = objectValue(response.value, '库存更新结果')
      const goods = goodsFromDto(value.goods)
      this.remember(context, goods)
      return { ok: true as const, goods }
    })
  }

  async remove(context: AdapterContext, id: unknown): Promise<void> {
    const goodsId = safeIntInput(id, '货品 ID')
    const version = this.versions.get(this.key(context, goodsId))
    if (!version) throw new RemoteGoodsError('CONFLICT', '请刷新列表后再删除货品')

    const response = await this.client.request<unknown>({
      method: 'DELETE',
      path: `/api/v1/goods/${goodsId}`,
      ifMatch: `"${version}"`,
      undoContext: context.undoContextId,
      timeoutMs: 30_000
    })
    if (!response.ok) throw new RemoteGoodsError(response.error.code, response.error.message, {
      status: response.status,
      requestId: response.error.requestId
    })
    this.versions.delete(this.key(context, goodsId))
  }

  async removeMany(context: AdapterContext, ids: unknown): Promise<void> {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) {
      throw new RemoteGoodsError('INVALID_INPUT', '每批需选择 1–100 件货品')
    }
    const uniqueIds = [...new Set(ids.map((id) => safeIntInput(id, '货品 ID')))]
    const items = uniqueIds.map((id) => {
      const version = this.versions.get(this.key(context, id))
      if (!version) throw new RemoteGoodsError('CONFLICT', '请刷新列表后再删除所选货品')
      return { id: String(id), version }
    })

    const response = await this.client.request<unknown>({
      method: 'POST',
      path: '/api/v1/goods/bulk-delete',
      undoContext: context.undoContextId,
      body: { items },
      timeoutMs: 30_000
    })
    if (!response.ok) throw new RemoteGoodsError(response.error.code, response.error.message, {
      status: response.status,
      requestId: response.error.requestId
    })
    for (const item of items) this.versions.delete(this.key(context, Number(item.id)))
  }

  async undo(context: AdapterContext): Promise<GoodsUndoResult> {
    try {
      const response = await this.client.request<{ summary: string }>({
        method: 'POST', path: '/api/v1/undo', undoContext: context.undoContextId, body: {}, timeoutMs: 30_000
      })
      if (!response.ok) {
        if (response.error.code === 'UNDO_EMPTY') return { ok: false, message: '没有可撤销的操作' }
        if (response.error.code === 'UNDO_CONFLICT') return { ok: false, message: response.error.message }
        throw new RemoteGoodsError(response.error.code, response.error.message, { status: response.status, requestId: response.error.requestId })
      }
      const prefix = `${context.generation}:`
      for (const key of this.versions.keys()) if (key.startsWith(prefix)) this.versions.delete(key)
      return { ok: true, summary: response.value.summary }
    } catch (error) {
      if (isOutcomeUnknownError(error)) throw new RemoteGoodsError('OUTCOME_UNKNOWN', OUTCOME_UNKNOWN_MESSAGE, { cause: error })
      throw error
    }
  }

  async prepareExportSnapshot(_context: AdapterContext, request: ExportRequest): Promise<{ goods: Goods[] }> {
    const response = await this.client.request<{ goods: unknown[] }>({
      method: 'POST',
      path: '/api/v1/exports/prepare',
      body: { ...request, goodsIds: request.goodsIds.map(String) },
      timeoutMs: 60_000
    })
    if (!response.ok) throw new RemoteGoodsError(response.error.code, response.error.message, { status: response.status, requestId: response.error.requestId })
    if (!Array.isArray(response.value?.goods)) throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', '远端导出快照格式不正确')
    return { goods: response.value.goods.map(goodsFromDto) }
  }

  private async fetchPage(
    context: AdapterContext,
    query: {
      page: number
      pageSize: number
      keyword?: string
      sortField?: GoodsSortField
      sortOrder?: 'asc' | 'desc'
    }
  ): Promise<GoodsPage> {
    const value = objectValue(await this.requestValue<unknown>({
      path: '/api/v1/goods',
      signal: context.signal,
      query: {
        page: query.page,
        pageSize: query.pageSize,
        keyword: query.keyword,
        sortField: query.sortField,
        sortOrder: query.sortOrder
      }
    }), '货品页')

    if (!Array.isArray(value.items) || !isRecord(value.overview)) {
      throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', '货品页结构不正确')
    }
    const items = value.items.map((item) => {
      const goods = goodsFromDto(item)
      this.remember(context, goods)
      return goods
    })
    const overview = this.overviewFromDto(value.overview)
    return {
      items,
      total: integerValue(value.total, '总数'),
      page: integerValue(value.page, '页码'),
      pageSize: integerValue(value.pageSize, '每页条数'),
      overview
    }
  }

  private overviewFromDto(value: Record<string, unknown>): GoodsOverview {
    const stockVolume = value.stockVolume === null ? null : decimalNumber(value.stockVolume, '库存体积')
    let stockCartons: number | null = null
    if (value.stockCartons !== null) {
      if (typeof value.stockCartons !== 'string' || !/^\d+$/.test(value.stockCartons)) {
        throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', '箱数格式不正确')
      }
      stockCartons = decimalNumber(value.stockCartons, '箱数')
    }
    if (typeof value.stock !== 'string' || !/^\d+$/.test(value.stock)) {
      throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', '库存总数格式不正确')
    }
    if (typeof value.totalValueCents !== 'string' || !/^\d+$/.test(value.totalValueCents)) {
      throw new RemoteGoodsError('INVALID_SERVER_RESPONSE', '货品总值格式不正确')
    }
    return {
      total: integerValue(value.total, '货品总数'),
      stock: decimalNumber(value.stock, '库存总数'),
      colors: integerValue(value.colors, '颜色总数'),
      stockVolume,
      stockCartons,
      totalValueCents: value.totalValueCents
    }
  }

  private async toRemoteInput(input: unknown, isUpdate: boolean): Promise<Record<string, unknown>> {
    if (!isRecord(input)) throw new RemoteGoodsError('INVALID_INPUT', '货品参数格式不正确')
    const body: Record<string, unknown> = {}
    const include = (key: string) => !isUpdate || input[key] !== undefined

    if (input.articleNumber !== undefined) body.articleNumber = inputText(input.articleNumber, '货号')
    else throw new RemoteGoodsError('INVALID_INPUT', '货号不能为空')

    if (input.name !== undefined && include('name')) body.name = inputText(input.name, '货品名称')
    if (input.unitPrice !== undefined && include('unitPrice')) body.unitPrice = decimalInput(input.unitPrice, 2, '单价')
    if (input.weight !== undefined && include('weight')) body.weight = decimalInput(input.weight, 4, '重量')
    if (input.cartonSize !== undefined && include('cartonSize')) body.cartonSize = inputText(input.cartonSize, '箱规')
    if (input.capacity !== undefined && include('capacity')) body.capacity = safeIntInput(input.capacity, '容量')
    if (body.image === undefined && input.image !== undefined) body.image = await this.toRemoteImage(input.image)
    if (!isUpdate) {
      body.image ??= { kind: 'keep' }
      body.name ??= ''
      body.cartonSize ??= ''
      body.capacity ??= 0
      if (body.unitPrice === undefined || body.weight === undefined) {
        throw new RemoteGoodsError('INVALID_INPUT', '创建货品必须提供单价和重量')
      }
    }

    if (!Array.isArray(input.colors) || input.colors.length === 0) {
      throw new RemoteGoodsError('INVALID_INPUT', '至少需要一种颜色')
    }
    const colors: Record<string, unknown>[] = []
    for (const value of input.colors) {
      if (!isRecord(value)) throw new RemoteGoodsError('INVALID_INPUT', '颜色参数格式不正确')
      const color: Record<string, unknown> = {
        code: inputText(value.code, '颜色编码'),
        colorHex: inputText(value.colorHex, '色值').toUpperCase()
      }
      if (value.id !== undefined) color.id = String(safeIntInput(value.id, '颜色 ID'))
      if (value.colorName !== undefined) color.colorName = inputText(value.colorName, '颜色名称')
      if (value.colorNameSource !== undefined) color.colorNameSource = inputText(value.colorNameSource, '颜色名称来源')
      if (value.colorHexSource !== undefined) color.colorHexSource = inputText(value.colorHexSource, '色值来源')
      if (value.stock !== undefined) color.stock = safeIntInput(value.stock, '库存')
      if (value.unitPrice !== undefined) color.unitPrice = decimalInput(value.unitPrice, 2, '颜色单价')
      if (value.weight !== undefined) color.weight = decimalInput(value.weight, 4, '颜色重量')
      color.image = await this.toRemoteImage(value.image)
      colors.push(color)
    }
    body.colors = colors
    return body
  }

  private async toRemoteImage(image: unknown): Promise<Record<string, unknown>> {
    if (image === undefined || image === null) return { kind: 'keep' }
    if (!isRecord(image)) throw new RemoteGoodsError('INVALID_INPUT', '图片参数格式不正确')
    if (image.kind === 'keep' || image.kind === 'remove') return { kind: image.kind }
    if (image.kind !== 'replace') throw new RemoteGoodsError('INVALID_INPUT', '图片参数无效')

    const data = image.data
    if (!(data instanceof Uint8Array) || data.byteLength === 0) {
      throw new RemoteGoodsError('INVALID_INPUT', '上传图片为空')
    }
    const extension = typeof image.extension === 'string' ? image.extension.toLowerCase() : ''
    const mime = IMAGE_MIMES[extension]
    if (!mime) throw new RemoteGoodsError('INVALID_INPUT', '图片格式不受支持')

    const form = new FormData()
    const copy = new Uint8Array(data)
    form.append('file', new Blob([copy], { type: mime }), `image.${extension === 'jpeg' ? 'jpg' : extension}`)
    const uploaded = objectValue(await this.requestValue<unknown>({
      method: 'POST',
      path: '/api/v1/images',
      form,
      timeoutMs: 120_000
    }), '图片上传结果')
    return { kind: 'replace', imageId: inputText(uploaded.id, '图片 ID') }
  }

  private async requestValue<T>(options: RemoteRequestOptions): Promise<T> {
    const response = await this.client.request<T>(options)
    if (response.ok) return response.value
    throw new RemoteGoodsError(response.error.code, response.error.message, {
      status: response.status,
      requestId: response.error.requestId
    })
  }

  private async mutation(run: () => Promise<GoodsMutationResult>): Promise<GoodsMutationResult> {
    try {
      return await run()
    } catch (error) {
      // OUTCOME_UNKNOWN 绝不改写成普通业务失败诱导重试；单独抛出并保留明确提示
      if (isOutcomeUnknownError(error)) {
        throw new RemoteGoodsError('OUTCOME_UNKNOWN', OUTCOME_UNKNOWN_MESSAGE, { cause: error })
      }
      if (error instanceof RemoteGoodsError && BUSINESS_ERROR_CODES.has(error.code)) {
        return { ok: false, message: error.message }
      }
      throw error
    }
  }

  private remember(context: AdapterContext, goods: Goods): void {
    if (goods.version) this.versions.set(this.key(context, goods.id), goods.version)
  }

  private key(context: AdapterContext, id: number): string {
    return `${context.generation}:${id}`
  }
}
