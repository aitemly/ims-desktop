import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestViteServer } from './helpers/test-server.mjs'
import { registerSharedContract } from './helpers/remote-goods-contract.mjs'

let server
let RemoteHttpClient
let RemoteGoodsDataAccess
let RemoteGoodsError
let createLocalGoodsDataAccess
let databaseModule
let testDirectory

const context = (generation = 0) => ({ source: 'remote', generation, undoContextId: 'undo-context' })

before(async () => {
  testDirectory = await mkdtemp(join(tmpdir(), 'ims-remote-goods-'))
  globalThis.__imsRemoteGoodsTest = { directory: testDirectory }
  server = await createTestViteServer({
    root: new URL('..', import.meta.url).pathname,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'test-remote-goods-electron',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0test-remote-goods-electron' : null },
      load(id) {
        if (id !== '\0test-remote-goods-electron') return null
        return `
          export const app = { getPath: () => globalThis.__imsRemoteGoodsTest.directory };
          export const ipcMain = { handle: () => {} };
          export const net = { fetch: (...args) => globalThis.__imsRemoteGoodsTest.fetch(...args) };
          export const safeStorage = {};
          export const BrowserWindow = { getAllWindows: () => [] };
          export const protocol = { handle: () => {} };
        `
      }
    }]
  })
  ;({ RemoteHttpClient } = await server.ssrLoadModule('/src/main/remote/client.ts'))
  ;({ RemoteGoodsDataAccess, RemoteGoodsError } = await server.ssrLoadModule('/packages/adapter/src/remote-goods.ts'))
  databaseModule = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  databaseModule.initializeDatabase()
  ;({ createLocalGoodsDataAccess } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts'))
})

after(async () => {
  databaseModule?.closeDatabase()
  await server?.close()
  delete globalThis.__imsRemoteGoodsTest
  if (testDirectory) await rm(testDirectory, { recursive: true, force: true })
})

function resetLocal() {
  const database = databaseModule.getDatabase()
  database.exec('DELETE FROM goods_colors; DELETE FROM goods;')
}

function apiGoods({
  id,
  version = 1,
  articleNumber,
  name = '',
  unitPrice = '1',
  cartonSize = '',
  capacity = 0,
  weight = '0',
  colors = [],
  image = null,
  volume,
  createdAt = '2026-12-24T00:00:00Z',
  updatedAt = createdAt
}) {
  const volumeValue = volume ?? computeVolume(cartonSize)
  const stock = colors.reduce((sum, color) => sum + color.stock, 0)
  return {
    id: String(id),
    version: String(version),
    name,
    articleNumber,
    image,
    unitPrice: decimalString(unitPrice),
    cartonSize,
    volume: decimalString(volumeValue),
    capacity,
    weight: decimalString(weight),
    stock,
    colors,
    createdAt,
    updatedAt
  }
}

function apiColor({ id, code, colorName = '', colorNameSource, colorHex = '#000000', colorHexSource = 'input', stock = 0, unitPrice = '0', weight = '0', image = null }) {
  return {
    id: String(id),
    code,
    colorName,
    colorNameSource: colorNameSource ?? (colorName ? 'input' : 'auto'),
    colorHex: colorHex.toUpperCase(),
    colorHexSource,
    image,
    stock,
    unitPrice: decimalString(unitPrice),
    weight: decimalString(weight)
  }
}

function decimalString(value) {
  const number = Number(value)
  return String(Number(number.toFixed(4)))
}

function computeVolume(cartonSize) {
  if (!cartonSize) return 0
  const [x, y, z] = cartonSize.split('*').map(Number)
  return Number(((x * y * z) / 1_000_000).toFixed(4))
}

function priceCents(price) {
  return BigInt(Math.round(Number(price) * 100))
}

class FakeRemoteServer {
  constructor() {
    this.goods = []
    this.undoEntries = []
    this.images = new Map()
    this.calls = []
    this.nextGoodsId = 1
    this.nextColorId = 1
    this.failNext = null
    this.externalVersionEdits = true
  }

  fetch = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = (init.method ?? 'GET').toUpperCase()
    const headers = new Headers(init.headers)
    const path = parsed.pathname.startsWith('/ims/') ? parsed.pathname.slice(4) : parsed.pathname
    const entry = { method, path, query: parsed.searchParams, headers, body: init.body }
    this.calls.push(entry)
    this.currentUndoContext = headers.get('x-undo-context')
    if (this.failNext) {
      const failure = this.failNext
      this.failNext = null
      if (failure instanceof Error) throw failure
      return failure
    }

    if (method === 'POST' && path === '/api/v1/images') {
      assert.ok(init.body instanceof FormData)
      const file = init.body.get('file')
      assert.ok(file && typeof file.arrayBuffer === 'function')
      const bytes = Buffer.from(await file.arrayBuffer())
      const id = randomUUID()
      const ref = {
        id,
        url: `/api/v1/images/${id}`,
        contentType: file.type || 'application/octet-stream',
        sizeBytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex')
      }
      this.images.set(id, ref)
      return jsonResponse({ ok: true, value: ref }, 201)
    }

    if (method === 'GET' && path === '/api/v1/goods') {
      return this.list(parsed.searchParams)
    }
    if (method === 'GET' && path === '/api/v1/goods/carton-sizes') {
      const sizes = [...new Set(this.goods.map((item) => item.cartonSize).filter(Boolean))].sort((a, b) => Number(a.split('*')[0]) - Number(b.split('*')[0]))
      return jsonResponse({ ok: true, value: sizes })
    }
    if (method === 'POST' && path === '/api/v1/goods') {
      const body = await bodyJson(entry)
      if (this.goods.some((item) => item.articleNumber === body.articleNumber)) return errorResponse('ARTICLE_NUMBER_CONFLICT', '货号已存在', 409)
      const codes = body.colors.map((color) => color.code)
      if (codes.some((code, index) => codes.indexOf(code) !== index)) return errorResponse('INVALID_INPUT', '颜色编码重复', 422)
      if (this.goods.some((item) => item.colors.some((color) => codes.includes(color.code)))) return errorResponse('COLOR_CODE_CONFLICT', '颜色编码已存在', 409)
      const goodsId = this.nextGoodsId++
      const now = '2026-12-24T00:00:00Z'
      const record = apiGoods({
        id: goodsId,
        articleNumber: body.articleNumber,
        name: body.name ?? '',
        unitPrice: body.unitPrice,
        cartonSize: body.cartonSize ?? '',
        capacity: body.capacity ?? 0,
        weight: body.weight,
        image: this.imageFromChange(body.image),
        colors: body.colors.map((color) => this.colorFromInput(color, body))
      })
      record.createdAt = now
      record.updatedAt = now
      this.goods.push(record)
      return jsonResponse({ ok: true, value: { goods: record, changed: true } }, 201, { etag: '"1"' })
    }
    if (method === 'POST' && path === '/api/v1/goods/bulk-delete') {
      const body = await bodyJson(entry)
      for (const item of body.items) {
        const current = this.goods.find((goods) => goods.id === item.id)
        if (current && current.version !== item.version) return errorResponse('CONFLICT', '版本冲突', 409)
      }
      const deletedIds = []
      const deletedItems = []
      for (const item of body.items) {
        if (this.goods.some((goods) => goods.id === item.id)) {
          deletedItems.push(structuredClone(this.goods.find((goods) => goods.id === item.id)))
          this.goods = this.goods.filter((goods) => goods.id !== item.id)
          if (!deletedIds.includes(item.id)) deletedIds.push(item.id)
        }
      }
      if (deletedItems.length) this.recordUndo('delete', deletedItems)
      return jsonResponse({ ok: true, value: { deletedIds } })
    }

    if (method === 'POST' && path === '/api/v1/undo') {
      const contextId = headers.get('x-undo-context')
      let index = -1
      for (let i = this.undoEntries.length - 1; i >= 0; i -= 1) {
        if (this.undoEntries[i].contextId === contextId) { index = i; break }
      }
      if (index < 0) return errorResponse('UNDO_EMPTY', '没有可撤销的操作', 409)
      const [entry] = this.undoEntries.splice(index, 1)
      if (entry.kind === 'stock') {
        const data = entry.items[0]
        const current = this.goods.find((goods) => goods.id === data.goodsId)
        if (!current) return errorResponse('UNDO_CONFLICT', '货品不存在', 409)
        for (const prev of data.previous) {
          const color = current.colors.find((item) => item.id === prev.id)
          if (color) color.stock = prev.stock
        }
        current.stock = current.colors.reduce((sum, color) => sum + color.stock, 0)
        current.version = String(Number(current.version) + 1)
        return jsonResponse({ ok: true, value: { summary: '已撤销库存修改' } })
      }
      for (const item of entry.items) this.goods.push({ ...item, version: String(Number(item.version) + 1) })
      return jsonResponse({ ok: true, value: { summary: '已撤销删除' } })
    }

    const stockMatch = /^\/api\/v1\/goods\/(\d+)\/stocks$/.exec(path)
    if (stockMatch && method === 'PUT') {
      const current = this.goods.find((goods) => goods.id === String(stockMatch[1]))
      if (!current) return errorResponse('NOT_FOUND', '货品不存在', 404)
      if (headers.get('if-match') !== `"${current.version}"`) return errorResponse('CONFLICT', '版本冲突', 409)
      const body = await bodyJson(entry)
      if (body.colors.length !== current.colors.length || body.colors.some((item) => !current.colors.some((color) => color.id === item.id))) {
        return errorResponse('INVALID_INPUT', '库存集合不完整', 422)
      }
      const previousStocks = current.colors.map((color) => ({ id: color.id, stock: color.stock }))
      const nextColors = current.colors.map((color) => ({
        ...color,
        stock: body.colors.find((item) => item.id === color.id).stock
      }))
      const changed = nextColors.some((color, index) => color.stock !== current.colors[index].stock)
      const next = apiGoods({ ...current, version: changed ? Number(current.version) + 1 : Number(current.version), colors: nextColors, updatedAt: changed ? '2026-12-24T00:01:00Z' : current.updatedAt })
      Object.assign(current, next)
      if (changed) this.recordUndo('stock', [{ goodsId: current.id, previous: previousStocks }])
      return jsonResponse({ ok: true, value: { goods: current, changed } }, 200, { etag: `"${current.version}"` })
    }

    const itemMatch = /^\/api\/v1\/goods\/(\d+)$/.exec(path)
    if (itemMatch) {
      const id = itemMatch[1]
      const current = this.goods.find((goods) => goods.id === id)
      if (method === 'GET') {
        if (!current) return errorResponse('NOT_FOUND', '货品不存在', 404)
        return jsonResponse({ ok: true, value: current }, 200, { etag: `"${current.version}"` })
      }
      if (method === 'DELETE') {
        if (!current) return new Response(null, { status: 204 })
        if (headers.get('if-match') !== `"${current.version}"`) return errorResponse('CONFLICT', '版本冲突', 409)
        this.recordUndo('delete', [structuredClone(current)])
        this.goods = this.goods.filter((goods) => goods.id !== id)
        return new Response(null, { status: 204 })
      }
      if (method === 'PUT') {
        if (!current) return errorResponse('NOT_FOUND', '货品不存在', 404)
        if (headers.get('if-match') !== `"${current.version}"`) return errorResponse('CONFLICT', '版本冲突', 409)
        const body = await bodyJson(entry)
        if (body.articleNumber !== current.articleNumber) return errorResponse('IMMUTABLE_FIELD', '货号不可修改', 422)
        if (body.colors.some((color) => color.id && current.colors.some((item) => item.id === color.id && item.code !== color.code))) {
          return errorResponse('IMMUTABLE_FIELD', '颜色编码不可修改', 422)
        }
        const next = apiGoods({
          id: current.id,
          version: Number(current.version) + 1,
          articleNumber: current.articleNumber,
          name: body.name ?? current.name,
          unitPrice: body.unitPrice ?? current.unitPrice,
          cartonSize: body.cartonSize ?? current.cartonSize,
          capacity: body.capacity ?? current.capacity,
          weight: body.weight ?? current.weight,
          image: body.image === undefined || body.image.kind === 'keep' ? current.image : this.imageFromChange(body.image),
          colors: body.colors.map((color) => this.colorFromInput(color, body, current)),
          createdAt: current.createdAt,
          updatedAt: '2026-12-24T00:02:00Z'
        })
        const changed = JSON.stringify({ ...next, version: current.version, updatedAt: current.updatedAt }) !== JSON.stringify(current)
        if (changed) Object.assign(current, next)
        return jsonResponse({ ok: true, value: { goods: current, changed } }, 200, { etag: `"${current.version}"` })
      }
    }

    return errorResponse('NOT_FOUND', `未实现 ${method} ${path}`, 404)
  }

  recordUndo(kind, items, contextId) {
    this.undoEntries.push({ kind, items, contextId: contextId ?? this.currentUndoContext })
  }

  imageFromChange(change) {
    if (!change || change.kind === 'keep') return null
    if (change.kind === 'remove') return null
    if (change.kind === 'replace') return this.images.get(change.imageId) ?? null
    return null
  }

  colorFromInput(color, goodsInput, current) {
    const previous = color.id && current ? current.colors.find((item) => item.id === color.id) : undefined
    const unitPrice = color.unitPrice ?? goodsInput.unitPrice ?? previous?.unitPrice ?? '0'
    const weight = color.weight ?? goodsInput.weight ?? previous?.weight ?? '0'
    return apiColor({
      id: previous ? Number(color.id) : this.nextColorId++,
      code: color.code,
      colorName: color.colorName ?? '',
      colorNameSource: color.colorNameSource,
      colorHex: color.colorHex,
      colorHexSource: color.colorHexSource ?? 'input',
      stock: color.stock ?? 0,
      unitPrice,
      weight,
      image: this.imageFromChange(color.image)
    })
  }

  list(search) {
    const page = Number(search.get('page') ?? '1')
    const pageSize = Number(search.get('pageSize') ?? '10')
    const keyword = (search.get('keyword') ?? '').trim().toLowerCase()
    const sortField = search.get('sortField')
    const sortOrder = search.get('sortOrder') === 'asc' ? 1 : -1
    let filtered = this.goods.filter((goods) => !keyword || goods.name.toLowerCase().includes(keyword) || goods.articleNumber.toLowerCase().includes(keyword) || goods.colors.some((color) => color.code.toLowerCase().includes(keyword)))
    filtered = [...filtered].sort((left, right) => {
      if (!sortField) return (right.updatedAt.localeCompare(left.updatedAt) || Number(right.id) - Number(left.id))
      const value = (goods) => sortField === 'articleNumber' ? goods.articleNumber : sortField === 'stock' ? goods.stock : sortField === 'unitPrice' ? Number(goods.unitPrice) : goods.updatedAt
      const order = typeof value(left) === 'string' ? value(left).localeCompare(value(right)) * sortOrder : (value(left) - value(right)) * sortOrder
      return order || (Number(left.id) - Number(right.id)) * sortOrder
    })
    const total = filtered.length
    const lastPage = total === 0 ? 1 : Math.ceil(total / pageSize)
    const actualPage = Math.min(page, lastPage)
    const items = filtered.slice((actualPage - 1) * pageSize, actualPage * pageSize)
    return jsonResponse({
      ok: true,
      value: { items, total, page: actualPage, pageSize, overview: this.overview() }
    })
  }

  overview() {
    let stock = 0
    let colors = 0
    let stockCartons = 0
    let stockVolume = 0
    let totalValueCents = 0n
    let configured = 0
    for (const goods of this.goods) {
      colors += goods.colors.length
      stock += goods.stock
      if (goods.capacity > 0) {
        configured += 1
        const cartons = Math.ceil(goods.stock / goods.capacity)
        stockCartons += cartons
        stockVolume += cartons * Number(goods.volume)
      }
      for (const color of goods.colors) totalValueCents += priceCents(color.unitPrice) * BigInt(color.stock)
    }
    return {
      total: this.goods.length,
      stock: String(stock),
      colors,
      stockVolume: configured ? decimalString(stockVolume) : null,
      stockCartons: configured ? String(stockCartons) : null,
      totalValueCents: totalValueCents.toString()
    }
  }
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function errorResponse(code, message, status) {
  return jsonResponse({ ok: false, error: { code, message, requestId: randomUUID() } }, status)
}

async function bodyJson(entry) {
  return typeof entry.body === 'string' ? JSON.parse(entry.body) : entry.body
}

function localInput(articleNumber, overrides = {}) {
  return {
    articleNumber,
    name: `Name ${articleNumber}`,
    image: { kind: 'remove' },
    unitPrice: 10.5,
    cartonSize: '10*20*30',
    volume: 0.006,
    capacity: 10,
    weight: 0.25,
    colors: [
      { code: `${articleNumber}-A`, colorName: 'Black', colorHex: '#111111', stock: 3, unitPrice: 10.5, weight: 0.25 },
      { code: `${articleNumber}-B`, colorName: 'White', colorHex: '#eeeeee', stock: 2, unitPrice: 12, weight: 0.5 }
    ],
    ...overrides
  }
}

registerSharedContract('LocalGoodsDataAccess', async () => {
  resetLocal()
  return createLocalGoodsDataAccess()
}, {
  source: 'local',
  supportsUndo: true,
  listImageFiles: () => readdir(join(testDirectory, 'goods-images')).catch(() => [])
})

function createRemoteHarness(server = new FakeRemoteServer()) {
  const client = new RemoteHttpClient({
    serviceUrl: 'https://ims.example/ims',
    session: { getAccessToken: () => 'test-token', clear: async () => {} },
    fetch: server.fetch
  })
  return { server, client, access: new RemoteGoodsDataAccess(client) }
}

registerSharedContract('RemoteGoodsDataAccess', async () => createRemoteHarness().access, { source: 'remote', supportsUndo: true })

test('remote version cache is scoped by generation and never auto-fetches on mutation', async () => {
  const { server, client } = createRemoteHarness()
  const firstAdapter = new RemoteGoodsDataAccess(client)
  const created = await firstAdapter.create(context(0), localInput('VER-1'))
  assert.equal(created.ok, true)

  const freshAdapter = new RemoteGoodsDataAccess(client)
  const staleUpdate = await freshAdapter.update(context(0), created.goods.id, localInput('VER-1'))
  assert.deepEqual(staleUpdate, { ok: false, message: '请重新加载货品后再保存' })
  await assert.rejects(
    () => freshAdapter.remove(context(0), created.goods.id),
    (error) => error instanceof RemoteGoodsError && error.code === 'CONFLICT'
  )
  await assert.rejects(
    () => firstAdapter.remove(context(1), created.goods.id),
    (error) => error instanceof RemoteGoodsError && error.code === 'CONFLICT'
  )
  assert.equal(server.calls.filter((call) => call.method === 'DELETE' || call.method === 'PUT').length, 0)
})

test('remote update and delete send the cached ETag and the workspace undo context', async () => {
  const { server, access } = createRemoteHarness()
  const created = await access.create(context(), localInput('HDR-1'))
  const updated = await access.update(context(), created.goods.id, localInput('HDR-1', { name: 'Changed' }))
  assert.equal(updated.ok, true)
  const updateCall = server.calls.filter((call) => call.method === 'PUT').at(-1)
  assert.equal(updateCall.headers.get('if-match'), '"1"')
  assert.equal(updateCall.headers.get('x-undo-context'), null)

  await access.updateStock(context(), created.goods.id, updated.goods.colors.map((color) => ({ id: color.id, stock: 1 })))
  const stockCall = server.calls.filter((call) => call.method === 'PUT').at(-1)
  assert.equal(stockCall.headers.get('if-match'), '"2"')
  assert.equal(stockCall.headers.get('x-undo-context'), 'undo-context')

  await access.remove(context(), created.goods.id)
  const deleteCall = server.calls.filter((call) => call.method === 'DELETE').at(-1)
  assert.equal(deleteCall.headers.get('if-match'), '"3"')
  assert.equal(deleteCall.headers.get('x-undo-context'), 'undo-context')
})

test('image replacements upload multipart first and pass imageId to goods without manual Content-Type', async () => {
  const { server, access } = createRemoteHarness()
  const input = localInput('IMG-LOCAL', {
    image: { kind: 'replace', extension: 'png', data: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) }
  })
  const created = await access.create(context(), input)
  assert.equal(created.ok, true)
  const upload = server.calls.find((call) => call.path === '/api/v1/images')
  assert.ok(upload)
  assert.equal(upload.headers.get('content-type'), null)
  const create = server.calls.find((call) => call.method === 'POST' && call.path === '/api/v1/goods')
  const body = JSON.parse(create.body)
  assert.equal(body.image.kind, 'replace')
  assert.equal(body.image.imageId, created.goods.imageUrl.replace('ims-image://remote/', ''))
})

test('remote failures and conflicts never write to the local database', async () => {
  resetLocal()
  const local = createLocalGoodsDataAccess()
  const { server, access } = createRemoteHarness()
  server.failNext = Object.assign(new Error('connection reset'), { code: 'ERR_CONNECTION_RESET' })
  await assert.rejects(
    () => access.create(context(), localInput('NO-FALLBACK')),
    (error) => error.code === 'OUTCOME_UNKNOWN'
  )
  assert.deepEqual(await local.list(context()), [])

  server.failNext = jsonResponse({ ok: false, error: { code: 'UNAUTHENTICATED', message: '会话失效', requestId: 'req' } }, 401)
  await assert.rejects(
    () => access.list(context()),
    (error) => error.code === 'UNAUTHENTICATED'
  )
  assert.deepEqual(await local.list(context()), [])
})
