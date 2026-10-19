import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'vite'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { fileURLToPath } from 'node:url'

let server
let databaseModule
let runMigrations
let createSkuDraft
let GoodsForm
let GoodsTable
let GoodsGrid
let directory
const handlers = new Map()
const imageHandlers = new Map()
const exposed = new Map()

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ims-goods-test-'))
  globalThis.__imsGoodsTest = {
    directory,
    handlers,
    imageHandlers,
    exposed,
    fetchImage: async (url) => new Response(await readFile(fileURLToPath(url)))
  }
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'test-electron-bridge',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0test-electron' : null },
      load(id) {
        if (id !== '\0test-electron') return null
        return `
          export const app = { getPath: () => globalThis.__imsGoodsTest.directory };
          export const ipcMain = { handle: (name, handler) => globalThis.__imsGoodsTest.handlers.set(name, handler) };
          export const ipcRenderer = { invoke: (name, ...args) => globalThis.__imsGoodsTest.handlers.get(name)(null, ...args) };
          export const contextBridge = { exposeInMainWorld: (name, value) => globalThis.__imsGoodsTest.exposed.set(name, value) };
          export const net = { fetch: (url) => globalThis.__imsGoodsTest.fetchImage(url) };
          export const protocol = { handle: (scheme, handler) => globalThis.__imsGoodsTest.imageHandlers.set(scheme, handler) };
        `
      }
    }]
  })
  ;({ runMigrations } = await server.ssrLoadModule('/src/main/migrations/index.ts'))
  databaseModule = await server.ssrLoadModule('/src/main/database.ts')
  databaseModule.initializeDatabase()
  const goodsModule = await server.ssrLoadModule('/src/main/goods.ts')
  goodsModule.registerGoodsHandlers()
  await server.ssrLoadModule('/src/preload/index.ts')
  ;({ createSkuDraft } = await server.ssrLoadModule('/src/renderer/src/components/goods-drafts.ts'))
  ;({ GoodsForm } = await server.ssrLoadModule('/src/renderer/src/components/GoodsForm.tsx'))
  ;({ GoodsTable } = await server.ssrLoadModule('/src/renderer/src/components/GoodsTable.tsx'))
  ;({ GoodsGrid } = await server.ssrLoadModule('/src/renderer/src/components/GoodsGrid.tsx'))
})

after(async () => {
  databaseModule?.closeDatabase()
  await server?.close()
  delete globalThis.__imsGoodsTest
  if (directory) await rm(directory, { recursive: true, force: true })
})

function call(channel, ...args) {
  return handlers.get(`goods:${channel}`)(null, ...args)
}

function input(articleNumber, overrides = {}) {
  return {
    name: '测试货品', articleNumber, image: { kind: 'keep' },
    unitPrice: 19.99, volume: 0.001234, weight: 0.125,
    skus: [{ code: `${articleNumber}-01`, colorName: '绿色', colorHex: '#28876C' }],
    ...overrides
  }
}

test('version 2 data survives migration with zero defaults; migrations are repeatable', async () => {
  const database = new DatabaseSync(':memory:')
  try {
    const { up: createMetadata } = await server.ssrLoadModule('/src/main/migrations/001-create-app-metadata.ts')
    const { up: createGoods } = await server.ssrLoadModule('/src/main/migrations/002-create-products.ts')
    createMetadata(database)
    createGoods(database)
    database.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES (1, 'create-app-metadata', '2026-10-19'), (2, 'create-products', '2026-10-19');
      INSERT INTO products VALUES (1, '旧货品', 'OLD-001', 'old.png', '2026-10-19', '2026-10-19');
      INSERT INTO product_skus VALUES (1, 1, 'OLD-SKU', '红色', '#FF0000', 0);
    `)
    assert.equal(runMigrations(database), 4)
    assert.equal(runMigrations(database), 4)
    const goods = database.prepare('SELECT * FROM goods').get()
    const sku = database.prepare('SELECT * FROM goods_skus').get()
    assert.equal(goods.name, '旧货品')
    assert.equal(goods.image_file, 'old.png')
    assert.equal(sku.code, 'OLD-SKU')
    for (const row of [goods, sku]) {
      assert.equal(row.unit_price_cents, 0)
      assert.equal(row.volume, 0)
      assert.equal(row.weight, 0)
    }
    assert.equal(sku.stock, 0)
    assert.throws(() => database.prepare('UPDATE goods_skus SET stock = -1').run())
    assert.throws(() => database.prepare('UPDATE goods_skus SET stock = 1.5').run())
  } finally {
    database.close()
  }
})

test('version 3 upgrades preserve values, identifiers, constraints, foreign keys and indexes', async () => {
  const database = new DatabaseSync(':memory:')
  try {
    database.exec('PRAGMA foreign_keys = ON')
    const { up: createMetadata } = await server.ssrLoadModule('/src/main/migrations/001-create-app-metadata.ts')
    const { up: createLegacyTables } = await server.ssrLoadModule('/src/main/migrations/002-create-products.ts')
    const { up: addLegacyAttributes } = await server.ssrLoadModule('/src/main/migrations/003-add-product-attributes.ts')
    createMetadata(database)
    createLegacyTables(database)
    addLegacyAttributes(database)
    database.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES
        (1, 'create-app-metadata', '2026-10-19'),
        (2, 'create-products', '2026-10-19'),
        (3, 'add-product-attributes', '2026-10-19');
      INSERT INTO products (id, name, article_number, image_file, created_at, updated_at, unit_price_cents, volume, weight)
        VALUES (41, '历史名称', 'LEGACY-001', 'kept.png', '2026-10-18', '2026-10-19', 1299, 0.002, 0.35);
      INSERT INTO product_skus (id, product_id, code, color_name, color_hex, sort_order, stock, unit_price_cents, volume, weight)
        VALUES (72, 41, 'LEGACY-SKU', '绿色', '#28876C', 0, 17, 1399, 0.003, 0.45);
    `)
    const previousGoods = database.prepare('SELECT * FROM products').get()
    const previousSku = database.prepare('SELECT * FROM product_skus').get()
    assert.equal(runMigrations(database), 4)
    assert.equal(runMigrations(database), 4)
    assert.deepEqual(database.prepare('SELECT * FROM goods').get(), previousGoods)
    const { product_id: legacyId, ...previousSkuFields } = previousSku
    assert.deepEqual({ ...database.prepare('SELECT * FROM goods_skus').get() }, { ...previousSkuFields, goods_id: legacyId })
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
    const foreignKey = database.prepare('PRAGMA foreign_key_list(goods_skus)').get()
    assert.equal(foreignKey.table, 'goods')
    assert.equal(foreignKey.from, 'goods_id')
    assert.equal(foreignKey.on_delete, 'CASCADE')
    assert.ok(database.prepare('PRAGMA index_list(goods_skus)').all().some((index) => index.name === 'idx_goods_skus_goods_id'))
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name IN ('products', 'product_skus', 'idx_product_skus_product_id')").get().count, 0)
    assert.throws(() => database.prepare("INSERT INTO goods (name, article_number, created_at, updated_at) VALUES ('重复', 'LEGACY-001', '', '')").run())
    const inserted = database.prepare("INSERT INTO goods (name, article_number, created_at, updated_at) VALUES ('新货品', 'AFTER-MIGRATION', '', '')").run()
    assert.ok(Number(inserted.lastInsertRowid) > 41)
    database.prepare('DELETE FROM goods WHERE id = ?').run(41)
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM goods_skus').get().count, 0)
  } finally {
    database.close()
  }
})

test('legacy images move to the goods directory and mixed directories remain readable', async () => {
  const legacyDirectory = join(directory, 'product-images')
  const goodsDirectory = join(directory, 'goods-images')
  const fileName = '00000000-0000-4000-8000-000000000001.png'
  const fallbackFile = '00000000-0000-4000-8000-000000000002.png'
  await mkdir(legacyDirectory)
  await writeFile(join(legacyDirectory, fileName), 'legacy-image-bytes')
  const images = await server.ssrLoadModule('/src/main/goods-images.ts')
  images.handleGoodsImageProtocol()
  await assert.rejects(access(legacyDirectory))
  assert.equal(await readFile(join(goodsDirectory, fileName), 'utf8'), 'legacy-image-bytes')
  const handler = imageHandlers.get('ims-image')
  assert.equal(await (await handler({ url: images.goodsImageUrl(fileName) })).text(), 'legacy-image-bytes')
  await mkdir(legacyDirectory)
  await writeFile(join(legacyDirectory, fallbackFile), 'fallback-image-bytes')
  images.handleGoodsImageProtocol()
  assert.equal(await (await imageHandlers.get('ims-image')({ url: images.goodsImageUrl(fallbackFile) })).text(), 'fallback-image-bytes')
  const saved = await images.saveGoodsImage('png', new TextEncoder().encode('new-image-bytes'))
  assert.equal(await readFile(join(goodsDirectory, saved), 'utf8'), 'new-image-bytes')
  await images.deleteGoodsImage(fallbackFile)
  await assert.rejects(access(join(legacyDirectory, fallbackFile)))
  await images.deleteGoodsImage(saved)
  await assert.rejects(access(join(goodsDirectory, saved)))
})

test('preload and IPC expose the goods API and mutation results', async () => {
  assert.deepEqual([...handlers.keys()], ['goods:list', 'goods:create', 'goods:update', 'goods:remove'])
  assert.deepEqual([...exposed.keys()], ['runtime', 'goodsApi'])
  const api = exposed.get('goodsApi')
  const created = await api.create(input('BRIDGE'))
  assert.equal(created.ok, true)
  assert.deepEqual(Object.keys(created), ['ok', 'goods'])
  assert.equal(created.goods.articleNumber, 'BRIDGE')
  assert.ok((await api.list()).some((goods) => goods.id === created.goods.id))
  await api.remove(created.goods.id)
  assert.ok(!(await api.list()).some((goods) => goods.id === created.goods.id))
})

test('new SKU drafts copy current defaults, start with zero stock, and keep independent values', () => {
  const defaults = { unitPrice: '19.99', volume: '0.001234', weight: '0.125' }
  const first = createSkuDraft(defaults)
  assert.equal(first.stock, '0')
  assert.equal(first.unitPrice, '19.99')
  defaults.unitPrice = '29.99'
  const second = createSkuDraft(defaults)
  assert.equal(first.unitPrice, '19.99')
  assert.equal(second.unitPrice, '29.99')
  assert.equal(second.volume, '0.001234')
  assert.equal(second.weight, '0.125')
  assert.notEqual(first.key, second.key)
  const existing = createSkuDraft(defaults, { code: 'EXISTING', colorName: '白色', colorHex: '#FFFFFF', stock: 8, unitPrice: 0, volume: 0, weight: 0 })
  assert.equal(existing.stock, '8')
  assert.equal(existing.unitPrice, '0')
})

test('create and list persist defaults, SKU overrides, exact cents and summed stock', async () => {
  const value = input('CREATE')
  value.skus.push({ code: 'CREATE-02', colorName: '黑色', colorHex: '#000000', stock: 7, unitPrice: 0.29, volume: 0, weight: 1.5 })
  value.skus.push({ code: 'CREATE-03', colorName: '白色', colorHex: '#FFFFFF', stock: 4, unitPrice: 0, volume: 0, weight: 0 })
  const result = await call('create', value)
  assert.equal(result.ok, true)
  const goods = result.goods
  assert.equal(goods.stock, 11)
  assert.equal(goods.unitPrice, 19.99)
  assert.equal(goods.skus[0].stock, 0)
  assert.equal(goods.skus[0].unitPrice, 19.99)
  assert.equal(goods.skus[0].volume, 0.001234)
  assert.equal(goods.skus[0].weight, 0.125)
  assert.equal(goods.skus[1].unitPrice, 0.29)
  assert.equal(goods.skus[1].volume, 0)
  assert.equal(goods.skus[2].unitPrice, 0)
  assert.equal(goods.skus[2].weight, 0)
  const row = databaseModule.getDatabase().prepare('SELECT unit_price_cents FROM goods_skus WHERE code = ?').get('CREATE-02')
  assert.equal(row.unit_price_cents, 29)
  assert.deepEqual((await call('list')).find((item) => item.id === goods.id), goods)
})

test('article numbers are required and unique, while goods names may repeat', async () => {
  const first = await call('create', input('UNIQUE-01'))
  const second = await call('create', input('UNIQUE-02'))
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(first.goods.name, second.goods.name)
  const duplicate = await call('create', input(' UNIQUE-01 ', {
    skus: [{ code: 'UNIQUE-03-SKU', colorName: '黑色', colorHex: '#000000' }]
  }))
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.message, /货号已存在/)
  const conflictingEdit = await call('update', second.goods.id, input('UNIQUE-02', { articleNumber: 'UNIQUE-01' }))
  assert.equal(conflictingEdit.ok, false)
  assert.match(conflictingEdit.message, /货号已存在/)
  const ownNumber = await call('update', first.goods.id, input('UNIQUE-01', { name: '更新货品名称' }))
  assert.equal(ownNumber.ok, true)
  const missingNumber = await call('create', input('   '))
  assert.equal(missingNumber.ok, false)
  assert.match(missingNumber.message, /货号不能为空/)
  assert.throws(() => databaseModule.getDatabase().prepare('UPDATE goods SET article_number = ? WHERE id = ?').run('UNIQUE-01', second.goods.id))
  assert.equal((await call('list')).find((goods) => goods.id === second.goods.id).articleNumber, 'UNIQUE-02')
})

test('editing and removing SKUs recomputes stock without overwriting existing SKU attributes', async () => {
  const value = input('EDIT')
  value.skus[0].stock = 5
  const created = await call('create', value)
  const existingSku = created.goods.skus[0]
  const updated = await call('update', created.goods.id, {
    ...value, unitPrice: 35, volume: 2, weight: 3, stock: 999,
    skus: [existingSku, { code: 'EDIT-02', colorName: '白色', colorHex: '#FFFFFF', stock: 3 }]
  })
  assert.equal(updated.ok, true)
  assert.equal(updated.goods.stock, 8)
  assert.equal(updated.goods.skus[0].unitPrice, 19.99)
  assert.equal(updated.goods.skus[0].weight, 0.125)
  assert.equal(updated.goods.skus[1].unitPrice, 35)
  assert.equal(updated.goods.skus[1].volume, 2)
  const reduced = await call('update', created.goods.id, { ...value, skus: [updated.goods.skus[1]] })
  assert.equal(reduced.goods.stock, 3)
  const cleared = await call('update', created.goods.id, { ...value, skus: [{ ...reduced.goods.skus[0], stock: 0 }] })
  assert.equal(cleared.goods.stock, 0)
})

test('invalid numeric input is rejected without changing stored data', async () => {
  const created = await call('create', input('VALIDATION'))
  const original = created.goods
  const invalidCases = [
    { unitPrice: -1 }, { unitPrice: 1.234 }, { unitPrice: Infinity }, { unitPrice: '12' },
    { unitPrice: Number.MAX_SAFE_INTEGER }, { volume: -1 }, { volume: NaN }, { weight: 0.0000001 },
    { skus: [] }, { skus: [null] },
    ...[-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1].map((stock) => ({ skus: [{ ...original.skus[0], stock }] })),
    { skus: [{ ...original.skus[0], unitPrice: -1 }] },
    { skus: [{ ...original.skus[0], volume: null }] },
    { skus: [{ ...original.skus[0], stock: Number.MAX_SAFE_INTEGER }, { ...original.skus[0], code: 'OVERFLOW', stock: 1 }] }
  ]
  for (const patch of invalidCases) {
    const result = await call('update', original.id, { ...input('VALIDATION'), ...patch })
    assert.equal(result.ok, false, `should reject ${JSON.stringify(patch)}`)
  }
  assert.deepEqual((await call('list')).find((item) => item.id === original.id), original)
})

test('forms and both goods views display saved attributes and readonly goods stock', async () => {
  const result = await call('create', input('RENDER', { skus: [{ code: 'RENDER-01', colorName: '绿色', colorHex: '#28876C', stock: 12, unitPrice: 0.29, volume: 0.002, weight: 0.125 }] }))
  const goods = result.goods
  const noop = () => {}
  const form = renderToStaticMarkup(createElement(GoodsForm, { goods, onClose: noop, onSaved: noop }))
  const stockInput = form.match(/<input[^>]*aria-label="货品库存"[^>]*>/)?.[0]
  assert.ok(stockInput)
  assert.match(stockInput, /readonly=""/i)
  assert.match(stockInput, /value="12"/)
  assert.match(form, /value="0.29"/)
  assert.match(form, /value="0.002"/)
  assert.ok(form.indexOf('货号（唯一）') < form.indexOf('货品名称'), 'article number should be the first goods field')
  for (const View of [GoodsTable, GoodsGrid]) {
    const html = renderToStaticMarkup(createElement(View, { goods: [goods], onEdit: noop, onDelete: noop }))
    assert.match(html, /单价（元）/)
    assert.match(html, /体积（m³）/)
    assert.match(html, /重量（kg）/)
    assert.match(html, /19.99/)
    assert.match(html, />12</)
    if (View === GoodsGrid) {
      assert.match(html, /<h3[^>]*>RENDER<\/h3>/)
      assert.ok(html.indexOf('>RENDER</h3>') < html.indexOf('class="card-meta"'))
      const disclosure = html.match(/<details\b[^>]*>/)?.[0]
      assert.ok(disclosure, 'card SKUs should use a native disclosure')
      assert.doesNotMatch(disclosure, /\bopen(?:\s|=|>)/, 'card SKUs should be collapsed by default')
      assert.match(html, /<summary[^>]*>/)
      assert.match(html, /RENDER-01/)
    } else {
      assert.ok(html.indexOf('<th>货号</th>') < html.indexOf('<th>货品名称</th>'))
      assert.match(html, /<td class="cell-article mono">RENDER<\/td>/)
    }
  }
})
