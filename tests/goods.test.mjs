import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { after, before, test } from 'node:test'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'vite'
import { createElement } from 'react'
import { createUiTestRenderer } from './helpers/ui-render.mjs'
import { fileURLToPath } from 'node:url'

let server
let renderUi
let databaseModule
let runMigrations
let createColorDraft
let GoodsForm
let GoodsTable
let GoodsGrid
let GoodsStockDialog
let directory
let testEvent
const handlers = new Map()
const imageHandlers = new Map()
const exposed = new Map()

class FakeSender extends EventEmitter {
  constructor(id) {
    super()
    this.id = id
    this.sent = []
    this.destroyed = false
  }

  send(channel, payload) {
    if (!this.destroyed) this.sent.push({ channel, payload })
  }

  isDestroyed() {
    return this.destroyed
  }
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ims-goods-test-'))
  testEvent = { sender: new FakeSender(1) }
  globalThis.__imsGoodsTest = {
    directory,
    event: testEvent,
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
          export const ipcRenderer = {
            invoke: (name, ...args) => globalThis.__imsGoodsTest.handlers.get(name)(globalThis.__imsGoodsTest.event, ...args),
            on: () => {},
            removeListener: () => {}
          };
          export const contextBridge = { exposeInMainWorld: (name, value) => globalThis.__imsGoodsTest.exposed.set(name, value) };
          export const net = { fetch: (url) => globalThis.__imsGoodsTest.fetchImage(url) };
          export const protocol = { handle: (scheme, handler) => globalThis.__imsGoodsTest.imageHandlers.set(scheme, handler) };
          export const BrowserWindow = { getAllWindows: () => [] };
          export const dialog = {};
          export const nativeImage = {};
        `
      }
    }]
  })
  ;({ runMigrations } = await import('@ims/local-service/migrations'))
  renderUi = (await createUiTestRenderer(server)).render
  databaseModule = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  databaseModule.initializeDatabase()
  const authModule = await server.ssrLoadModule('/src/main/auth.ts')
  const authService = new authModule.AuthService(databaseModule.getDatabase())
  authModule.registerAuthHandlers(authService)
  const settingsModule = await server.ssrLoadModule('/src/main/settings/index.ts')
  settingsModule.registerSettingsHandlers(new settingsModule.SettingsService(databaseModule.getDatabase(), authService))
  // 默认免登录：只设置凭据、不开启登录，业务通道无需会话即可调用
  const credentials = await handlers.get('auth:set-credentials')(testEvent, {
    username: 'admin', password: 'goods-test-password', confirmPassword: 'goods-test-password'
  })
  assert.equal(credentials.ok, true)
  assert.equal(credentials.value.settings.auth.loginEnabled, false)
  assert.equal(credentials.value.auth.loginEnabled, false)
  const goodsModule = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const { DataSourceManager } = await server.ssrLoadModule('/src/main/data-source/manager.ts')
  const { createAppMetadataDataSourcePersistence } = await server.ssrLoadModule('/src/main/data-source/store.ts')
  const { registerDataSourceHandlers } = await server.ssrLoadModule('/src/main/data-source/ipc.ts')
  // 与生产一致：只注入本地数据访问，远端后端保持未提供
  const transferModule = (Object.assign({}, await server.ssrLoadModule('/src/main/goods-transfer.ts'), await server.ssrLoadModule('/tests/helpers/in-process-local.ts')))
  const dataSourceManager = await DataSourceManager.create({
    local: goodsModule.createLocalGoodsDataAccess(),
    transfer: { local: transferModule.createLocalGoodsImportTransfer() },
    persistence: createAppMetadataDataSourcePersistence(databaseModule.getDatabase())
  })
  goodsModule.registerGoodsHandlers(dataSourceManager)
  registerDataSourceHandlers(dataSourceManager)
  const localExportLoader = async (url) => {
    if (!url || !url.startsWith('ims-image://local/')) return null
    const fileName = url.slice('ims-image://local/'.length)
    const bytes = await readFile(join(directory, 'goods-images', fileName)).catch(() => null)
    return bytes ? { bytes, contentType: 'image/png' } : null
  }
  transferModule.registerGoodsTransferHandlers({ manager: dataSourceManager, loadImage: localExportLoader, importTemplate: transferModule.importTemplateWorkbook })
  await server.ssrLoadModule('/src/preload/index.ts')
  ;({ createColorDraft } = await server.ssrLoadModule('/apps/ui/src/components/goods-drafts.ts'))
  ;({ GoodsForm } = await server.ssrLoadModule('/apps/ui/src/components/GoodsForm.tsx'))
  ;({ GoodsTable } = await server.ssrLoadModule('/apps/ui/src/components/GoodsTable.tsx'))
  ;({ GoodsGrid } = await server.ssrLoadModule('/apps/ui/src/components/GoodsGrid.tsx'))
  ;({ GoodsStockDialog } = await server.ssrLoadModule('/apps/ui/src/components/GoodsStockDialog.tsx'))
})

after(async () => {
  databaseModule?.closeDatabase()
  await server?.close()
  delete globalThis.__imsGoodsTest
  if (directory) await rm(directory, { recursive: true, force: true })
})

function call(channel, ...args) {
  return handlers.get(`goods:${channel}`)(testEvent, ...args)
}

const UI_PASSWORD = 'goods-test-password'

/** 切换登录开关：关闭走密码确认；凭据已清除时按首次开启流程重建。 */
async function setLoginEnabled(enabled) {
  if (!enabled) {
    const state = handlers.get('auth:get-state')(testEvent)
    if (!state.loginEnabled) return { ok: true }
    if (!state.signedIn) {
      await handlers.get('auth:login')(testEvent, { username: 'admin', password: UI_PASSWORD })
    }
    const result = await handlers.get('auth:disable-login')(testEvent, { currentPassword: UI_PASSWORD })
    assert.equal(result.ok, true, JSON.stringify(result))
    return result
  }

  let result = await handlers.get('auth:set-credentials')(testEvent, {
    username: 'admin', password: UI_PASSWORD, confirmPassword: UI_PASSWORD, enableLogin: true
  })
  if (!result.ok && result.error.code === 'UNAUTHENTICATED') {
    await handlers.get('auth:login')(testEvent, { username: 'admin', password: UI_PASSWORD })
    result = await handlers.get('settings:update')(testEvent, { auth: { loginEnabled: true } })
  }
  assert.equal(result.ok, true, JSON.stringify(result))
  return result
}

function input(articleNumber, overrides = {}) {
  return {
    name: '测试货品', articleNumber, image: { kind: 'keep' },
    unitPrice: 19.99, cartonSize: '0.1*0.1*0.12', volume: 0.0012, weight: 0.125,
    colors: [{ code: `${articleNumber}-01`, colorName: '绿色', colorHex: '#28876C' }],
    ...overrides
  }
}

function withoutPackaging({ volume, carton_size, ...rest }) { return rest }

function uploadImage() {
  return {
    kind: 'replace',
    extension: 'png',
    data: new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'))
  }
}

function imageFilePath(url) {
  return join(directory, 'goods-images', new URL(url).pathname.slice(1))
}

test('version 2 data survives migration with zero defaults; migrations are repeatable', async () => {
  const database = new DatabaseSync(':memory:')
  try {
    const { up: createMetadata } = await import('@ims/local-service/migrations/001-create-app-metadata')
    const { up: createGoods } = await import('@ims/local-service/migrations/002-create-products')
    createMetadata(database)
    createGoods(database)
    database.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES (1, 'create-app-metadata', '2026-10-19'), (2, 'create-products', '2026-10-19');
      INSERT INTO products VALUES (1, '旧货品', 'OLD-001', 'old.png', '2026-10-19', '2026-10-19');
      INSERT INTO product_skus VALUES (1, 1, 'OLD-SKU', '红色', '#FF0000', 0);
    `)
    assert.equal(runMigrations(database), 14)
    assert.equal(runMigrations(database), 14)
    const goods = database.prepare('SELECT * FROM goods').get()
    const color = database.prepare('SELECT * FROM goods_colors').get()
    assert.equal(goods.name, '旧货品')
    assert.equal(goods.image_file, 'old.png')
    assert.equal(color.code, 'OLD-SKU')
    for (const row of [goods, color]) {
      assert.equal(row.unit_price_cents, 0)
      assert.equal(row.weight, 0)
    }
    assert.equal(goods.volume, 0)
    assert.equal(goods.capacity, 0)
    assert.equal('volume' in color, false)
    assert.equal('carton_size' in color, false)
    assert.equal(color.stock, 0)
    assert.equal(color.image_file, null)
    assert.throws(() => database.prepare('UPDATE goods_colors SET stock = -1').run())
    assert.throws(() => database.prepare('UPDATE goods_colors SET stock = 1.5').run())
  } finally {
    database.close()
  }
})

test('version 3 upgrades preserve values, identifiers, constraints, foreign keys and indexes', async () => {
  const database = new DatabaseSync(':memory:')
  try {
    database.exec('PRAGMA foreign_keys = ON')
    const { up: createMetadata } = await import('@ims/local-service/migrations/001-create-app-metadata')
    const { up: createLegacyTables } = await import('@ims/local-service/migrations/002-create-products')
    const { up: addLegacyAttributes } = await import('@ims/local-service/migrations/003-add-product-attributes')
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
    const previousColor = database.prepare('SELECT * FROM product_skus').get()
    assert.equal(runMigrations(database), 14)
    assert.equal(runMigrations(database), 14)
    assert.deepEqual({ ...database.prepare('SELECT * FROM goods').get() }, { ...previousGoods, volume: 0, capacity: 0, carton_size: '' })
    const { product_id: legacyId, volume: removedVolume, ...previousColorFields } = previousColor
    assert.deepEqual({ ...database.prepare('SELECT * FROM goods_colors').get() }, { ...previousColorFields, goods_id: legacyId, image_file: null, color_hex_source: 'input', color_name_source: 'input' })
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
    const foreignKey = database.prepare('PRAGMA foreign_key_list(goods_colors)').get()
    assert.equal(foreignKey.table, 'goods')
    assert.equal(foreignKey.from, 'goods_id')
    assert.equal(foreignKey.on_delete, 'CASCADE')
    assert.ok(database.prepare('PRAGMA index_list(goods_colors)').all().some((index) => index.name === 'idx_goods_colors_goods_id'))
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name IN ('products', 'product_skus', 'idx_product_skus_product_id')").get().count, 0)
    assert.throws(() => database.prepare("INSERT INTO goods (name, article_number, created_at, updated_at) VALUES ('重复', 'LEGACY-001', '', '')").run())
    const inserted = database.prepare("INSERT INTO goods (name, article_number, created_at, updated_at) VALUES ('新货品', 'AFTER-MIGRATION', '', '')").run()
    assert.ok(Number(inserted.lastInsertRowid) > 41)
    database.prepare('DELETE FROM goods WHERE id = ?').run(41)
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM goods_colors').get().count, 0)
  } finally {
    database.close()
  }
})

test('version 4 color migration preserves records, order, stock, code uniqueness and cascading deletion', async () => {
  const database = new DatabaseSync(':memory:')
  try {
    database.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
    `)
    const legacyMigrations = [
      ['001-create-app-metadata', 'create-app-metadata'],
      ['002-create-products', 'create-products'],
      ['003-add-product-attributes', 'add-product-attributes'],
      ['004-rename-goods', 'rename-goods']
    ]
    for (const [index, [file, name]] of legacyMigrations.entries()) {
      const { up } = await import('@ims/local-service/migrations/' + `${file}`)
      up(database)
      database.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(index + 1, name, '2026-10-19')
    }
    database.exec(`
      INSERT INTO goods (id, name, article_number, image_file, created_at, updated_at, unit_price_cents, volume, weight)
        VALUES (41, '历史货品', 'BEFORE-COLORS', 'retained.png', '2026-10-18', '2026-10-19', 1299, 0.002, 0.35);
      INSERT INTO goods_skus (id, goods_id, code, color_name, color_hex, sort_order, stock, unit_price_cents, volume, weight) VALUES
        (72, 41, 'LEGACY-SKU-A', '绿色', '#28876C', 3, 17, 1399, 0.003, 0.45),
        (73, 41, 'LEGACY-SKU-B', '黑色', '#000000', 1, 3, 1499, 0.004, 0.55);
    `)
    const previousGoods = database.prepare('SELECT * FROM goods').get()
    const previousColors = database.prepare('SELECT * FROM goods_skus ORDER BY sort_order').all()
    assert.equal(runMigrations(database), 14)
    assert.equal(runMigrations(database), 14)
    assert.deepEqual({ ...database.prepare('SELECT * FROM goods').get() }, { ...previousGoods, volume: 0, capacity: 0, carton_size: '' })
    assert.deepEqual(
      database.prepare('SELECT * FROM goods_colors ORDER BY sort_order').all().map((row) => ({ ...row })),
      previousColors.map((row) => ({ ...withoutPackaging(row), image_file: null, color_hex_source: 'input', color_name_source: 'input' }))
    )
    assert.equal(database.prepare('SELECT SUM(stock) AS stock FROM goods_colors WHERE goods_id = 41').get().stock, 20)
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name IN ('goods_skus', 'idx_goods_skus_goods_id')").get().count, 0)
    assert.ok(database.prepare('PRAGMA index_list(goods_colors)').all().some((index) => index.name === 'idx_goods_colors_goods_id'))
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
    assert.throws(() => database.prepare("INSERT INTO goods_colors (goods_id, code, color_name, color_hex, sort_order) VALUES (41, 'LEGACY-SKU-A', '重复', '#FFFFFF', 4)").run())
    const nextColor = database.prepare("INSERT INTO goods_colors (goods_id, code, color_name, color_hex, sort_order) VALUES (41, 'NEW-COLOR', '白色', '#FFFFFF', 4)").run()
    assert.ok(Number(nextColor.lastInsertRowid) > 73)
    database.prepare('DELETE FROM goods WHERE id = 41').run()
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM goods_colors').get().count, 0)
  } finally {
    database.close()
  }
})

test('version 5 color image migration keeps existing colors and defaults the new field to null', async () => {
  const database = new DatabaseSync(':memory:')
  try {
    database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)')
    const files = [
      ['001-create-app-metadata', 'create-app-metadata'],
      ['002-create-products', 'create-products'],
      ['003-add-product-attributes', 'add-product-attributes'],
      ['004-rename-goods', 'rename-goods'],
      ['005-rename-colors', 'rename-colors']
    ]
    for (const [index, [file, name]] of files.entries()) {
      const { up } = await import('@ims/local-service/migrations/' + `${file}`)
      up(database)
      database.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(index + 1, name, '2026-10-19')
    }
    database.exec(`
      INSERT INTO goods (id, name, article_number, created_at, updated_at) VALUES (1, '旧货品', 'BEFORE-IMAGES', '', '');
      INSERT INTO goods_colors (goods_id, code, color_name, color_hex, sort_order, stock, unit_price_cents, volume, weight)
        VALUES (1, 'EXISTING-COLOR', '原有颜色', '#28876C', 2, 11, 299, 0.002, 0.25);
    `)
    const previous = database.prepare('SELECT * FROM goods_colors').get()
    assert.equal(runMigrations(database), 14)
    assert.equal(runMigrations(database), 14)
    assert.deepEqual({ ...database.prepare('SELECT * FROM goods_colors').get() }, { ...withoutPackaging(previous), image_file: null, color_hex_source: 'input', color_name_source: 'input' })
  } finally {
    database.close()
  }
})

test('every goods, transfer and data source IPC channel rejects unauthenticated callers while login is enabled', async () => {
  const channels = [...handlers.keys()].filter((name) =>
    name.startsWith('goods:') || name.startsWith('goods-transfer:') || name.startsWith('dataSource:'))
  assert.equal(channels.length, 17)
  const sender = new FakeSender(2)
  const event = { sender }
  // 默认免登录：任何窗口都能调用
  assert.ok(Array.isArray(handlers.get('goods:list')(event)))
  await setLoginEnabled(true)
  try {
    for (const channel of channels) {
      await assert.rejects(async () => handlers.get(channel)(event, null), /UNAUTHENTICATED/, channel)
    }
    const login = await handlers.get('auth:login')(event, { username: 'admin', password: UI_PASSWORD })
    assert.equal(login.ok, true)
    assert.ok(Array.isArray(handlers.get('goods:list')(event)))
  } finally {
    await setLoginEnabled(false)
    handlers.get('auth:logout')(event)
  }
})

test('image protocol serves restricted bytes without creating or renaming directories; startup migrates legacy dir', async () => {
  const images = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const freshDir = await mkdtemp(join(tmpdir(), 'ims-proto-pure-'))
  const pathExists = async (p) => { try { await access(p); return true } catch { return false } }
  try {
    const { createLocalService } = await import('@ims/local-service')
    const freshService = createLocalService({ dataDir: freshDir })
    freshService.initialize()
    await mkdir(join(freshDir, 'product-images'), { recursive: true })
    await writeFile(join(freshDir, 'product-images', '00000000-0000-4000-8000-000000000001.png'), 'legacy-image-bytes')
    const targetFile = '00000000-0000-4000-8000-000000000001.png'
    handleProtocol(images, freshService)
    assert.equal(await pathExists(join(freshDir, 'product-images')), true, 'protocol registration must not rename legacy directory')
    assert.equal(await pathExists(join(freshDir, 'goods-images')), false, 'protocol registration must not create goods-images directory')
    const handler = imageHandlers.get('ims-image')
    assert.equal(await (await handler({ url: images.goodsImageUrl(targetFile) })).text(), 'legacy-image-bytes')
    assert.equal(await pathExists(join(freshDir, 'product-images')), true, 'protocol read must not rename legacy directory')
    assert.equal(await pathExists(join(freshDir, 'goods-images')), false, 'protocol read must not create directories')
    assert.equal((await handler({ url: 'ims-image://local/%E0%A4%A.png' })).status, 404)

    // 本地服务启动（initialize）时才执行旧目录迁移
    freshService.close()
    const restarted = createLocalService({ dataDir: freshDir })
    restarted.initialize()
    assert.equal(await pathExists(join(freshDir, 'product-images')), false)
    assert.equal(await readFile(join(freshDir, 'goods-images', targetFile), 'utf8'), 'legacy-image-bytes')
    restarted.close()
  } finally {
    await rm(freshDir, { recursive: true, force: true })
  }
})

function handleProtocol(images, service) {
  images.handleGoodsImageProtocol({ resolveLocalImage: (name) => service.readImageData({ fileName: name }) })
}

test('image protocol requires a session once password login is enabled', async () => {
  const images = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const fileName = '00000000-0000-4000-8000-000000000099.png'
  await mkdir(join(directory, 'goods-images'), { recursive: true })
  await writeFile(join(directory, 'goods-images', fileName), 'protected-image')
  images.handleGoodsImageProtocol()
  const request = () => imageHandlers.get('ims-image')({ url: images.goodsImageUrl(fileName) })
  try {
    // 免登录：图片可读
    assert.equal((await request()).status, 200)
    await setLoginEnabled(true)
    handlers.get('auth:logout')(testEvent)
    assert.equal((await request()).status, 401)
    await handlers.get('auth:login')(testEvent, { username: 'admin', password: UI_PASSWORD })
    const allowed = await request()
    assert.equal(allowed.status, 200)
    assert.equal(await allowed.text(), 'protected-image')
    handlers.get('auth:logout')(testEvent)
    assert.equal((await request()).status, 401)
  } finally {
    await setLoginEnabled(false)
    const state = handlers.get('auth:get-state')(testEvent)
    if (state.loginEnabled && !state.signedIn) {
      await handlers.get('auth:login')(testEvent, { username: 'admin', password: UI_PASSWORD })
    }
  }
})

test('image protocol routes by host without cross-source fallback and guards remote URLs', async () => {
  const images = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const localFile = '00000000-0000-4000-8000-0000000000aa.png'
  const missingLocal = '00000000-0000-4000-8000-0000000000bb.png'
  const remoteId = '22222222-2222-4222-8222-222222222222'
  await mkdir(join(directory, 'goods-images'), { recursive: true })
  await writeFile(join(directory, 'goods-images', localFile), 'pure-local-bytes')

  const remoteRequests = []
  images.handleGoodsImageProtocol({
    resolveRemoteImage: async (imageId) => {
      remoteRequests.push(imageId)
      if (imageId !== remoteId) return new Response(null, { status: 404 })
      return new Response('private-remote-bytes', { status: 200, headers: { 'Content-Type': 'image/png' } })
    }
  })
  const handler = () => imageHandlers.get('ims-image')
  const originalFetchImage = globalThis.__imsGoodsTest.fetchImage
  globalThis.__imsGoodsTest.fetchImage = async (url) => {
    try { return await originalFetchImage(url) } catch { return new Response(null, { status: 404 }) }
  }
  try {
    // local host 只读本地文件；远端解析器已配置也不会被调用
    assert.equal(await (await handler()({ url: images.goodsImageUrl(localFile) })).text(), 'pure-local-bytes')
    assert.equal((await handler()({ url: `ims-image://local/${missingLocal}` })).status, 404)
    assert.equal(remoteRequests.length, 0)

    // remote host 只走远端解析器，绝不回退本地同名文件
    const remoteResponse = await handler()({ url: `ims-image://remote/${remoteId}` })
    assert.equal(remoteResponse.status, 200)
    assert.equal(await remoteResponse.text(), 'private-remote-bytes')
    assert.deepEqual(remoteRequests, [remoteId])

    // 畸形/越界地址直接 404，不进入远端解析器
    assert.equal((await handler()({ url: 'ims-image://remote/not-a-uuid' })).status, 404)
    assert.equal((await handler()({ url: `ims-image://remote/${remoteId}.png` })).status, 404)
    assert.equal((await handler()({ url: `ims-image://remote/${remoteId}?download=1` })).status, 404)
    assert.equal((await handler()({ url: `ims-image://other/${remoteId}` })).status, 404)
    assert.equal((await handler()({ url: `ims-image://local:8080/${localFile}` })).status, 404)
    assert.equal(remoteRequests.length, 1)

    // 未配置远端解析器时返回 503，绝不读本地文件
    images.handleGoodsImageProtocol()
    assert.equal((await handler()({ url: `ims-image://remote/${remoteId}` })).status, 503)

    // 本地登录锁同样保护远端图片
    images.handleGoodsImageProtocol({ resolveRemoteImage: async () => new Response('ok') })
    await setLoginEnabled(true)
    handlers.get('auth:logout')(testEvent)
    assert.equal((await handler()({ url: `ims-image://remote/${remoteId}` })).status, 401)
    await handlers.get('auth:login')(testEvent, { username: 'admin', password: UI_PASSWORD })
    assert.equal((await handler()({ url: `ims-image://remote/${remoteId}` })).status, 200)

    // 本地文件名与内容比较函数拒绝解释远端 URL
    assert.throws(() => images.goodsImageFileName(`ims-image://remote/${remoteId}`), /图片地址无效/)
    assert.equal(images.unchangedGoodsImage({ kind: 'replace', extension: 'png', data: new TextEncoder().encode('x') }, `ims-image://remote/${remoteId}`), false)
  } finally {
    globalThis.__imsGoodsTest.fetchImage = originalFetchImage
    await setLoginEnabled(false)
    const state = handlers.get('auth:get-state')(testEvent)
    if (state.loginEnabled && !state.signedIn) {
      await handlers.get('auth:login')(testEvent, { username: 'admin', password: UI_PASSWORD })
    }
    images.handleGoodsImageProtocol()
  }
})

test('color provenance migration preserves existing black and custom values as manual and validates source values', async () => {
  const database = new DatabaseSync(':memory:')
  try {
    const files = ['001-create-app-metadata', '002-create-products', '003-add-product-attributes', '004-rename-goods', '005-rename-colors', '006-add-color-images']
    database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)')
    for (const [index, file] of files.entries()) {
      const { up } = await import('@ims/local-service/migrations/' + `${file}`)
      up(database)
      database.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(index + 1, file, '')
    }
    database.exec(`INSERT INTO goods (id, name, article_number, created_at, updated_at) VALUES (1, '', 'OLD-SOURCE', '', '');
      INSERT INTO goods_colors (goods_id, code, color_name, color_hex, sort_order, image_file) VALUES
        (1, 'OLD-BLACK', '', '#000000', 0, 'kept.png'), (1, 'OLD-RED', '', '#FF0000', 1, NULL)`)
    const before = database.prepare('SELECT * FROM goods_colors ORDER BY id').all()
    assert.equal(runMigrations(database), 14)
    assert.equal(runMigrations(database), 14)
    assert.deepEqual(database.prepare('SELECT * FROM goods_colors ORDER BY id').all().map((row) => ({ ...row })), before.map((row) => ({ ...withoutPackaging(row), color_hex_source: 'input', color_name_source: 'auto' })))
    assert.throws(() => database.prepare("UPDATE goods_colors SET color_hex_source = 'invalid'").run())
  } finally { database.close() }
})

// 必须排在所有会写入撤销栈的用例之前：撤销栈是模块级共享的，这里依赖它一开始为空。
test('undo history keeps only the most recent 100 operations', async () => {
  assert.equal((await call('undo')).ok, false, 'this test must run before any other undoable operation')

  const oldest = (await call('create', input('UNDO-LIMIT-OLDEST'))).goods
  await call('remove', oldest.id)
  const target = (await call('create', input('UNDO-LIMIT', {
    colors: [{ code: 'UNDO-LIMIT-01', colorName: '绿色', colorHex: '#28876C', stock: 0 }]
  }))).goods
  const colorId = target.colors[0].id
  for (let stock = 1; stock <= 100; stock++) {
    assert.equal((await call('update-stock', target.id, [{ id: colorId, stock }])).ok, true)
  }

  for (let undone = 0; undone < 100; undone++) {
    assert.equal((await call('undo')).ok, true, `undo ${undone + 1} of 100`)
  }
  assert.equal((await call('list')).find((item) => item.id === target.id).stock, 0)
  assert.equal((await call('undo')).ok, false, 'the oldest delete fell off the history')
  assert.ok(!(await call('list')).some((item) => item.id === oldest.id))
  await call('remove', target.id)
  await call('undo')
})

test('color provenance survives editing, stock updates and delete undo, including explicitly selected black', async () => {
  const created = await call('create', input('SOURCE-PERSIST', { colors: [
    { code: 'SOURCE-AUTO', colorName: '', colorHex: '#0055FF', colorHexSource: 'auto' },
    { code: 'SOURCE-PICKER', colorName: '', colorHex: '#000000', colorHexSource: 'picker' },
    { code: 'SOURCE-INPUT', colorName: '', colorHex: '#000000', colorHexSource: 'input' }
  ] }))
  assert.equal(created.ok, true)
  assert.deepEqual(created.goods.colors.map((color) => color.colorHexSource), ['auto', 'picker', 'input'])
  const edited = await call('update', created.goods.id, input('SOURCE-PERSIST', { name: '改名称', colors: created.goods.colors.map(({ colorHexSource, ...color }) => color) }))
  assert.equal(edited.ok, true)
  assert.deepEqual(edited.goods.colors.map((color) => color.colorHexSource), ['auto', 'picker', 'input'])
  await call('update-stock', edited.goods.id, edited.goods.colors.map((color) => ({ id: color.id, stock: 5 })))
  const saved = (await call('list')).find((goods) => goods.id === edited.goods.id)
  await call('remove', saved.id)
  assert.equal((await call('undo')).ok, true)
  assert.deepEqual((await call('list')).find((goods) => goods.id === saved.id), saved)
  const invalid = await call('update', saved.id, input('SOURCE-PERSIST', { colors: saved.colors.map((color) => ({ ...color, colorHexSource: 'unknown' })) }))
  assert.equal(invalid.ok, false)
  assert.match(invalid.message, /色值来源无效/)
  await call('remove', saved.id)
})

test('Excel imports preserve automatic provenance for untouched hex values and mark changed hex values as manual input', async () => {
  const { importGoodsBatch, previewGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const original = (await call('create', input('SOURCE-IMPORT', { colors: [
    { code: 'SOURCE-IMPORT-01', colorName: '', colorHex: '#0055FF', colorHexSource: 'auto', stock: 2 }
  ] }))).goods
  const same = input('SOURCE-IMPORT', { colors: [{ code: 'SOURCE-IMPORT-01', colorName: '', colorHex: '#0055FF', stock: 2 }] })
  assert.equal(previewGoodsBatch([same]).summary.unchangedRowCount, 1)
  assert.equal((await importGoodsBatch([same])).goodsCount, 0)
  const stockChanged = { ...same, colors: [{ ...same.colors[0], stock: 3 }] }
  await importGoodsBatch([stockChanged])
  assert.equal((await call('list')).find((goods) => goods.id === original.id).colors[0].colorHexSource, 'auto')
  await importGoodsBatch([{ ...stockChanged, colors: [{ ...stockChanged.colors[0], colorHex: '#FF0000' }] }])
  assert.equal((await call('list')).find((goods) => goods.id === original.id).colors[0].colorHexSource, 'input')
  await call('remove', original.id)
})

test('public color palette maps hex to Chinese names while preserving manually edited names', async () => {
  const { colorNameFromHex } = await server.ssrLoadModule('/apps/ui/src/model/color-names.ts')
  const { createColorDraft, withColorHex } = await server.ssrLoadModule('/apps/ui/src/components/goods-drafts.ts')
  assert.equal(colorNameFromHex('#000000'), '黑色')
  assert.equal(colorNameFromHex('#FFFFFF'), '白色')
  assert.equal(colorNameFromHex('#ff0000'), '红色')
  assert.equal(colorNameFromHex('#0000FF'), '蓝色')
  assert.equal(colorNameFromHex('#C81020'), '火砖红色')
  assert.equal(colorNameFromHex('#0055FF'), '道奇蓝色')
  assert.equal(colorNameFromHex('#12'), null)
  assert.equal(colorNameFromHex('red'), null)
  const draft = createColorDraft({ unitPrice: '0', volume: '0', weight: '0' })
  assert.equal(draft.colorName, '黑色')
  assert.equal(draft.colorNameSource, 'auto')
  const red = withColorHex(draft, '#FF0000')
  assert.equal(red.colorName, '红色')
  assert.equal(withColorHex(red, '#0000FF').colorName, '蓝色')
  assert.equal(withColorHex(red, '#0').colorName, '红色')
  assert.equal(withColorHex({ ...red, colorName: '客户指定红', colorNameSource: 'input' }, '#0000FF').colorName, '客户指定红')
})

test('automatic color names persist through updates, imports and undo; explicit name edits become manual', async () => {
  const { importGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const original = (await call('create', input('AUTO-NAME', { colors: [{
    code: 'AUTO-NAME-01', colorName: '红色', colorNameSource: 'auto', colorHex: '#FF0000', colorHexSource: 'auto', stock: 2
  }] }))).goods
  const value = input('AUTO-NAME', { colors: original.colors.map(({ id, colorNameSource, ...color }) => color) })
  await importGoodsBatch([{ ...value, colors: [{ ...value.colors[0], stock: 3 }] }])
  const current = (await call('list')).find((goods) => goods.id === original.id)
  assert.equal(current.colors[0].colorNameSource, 'auto')
  assert.equal((await importGoodsBatch([{ ...value, colors: [{ ...value.colors[0], stock: 3 }] }])).goodsCount, 0)
  await call('remove', current.id)
  assert.equal((await call('undo')).ok, true)
  assert.deepEqual((await call('list')).find((goods) => goods.id === current.id), current)
  const updated = await call('update', current.id, { ...value, colors: [{ ...value.colors[0], id: current.colors[0].id, colorName: '指定色名' }] })
  assert.equal(updated.ok, true)
  assert.equal(updated.goods.colors[0].colorNameSource, 'input')
  const invalid = await call('update', current.id, { ...value, colors: [{ ...value.colors[0], colorNameSource: 'invalid' }] })
  assert.equal(invalid.ok, false)
  assert.match(invalid.message, /颜色名称来源无效/)
  await call('remove', current.id)
})

test('Excel hex-only imports generate automatic names and preserve manual or explicit names', async () => {
  const ExcelJS = (await import('exceljs')).default
  const { parseImport } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const { importGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const original = (await call('create', input('HEX-NAMES', { colors: [
    { code: 'HEX-AUTO', colorName: '红色', colorNameSource: 'auto', colorHex: '#FF0000', stock: 1 },
    { code: 'HEX-MANUAL', colorName: '客户指定', colorNameSource: 'input', colorHex: '#FF0000', stock: 2 },
    { code: 'HEX-EXPLICIT', colorName: '红色', colorNameSource: 'auto', colorHex: '#FF0000', stock: 3 }
  ] }))).goods
  try {
    // Omitted name columns still generate a name for new and automatic colors.
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('货品数据')
    sheet.addRow(['货号', '颜色编码', '颜色色值'])
    sheet.addRow(['HEX-NAMES', 'HEX-AUTO', '#0000ff'])
    sheet.addRow(['HEX-NAMES', 'HEX-MANUAL', '#0000FF'])
    sheet.addRow(['HEX-NAMES', 'HEX-NEW', '#FF0000'])
    sheet.addRow(['HEX-NEW-GOODS', 'HEX-NEW-GOODS-A', '#00FF00'])
    let parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
    assert.deepEqual(parsed.preview.issues, [])
    assert.deepEqual(parsed.inputs[0].colors.map((color) => [color.colorName, color.colorNameSource]), [
      ['蓝色', 'auto'], ['客户指定', 'input'], ['红色', 'auto']
    ])
    assert.equal(parsed.inputs[1].colors[0].colorNameSource, 'auto')
    assert.ok(parsed.inputs[1].colors[0].colorName.length > 0)
    assert.deepEqual(parsed.preview.rows[0].changes, [
      { field: 'colorName', before: '红色', after: '蓝色' },
      { field: 'colorHex', before: '#FF0000', after: '#0000FF' }
    ])
    await importGoodsBatch(parsed.inputs, parsed.baseline)
    let saved = (await call('list')).find((goods) => goods.id === original.id)
    assert.equal(saved.colors[0].id, original.colors[0].id)
    assert.equal(saved.colors[0].colorName, '蓝色')
    assert.equal(saved.colors[0].colorNameSource, 'auto')
    assert.equal(saved.colors[1].colorName, '客户指定')
    assert.equal(saved.colors[3].colorName, '红色')
    // Explicit names win; blank names keep manual names and update automatic ones.
    sheet.getRow(1).getCell(4).value = '颜色名称'
    sheet.getCell('C2').value = '#FF0000'
    sheet.addRow(['HEX-NAMES', 'HEX-EXPLICIT', '#0000FF', '指定蓝'])
    parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
    assert.deepEqual(parsed.preview.issues, [])
    assert.equal(parsed.inputs[0].colors[0].colorName, '红色')
    assert.equal(parsed.inputs[0].colors[1].colorName, '客户指定')
    assert.equal(parsed.inputs[0].colors[3].colorName, '指定蓝')
    await importGoodsBatch(parsed.inputs, parsed.baseline)
    saved = (await call('list')).find((goods) => goods.id === original.id)
    assert.equal(saved.colors[0].colorNameSource, 'auto')
    assert.equal(saved.colors[2].colorName, '指定蓝')
    assert.equal(saved.colors[2].colorNameSource, 'input')
    parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
    assert.equal(parsed.preview.summary.updatedGoodsCount, 0, 'reimporting the same hex values is a no-op')
  } finally {
    for (const goods of (await call('list')).filter((goods) => ['HEX-NAMES', 'HEX-NEW-GOODS'].includes(goods.articleNumber))) {
      await call('remove', goods.id)
    }
  }
})

test('color name source migration preserves existing names and allows automatic filling for empty names', async () => {
  const database = new DatabaseSync(':memory:')
  try {
    const files = ['001-create-app-metadata', '002-create-products', '003-add-product-attributes', '004-rename-goods', '005-rename-colors', '006-add-color-images', '007-add-color-hex-source']
    database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)')
    for (const [index, file] of files.entries()) {
      const { up } = await import('@ims/local-service/migrations/' + `${file}`)
      up(database)
      database.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(index + 1, file, '')
    }
    database.exec(`INSERT INTO goods (id, name, article_number, created_at, updated_at) VALUES (1, '', 'OLD-NAMES', '', '');
      INSERT INTO goods_colors (goods_id, code, color_name, color_hex, sort_order) VALUES
        (1, 'CUSTOM-NAME', '客户指定色', '#FF0000', 0), (1, 'EMPTY-NAME', '', '#000000', 1)`)
    assert.equal(runMigrations(database), 14)
    assert.equal(runMigrations(database), 14)
    assert.deepEqual(database.prepare('SELECT color_name, color_name_source FROM goods_colors ORDER BY sort_order').all().map((row) => ({ ...row })), [
      { color_name: '客户指定色', color_name_source: 'input' }, { color_name: '', color_name_source: 'auto' }
    ])
    assert.throws(() => database.prepare("UPDATE goods_colors SET color_name_source = 'invalid'").run())
  } finally { database.close() }
})

test('measurement migration rounds goods and color values to four decimal places', async () => {
  const database = new DatabaseSync(':memory:')
  try {
    const files = ['001-create-app-metadata', '002-create-products', '003-add-product-attributes', '004-rename-goods', '005-rename-colors', '006-add-color-images', '007-add-color-hex-source', '008-add-color-name-source']
    database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)')
    for (const [index, file] of files.entries()) {
      const { up } = await import('@ims/local-service/migrations/' + `${file}`)
      up(database)
      database.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(index + 1, file, '')
    }
    database.exec(`
      INSERT INTO goods (id, name, article_number, created_at, updated_at, volume, weight)
        VALUES (1, '', 'OLD-MEASUREMENTS', '', '', 1.23456, 2.34567);
      INSERT INTO goods_colors (goods_id, code, color_name, color_hex, sort_order, volume, weight)
        VALUES (1, 'OLD-COLOR', '', '#000000', 0, 3.45678, 4.56789);
    `)
    assert.equal(runMigrations(database), 14)
    assert.equal(runMigrations(database), 14)
    assert.deepEqual({ ...database.prepare('SELECT volume, weight FROM goods').get() }, { volume: 0, weight: 2.3457 })
    assert.deepEqual({ ...database.prepare('SELECT weight FROM goods_colors').get() }, { weight: 4.5679 })
  } finally { database.close() }
})

test('color thumbnails persist, survive edits and renames, and clean up on replacement or deletion', async () => {
  const value = input('COLOR-IMAGES', {
    image: uploadImage(),
    colors: [
      { code: 'COLOR-IMAGES-01', colorName: '花色', colorHex: '#28876C', stock: 2, image: uploadImage() },
      { code: 'COLOR-IMAGES-02', colorName: '纹理', colorHex: '#000000', stock: 3, image: uploadImage() }
    ]
  })
  const created = await call('create', value)
  assert.equal(created.ok, true)
  const goods = created.goods
  assert.equal(goods.stock, 5)
  for (const color of goods.colors) {
    assert.match(color.imageUrl, /^ims-image:\/\/local\/[0-9a-f-]+\.png$/)
    assert.deepEqual(new Uint8Array(await readFile(imageFilePath(color.imageUrl))), uploadImage().data)
  }
  const oldImage = imageFilePath(goods.colors[0].imageUrl)
  const secondImage = imageFilePath(goods.colors[1].imageUrl)
  const mainImage = imageFilePath(goods.imageUrl)
  const kept = await call('update', goods.id, {
    ...value, image: { kind: 'keep' },
    colors: [{ ...goods.colors[1] }, { ...goods.colors[0], colorName: '重命名花色' }]
  })
  assert.equal(kept.ok, true)
  assert.equal(kept.goods.colors[1].id, goods.colors[0].id)
  assert.equal(kept.goods.colors[1].imageUrl, goods.colors[0].imageUrl)
  const changed = await call('update', goods.id, {
    ...value, image: { kind: 'keep' },
    colors: [{ ...kept.goods.colors[0] }, { ...kept.goods.colors[1], image: uploadImage() }]
  })
  assert.equal(changed.ok, true)
  assert.notEqual(changed.goods.colors[1].imageUrl, goods.colors[0].imageUrl)
  await assert.rejects(access(oldImage))
  await access(secondImage)
  await access(mainImage)
  const replacementImage = imageFilePath(changed.goods.colors[1].imageUrl)
  const removedImage = await call('update', goods.id, {
    ...value, image: { kind: 'keep' },
    colors: [{ ...changed.goods.colors[0], image: { kind: 'remove' } }, changed.goods.colors[1]]
  })
  assert.equal(removedImage.goods.colors[0].imageUrl, null)
  await assert.rejects(access(secondImage))
  const removedColor = await call('update', goods.id, {
    ...value, image: { kind: 'keep' }, colors: [removedImage.goods.colors[0]]
  })
  assert.equal(removedColor.ok, true)
  await assert.rejects(access(replacementImage))
  const uploadedAgain = await call('update', goods.id, {
    ...value, image: { kind: 'keep' }, colors: [{ ...removedColor.goods.colors[0], image: uploadImage() }]
  })
  const lastImage = imageFilePath(uploadedAgain.goods.colors[0].imageUrl)
  await call('remove', goods.id)
  await assert.rejects(access(mainImage))
  await assert.rejects(access(lastImage))
})

test('removing a color and recreating its code does not inherit its old thumbnail', async () => {
  const value = input('RECREATE-COLOR')
  value.colors[0].image = uploadImage()
  const created = await call('create', value)
  const previousColor = created.goods.colors[0]
  const recreated = await call('update', created.goods.id, {
    ...value,
    colors: [{ code: previousColor.code, colorName: '新颜色', colorHex: '#FFFFFF' }]
  })
  assert.equal(recreated.ok, true)
  assert.notEqual(recreated.goods.colors[0].id, previousColor.id)
  assert.equal(recreated.goods.colors[0].imageUrl, null)
  await assert.rejects(access(imageFilePath(previousColor.imageUrl)))
  await call('remove', created.goods.id)
})

test('image save rollback preserves old files and removes all newly staged files', async () => {
  const value = input('IMAGE-ROLLBACK', { image: uploadImage() })
  value.colors[0].image = uploadImage()
  const created = await call('create', value)
  const before = (await readdir(join(directory, 'goods-images'))).sort()
  const database = databaseModule.getDatabase()
  database.exec(`
    CREATE TEMP TRIGGER reject_image_color BEFORE INSERT ON goods_colors
    WHEN NEW.code = 'FAIL-IMAGE-SAVE'
    BEGIN SELECT RAISE(ABORT, 'image-save-test-failure'); END;
  `)
  try {
    await assert.rejects(call('update', created.goods.id, {
      ...value, colors: [
        created.goods.colors[0],
        { code: 'FAIL-IMAGE-SAVE', colorName: '失败花色', colorHex: '#000000', image: uploadImage() }
      ]
    }), /image-save-test-failure/)
  } finally {
    database.exec('DROP TRIGGER reject_image_color')
  }
  assert.deepEqual((await readdir(join(directory, 'goods-images'))).sort(), before)
  assert.deepEqual((await call('list')).find((goods) => goods.id === created.goods.id), created.goods)
  const conflict = await call('create', value)
  assert.equal(conflict.ok, false)
  assert.deepEqual((await readdir(join(directory, 'goods-images'))).sort(), before)
  const outsider = await call('create', input('IMAGE-OTHER-OWNER'))
  const foreignColor = await call('update', outsider.goods.id, input('IMAGE-OTHER-OWNER', {
    colors: [{ ...created.goods.colors[0], code: 'FOREIGN-COLOR-IMAGE', image: uploadImage() }]
  }))
  assert.equal(foreignColor.ok, false)
  assert.match(foreignColor.message, /颜色不存在或不属于当前货品/)
  assert.deepEqual((await readdir(join(directory, 'goods-images'))).sort(), before)
  await call('remove', created.goods.id)
  await call('remove', outsider.goods.id)
})

test('color image validation rejects invalid uploads before writing data or files', async () => {
  const value = input('BAD-COLOR-IMAGE')
  const before = (await readdir(join(directory, 'goods-images'))).sort()
  const invalid = [
    null,
    { kind: 'replace', extension: 'svg', data: uploadImage().data },
    { kind: 'replace', extension: 'png', data: new Uint8Array() },
    { kind: 'replace', extension: 'png', data: new Uint8Array(10 * 1024 * 1024 + 1) },
    { kind: 'replace', extension: 'png', data: 'not-bytes' }
  ]
  for (const image of invalid) {
    const result = await call('create', { ...value, image: uploadImage(), colors: [{ ...value.colors[0], image }] })
    assert.equal(result.ok, false)
    assert.match(result.message, /缩略图/)
  }
  assert.deepEqual((await readdir(join(directory, 'goods-images'))).sort(), before)
  assert.ok(!(await call('list')).some((goods) => goods.articleNumber === 'BAD-COLOR-IMAGE'))
})

test('color thumbnails appear in the form and both views; plain colors keep their hex swatches', async () => {
  const value = input('IMAGE-RENDER', { image: uploadImage() })
  value.colors[0].image = uploadImage()
  const created = await call('create', value)
  const noop = () => {}
  const form = renderUi(createElement(GoodsForm, { goods: created.goods, onClose: noop, onSaved: noop }))
  assert.match(form, /颜色缩略图/)
  assert.match(form, /aria-label="颜色缩略图说明"/)
  assert.match(form, /更换缩略图/)
  assert.match(form, /备用色值/)
  for (const View of [GoodsGrid, GoodsTable]) {
    const html = renderUi(createElement(View, { goods: [created.goods], onEdit: noop, onManageStock: noop, onDelete: noop }))
    assert.match(html, /class="color-swatch image zoomable"/)
    assert.match(html, /goods-thumb [a-z]+ zoomable/)
    assert.ok(html.includes(created.goods.colors[0].imageUrl))
  }
  const plain = await call('update', created.goods.id, { ...value, colors: [{ ...created.goods.colors[0], image: { kind: 'remove' } }] })
  const html = renderUi(createElement(GoodsGrid, { goods: [plain.goods], onEdit: noop, onManageStock: noop, onDelete: noop }))
  assert.doesNotMatch(html, /class="color-swatch image"/)
  assert.match(html, /background-color:#28876C/)
  await call('remove', created.goods.id)
})

test('preload and IPC expose the goods API and mutation results', async () => {
  assert.deepEqual([...handlers.keys()], [
    'auth:get-state', 'auth:login', 'auth:logout', 'auth:set-credentials', 'auth:disable-login',
    'settings:get', 'settings:update',
    'goods:list', 'goods:list-page', 'goods:list-carton-sizes', 'goods:create', 'goods:update', 'goods:update-stock', 'goods:remove', 'goods:remove-many', 'goods:undo',
    'dataSource:get-state', 'dataSource:switch', 'dataSource:acknowledge-unknown',
    'goods-transfer:prepare-export', 'goods-transfer:save-export', 'goods-transfer:import-template', 'goods-transfer:preview-import', 'goods-transfer:confirm-import'
  ])
  assert.deepEqual([...exposed.keys()], ['runtime', 'authApi', 'goodsApi', 'goodsTransferApi', 'settingsApi', 'dataSourceApi', 'remoteApi', 'migrationApi', 'updateApi'])
  const api = exposed.get('goodsApi')
  const created = await api.create(input('BRIDGE'))
  assert.equal(created.ok, true)
  assert.deepEqual(Object.keys(created), ['ok', 'goods'])
  assert.equal(created.goods.articleNumber, 'BRIDGE')
  assert.equal(created.goods.colors[0].code, 'BRIDGE-01')
  assert.equal(Object.hasOwn(created.goods, 'skus'), false)
  assert.ok((await api.list()).some((goods) => goods.id === created.goods.id))
  const page = await api.listPage({ page: 1, pageSize: 20, keyword: 'BRIDGE' })
  assert.deepEqual(page.items, [created.goods])
  assert.equal(page.total, 1)
  assert.ok((await api.listCartonSizes()).includes(created.goods.cartonSize))
  await api.remove(created.goods.id)
  assert.ok(!(await api.list()).some((goods) => goods.id === created.goods.id))
})

test('data source bridge reports local mode and refuses remote while no remote backend exists', async () => {
  const api = exposed.get('dataSourceApi')
  const initial = await api.getState()
  assert.deepEqual(
    { active: initial.active, generation: initial.generation, transitioning: initial.transitioning, availableSources: initial.availableSources },
    { active: 'local', generation: 0, transitioning: false, availableSources: { local: true, remote: false } }
  )
  assert.equal(typeof initial.undoContextId, 'string')
  await assert.rejects(() => api.switch({ target: 'remote' }), /远端数据暂未开放/)
  await assert.rejects(() => api.switch({ target: 'cloud' }), /未知的数据源/)
  const after = await api.getState()
  assert.equal(after.active, 'local')
  assert.equal(after.generation, initial.generation)
  assert.equal(after.undoContextId, initial.undoContextId)
  // 同值切换幂等；业务请求仍走本地
  assert.deepEqual(await api.switch({ target: 'local' }), after)
  assert.ok(Array.isArray(await exposed.get('goodsApi').list()))
})

test('batch deletion validates all IDs and restores the entire selection and images with one undo', async () => {
  const api = exposed.get('goodsApi')
  const items = []
  for (let i = 0; i < 3; i++) {
    const result = await api.create(input(`BULK-DELETE-${i}`, {
      image: uploadImage(),
      colors: [{ code: `BULK-DELETE-${i}-01`, colorName: '绿色', colorHex: '#28876C', stock: i + 1, image: uploadImage() }]
    }))
    assert.equal(result.ok, true)
    items.push(result.goods)
  }
  for (const ids of [null, [], [items[0].id, -1], [items[0].id, '2'], Array(101).fill(items[0].id)]) {
    await assert.rejects(async () => api.removeMany(ids))
    assert.deepEqual((await api.list()).filter((item) => items.some(({ id }) => id === item.id)), [...items].reverse())
  }
  await api.removeMany([items[0].id, items[1].id, items[0].id, 999999])
  assert.ok((await api.list()).some(({ id }) => id === items[2].id))
  for (const item of items.slice(0, 2)) {
    assert.ok(!(await api.list()).some(({ id }) => id === item.id))
    await assert.rejects(access(imageFilePath(item.imageUrl)))
    await assert.rejects(access(imageFilePath(item.colors[0].imageUrl)))
  }
  // Repeated removal is a no-op and must not create a second undo entry.
  await api.removeMany(items.slice(0, 2).map(({ id }) => id))
  const undone = await api.undo()
  assert.equal(undone.ok, true)
  assert.match(undone.summary, /2 件货品/)
  for (const item of items) {
    assert.deepEqual((await api.list()).find(({ id }) => id === item.id), item)
    await access(imageFilePath(item.imageUrl))
    await access(imageFilePath(item.colors[0].imageUrl))
  }
  await api.removeMany(items.map(({ id }) => id))
})

test('batch deletion and undo roll back the entire batch on a database error or restore conflict', async () => {
  const first = (await call('create', input('BULK-ATOMIC-1'))).goods
  const second = (await call('create', input('BULK-ATOMIC-2'))).goods
  const database = databaseModule.getDatabase()
  database.exec(`CREATE TRIGGER fail_batch_delete BEFORE DELETE ON goods WHEN OLD.id = ${second.id}
    BEGIN SELECT RAISE(ABORT, 'simulated deletion failure'); END`)
  try {
    await assert.rejects(call('remove-many', [first.id, second.id]), /simulated deletion failure/)
    for (const item of [first, second]) assert.deepEqual((await call('list')).find(({ id }) => id === item.id), item)
  } finally {
    database.exec('DROP TRIGGER fail_batch_delete')
  }
  await call('remove-many', [first.id, second.id])
  const replacement = (await call('create', input('BULK-ATOMIC-2'))).goods
  const conflict = await call('undo')
  assert.equal(conflict.ok, false)
  assert.match(conflict.message, /货号已被使用/)
  assert.ok(!(await call('list')).some(({ id }) => id === first.id), 'first restored item must roll back if the second conflicts')
  assert.deepEqual((await call('list')).find(({ id }) => id === replacement.id), replacement)
  await call('remove', replacement.id)
})

test('batch import is atomic and rechecks previewed records at confirmation', async () => {
  const { importGoodsBatch, validateGoodsBatch, previewGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const first = input('BATCH-001')
  const second = input('BATCH-002')
  const checked = validateGoodsBatch([first, second])
  const preview = previewGoodsBatch(checked)
  const conflict = await call('create', second)
  await assert.rejects(() => importGoodsBatch(checked, preview.baseline), /预览后发生变化/)
  assert.equal((await call('list')).some((item) => item.articleNumber === first.articleNumber), false)
  await call('remove', conflict.goods.id)
  await assert.rejects(() => importGoodsBatch([first, { ...second, colors: [{ ...first.colors[0] }] }]), /颜色编码重复/)
  assert.equal((await call('list')).some((item) => item.articleNumber === first.articleNumber), false)
  // Fail during the second INSERT, after the first goods has already been written.
  databaseModule.getDatabase().exec(`CREATE TRIGGER fail_batch BEFORE INSERT ON goods WHEN NEW.article_number = 'BATCH-002' BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END`)
  try {
    await assert.rejects(() => importGoodsBatch([first, second]), /simulated storage failure/)
    assert.equal((await call('list')).some((item) => item.articleNumber === first.articleNumber), false)
  } finally { databaseModule.getDatabase().exec('DROP TRIGGER fail_batch') }
  assert.deepEqual((await importGoodsBatch([first, second])), { goodsCount: 2, colorCount: 2, createdGoodsCount: 2, updatedGoodsCount: 0, createdColorCount: 2, updatedColorCount: 0, unchangedRowCount: 0 })
  const records = (await call('list')).filter((item) => item.articleNumber.startsWith('BATCH-'))
  assert.equal(records.length, 2)
  assert.equal(records[0].colors[0].unitPrice, 19.99)
  for (const item of records) await call('remove', item.id)
})

test('Excel template imports goods packaging, validates capacity and ignores obsolete color packaging', async () => {
  const ExcelJS = (await import('exceljs')).default
  const { parseImport, importTemplateWorkbook } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const { importGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await importTemplateWorkbook())
  const sheet = workbook.getWorksheet('货品数据')
  assert.equal(sheet.getColumn('E').numFmt, '@')
  for (const column of ['G', 'N']) assert.equal(sheet.getColumn(column).numFmt, '0.####')
  for (const column of ['D', 'M']) assert.equal(sheet.getColumn(column).numFmt, '0.00')
  for (const column of ['F', 'L']) assert.equal(sheet.getColumn(column).numFmt, '0')
  assert.match(workbook.getWorksheet('填写说明').getCell('A5').value, /单箱体积由箱规自动计算（m³/)
  assert.deepEqual(sheet.getRow(1).values.slice(1), ['货号', '货品名称', '货品主图', '货品单价（元）', '货品箱规（cm）', '货品容量（个/箱）', '货品重量（g）', '颜色编码', '颜色名称', '颜色色值', '颜色缩略图', '颜色库存', '颜色单价（元）', '颜色重量（g）'])
  const row = ['001234', '导入货品', null, 12.34, '75*44*74', 12, 3.5, '00001', '红色', '#FF0000', null, 8, null, null]
  sheet.addRow(row)
  sheet.addRow([...row.slice(0, 7), '00002', '蓝色', '#0000FF', null, 5, 9.99, 3])
  let parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
  assert.deepEqual(parsed.preview.issues, [])
  assert.equal(parsed.inputs.length, 1)
  assert.equal(parsed.inputs[0].articleNumber, '001234')
  assert.equal(parsed.inputs[0].colors[0].code, '00001')
  assert.equal(parsed.inputs[0].colors[0].unitPrice, 12.34)
  assert.equal(parsed.inputs[0].colors[1].unitPrice, 9.99)
  assert.equal(parsed.inputs[0].volume, 0.2442)
  assert.equal(parsed.inputs[0].capacity, 12)
  assert.equal('volume' in parsed.inputs[0].colors[0], false)
  await importGoodsBatch(parsed.inputs)
  let saved = (await call('list')).find((item) => item.articleNumber === '001234')
  assert.equal(saved.stock, 13)
  assert.equal(saved.volume, 0.2442)
  assert.equal(saved.weight, 3.5)
  assert.equal(saved.colors[1].weight, 3)
  parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
  assert.deepEqual(parsed.preview.issues, [])
  assert.deepEqual(parsed.preview.rows.map((row) => row.action), ['unchanged', 'unchanged'])
  // Imported packaging changes use the update SQL path and include capacity in conflict checks.
  sheet.getCell('F2').value = 20
  parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
  assert.match(parsed.preview.issues[0].message, /必须一致/)
  sheet.getCell('F3').value = 20
  parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
  assert.deepEqual(parsed.preview.issues, [])
  await importGoodsBatch(parsed.inputs)
  saved = (await call('list')).find((item) => item.id === saved.id)
  assert.equal(saved.capacity, 20)
  sheet.getCell('F3').value = 1.5
  parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
  assert.match(parsed.preview.issues[0].message, /容量/)
  sheet.getCell('F3').value = 20
  sheet.getCell('L3').value = 1.5
  parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
  assert.match(parsed.preview.issues[0].message, /库存/)
  sheet.getCell('L3').value = 5
  sheet.getCell('E3').value = '1*1*0.00001'
  parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
  assert.match(parsed.preview.issues[0].message, /货品箱规.*最多保留 4 位小数/)
  sheet.getCell('E3').value = '75*44*74'
  sheet.getCell('H3').value = '00001'
  parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
  assert.match(parsed.preview.issues[0].message, /颜色编码重复/)
  sheet.getCell('H3').value = { formula: '1+1', result: 2 }
  parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
  assert.match(parsed.preview.issues[0].message, /不支持公式/)
  await call('remove', saved.id)
})

test('legacy Excel color packaging and volume columns are ignored', async () => {
  const ExcelJS = (await import('exceljs')).default
  const { parseImport } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('货品数据')
  sheet.addRow(['货号', '颜色编码', '颜色色值', '货品箱规（cm）', '颜色箱规（cm）', '货品体积（cm³）', '颜色体积（cm³）'])
  sheet.addRow(['LEGACY-EXCEL', 'LEGACY-EXCEL-A', '#FF0000', '100*100*200', 'invalid', 999, 999])
  const parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
  assert.deepEqual(parsed.preview.issues, [])
  assert.equal(parsed.inputs[0].volume, 2)
  assert.equal(parsed.inputs[0].capacity, 0)
  assert.equal('volume' in parsed.inputs[0].colors[0], false)
  assert.equal('cartonSize' in parsed.inputs[0].colors[0], false)
})

test('import upserts matched colors in place, appends new colors, preserves images and omitted colors, and skips unchanged writes', async () => {
  const { importGoodsBatch, previewGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const created = await call('create', input('UPSERT', {
    image: uploadImage(), colors: ['A', 'B', 'C'].map((code, index) => ({
      code: `UPSERT-${code}`, colorName: code, colorHex: '#28876C', stock: index + 1,
      image: index === 0 ? uploadImage() : { kind: 'keep' }
    }))
  }))
  const original = created.goods
  const [a, b, c] = original.colors
  const values = [input('UPSERT', { colors: [
    { code: a.code, colorName: '更新颜色', colorHex: a.colorHex, stock: 12 },
    { code: b.code, colorName: b.colorName, colorHex: b.colorHex, stock: b.stock },
    { code: 'UPSERT-D', colorName: '新颜色', colorHex: '#FFFFFF', stock: 4 }
  ] }), input('UPSERT-NEW')]
  const preview = previewGoodsBatch(values)
  assert.deepEqual(preview.summary, { createdGoodsCount: 1, updatedGoodsCount: 1, createdColorCount: 2, updatedColorCount: 1, unchangedRowCount: 1 })
  assert.deepEqual(preview.rows.map((row) => row.action), ['update', 'unchanged', 'create-color', 'create-goods'])
  assert.deepEqual(preview.rows[0].changes, [
    { field: 'colorName', before: 'A', after: '更新颜色' }, { field: 'colorStock', before: 1, after: 12 }
  ])
  assert.deepEqual((await call('list')).find((goods) => goods.id === original.id), original, 'preview must not write')
  const database = databaseModule.getDatabase()
  database.exec(`CREATE TRIGGER forbid_untouched_colors BEFORE UPDATE ON goods_colors WHEN OLD.id IN (${b.id}, ${c.id}) BEGIN SELECT RAISE(ABORT, 'untouched color was updated'); END`)
  try {
    assert.deepEqual((await importGoodsBatch(values, preview.baseline)), { ...preview.summary, goodsCount: 2, colorCount: 3 })
    const updated = (await call('list')).find((goods) => goods.id === original.id)
    assert.equal(updated.createdAt, original.createdAt)
    assert.equal(updated.imageUrl, original.imageUrl)
    assert.equal(updated.colors[0].id, a.id)
    assert.equal(updated.colors[0].imageUrl, a.imageUrl)
    assert.equal(updated.colors[0].stock, 12)
    assert.deepEqual(updated.colors[1], b)
    assert.deepEqual(updated.colors[2], c)
    assert.equal(updated.colors[3].code, 'UPSERT-D')
    assert.equal(updated.stock, 21)
    await access(imageFilePath(updated.imageUrl))
    await access(imageFilePath(updated.colors[0].imageUrl))
    const beforeRepeat = (await call('list')).filter((goods) => goods.articleNumber.startsWith('UPSERT'))
    database.exec(`CREATE TRIGGER forbid_noop_goods BEFORE UPDATE ON goods WHEN OLD.article_number LIKE 'UPSERT%' BEGIN SELECT RAISE(ABORT, 'unchanged goods was updated'); END`)
    try {
      assert.deepEqual((await importGoodsBatch(values)), { goodsCount: 0, colorCount: 0, createdGoodsCount: 0, updatedGoodsCount: 0, createdColorCount: 0, updatedColorCount: 0, unchangedRowCount: 4 })
      assert.deepEqual((await call('list')).filter((goods) => goods.articleNumber.startsWith('UPSERT')), beforeRepeat)
    } finally { database.exec('DROP TRIGGER forbid_noop_goods') }
  } finally {
    database.exec('DROP TRIGGER forbid_untouched_colors')
    for (const goods of (await call('list')).filter((goods) => goods.articleNumber.startsWith('UPSERT'))) await call('remove', goods.id)
  }
})

test('import previews goods attribute changes and rolls back mixed updates and creates on failure', async () => {
  const { importGoodsBatch, previewGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const original = (await call('create', input('IMPORT-UPDATE', { colors: [
    { code: 'IMPORT-UPDATE-01', colorName: '绿色', colorHex: '#28876C', stock: 2 }
  ] }))).goods
  const values = [input('IMPORT-UPDATE', { name: '修改名称', unitPrice: 22, colors: [
    { code: original.colors[0].code, colorName: '绿色', colorHex: '#28876C', stock: 3, unitPrice: original.colors[0].unitPrice }
  ] }), input('IMPORT-FAIL')]
  const preview = previewGoodsBatch(values)
  assert.deepEqual(preview.rows[0].changes, [
    { field: 'name', before: '测试货品', after: '修改名称' },
    { field: 'unitPrice', before: 19.99, after: 22 }, { field: 'colorStock', before: 2, after: 3 }
  ])
  const database = databaseModule.getDatabase()
  database.exec(`CREATE TRIGGER fail_import_update BEFORE INSERT ON goods WHEN NEW.article_number = 'IMPORT-FAIL' BEGIN SELECT RAISE(ABORT, 'mixed import failure'); END`)
  try {
    await assert.rejects(() => importGoodsBatch(values), /mixed import failure/)
    assert.deepEqual((await call('list')).find((goods) => goods.id === original.id), original)
    assert.equal((await call('list')).some((goods) => goods.articleNumber === 'IMPORT-FAIL'), false)
  } finally { database.exec('DROP TRIGGER fail_import_update') }
  const other = (await call('create', input('IMPORT-OTHER'))).goods
  assert.throws(() => previewGoodsBatch([input('IMPORT-UPDATE', { colors: [{ code: other.colors[0].code, colorName: '', colorHex: '#FFFFFF' }] })]), /已被其他货品使用/)
  await assert.rejects(() => importGoodsBatch([input('IMPORT-UPDATE', { colors: [
    { code: 'IMPORT-UPDATE-MAX', colorName: '', colorHex: '#FFFFFF', stock: Number.MAX_SAFE_INTEGER }
  ] })]), /总库存/)
  await call('remove', original.id)
  await call('remove', other.id)
})

test('partial Excel updates preserve blank or omitted fields, accept explicit zero, and retain Excel row numbers', async () => {
  const ExcelJS = (await import('exceljs')).default
  const { parseImport } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const { importGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const original = (await call('create', input('PARTIAL-001', { image: uploadImage(), colors: [
    { code: 'PARTIAL-01', colorName: '绿色', colorHex: '#28876C', stock: 9, unitPrice: 8.88, image: uploadImage() },
    { code: 'PARTIAL-02', colorName: '红色', colorHex: '#FF0000', stock: 4 }
  ] }))).goods
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('货品数据')
  sheet.addRow(['货号', '颜色编码', '颜色库存', '货品名称'])
  sheet.getCell('A4').value = 'PARTIAL-001'
  sheet.getCell('B4').value = 'PARTIAL-01'
  sheet.getCell('C4').value = 0
  sheet.getCell('D4').value = '  '
  sheet.addRow(['PARTIAL-001', 'PARTIAL-02', null, null])
  const parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
  assert.deepEqual(parsed.preview.issues, [])
  assert.deepEqual(parsed.preview.rows.map((row) => row.row), [4, 5])
  assert.deepEqual(parsed.preview.rows[0].changes, [{ field: 'colorStock', before: 9, after: 0 }])
  assert.equal(parsed.preview.rows[1].action, 'unchanged')
  assert.equal((await importGoodsBatch(parsed.inputs, parsed.baseline)).colorCount, 1)
  const updated = (await call('list')).find((goods) => goods.id === original.id)
  assert.deepEqual(updated, { ...original, stock: 4, updatedAt: updated.updatedAt, colors: [{ ...original.colors[0], stock: 0 }, original.colors[1]] })
  // A new color cannot omit its color value even in a partial update workbook.
  sheet.addRow(['PARTIAL-001', 'PARTIAL-NEW', 1])
  const invalid = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
  assert.match(invalid.preview.issues[0].message, /色值/)
  await call('remove', original.id)
})

// Decoder pixels are covered by the real Electron suite; these fixtures isolate parsing and storage.
function importInspector(hex = '#FF0000') {
  return () => ({ async inspect() { return { thumbnail: `data:image/png;base64,${Buffer.from(uploadImage().data).toString('base64')}`, hex } }, close() {} })
}

test('Excel image import groups main pictures, previews thumbnails, generates automatic colors and skips identical reimports', async () => {
  const ExcelJS = (await import('exceljs')).default
  const { parseImport, importTemplateWorkbook } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const { importGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await importTemplateWorkbook())
  const sheet = workbook.getWorksheet('货品数据')
  sheet.addRow(['IMAGE-IMPORT', '', null, 0, '', 0, 0, 'IMAGE-IMPORT-A'])
  sheet.addRow(['IMAGE-IMPORT', '', null, 0, '', 0, 0, 'IMAGE-IMPORT-B', '指定蓝', '#0000FF'])
  const id = workbook.addImage({ buffer: Buffer.from(uploadImage().data), extension: 'png' })
  for (const [col, row] of [[2, 2], [10, 1], [10, 2]]) sheet.addImage(id, { tl: { col: col + 0.1, row: row + 0.1 }, ext: { width: 50, height: 40 } })
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer())
  const before = (await readdir(join(directory, 'goods-images'))).sort()
  const parsed = await parseImport(bytes, importInspector())
  assert.deepEqual(parsed.preview.issues, [])
  assert.deepEqual(parsed.preview.rows.map((row) => row.row), [2, 3])
  assert.ok(parsed.preview.rows[0].values[2].startsWith('data:image/png'))
  assert.equal(parsed.inputs[0].image.kind, 'replace', 'main picture can be supplied only on a later color row')
  assert.equal(parsed.inputs[0].colors[0].colorHexSource, 'auto')
  assert.equal(parsed.inputs[0].colors[0].colorName, '红色')
  assert.equal(parsed.inputs[0].colors[1].colorHex, '#0000FF')
  assert.equal(parsed.inputs[0].colors[1].colorName, '指定蓝')
  assert.deepEqual((await readdir(join(directory, 'goods-images'))).sort(), before, 'preview must not save pictures')
  await importGoodsBatch(parsed.inputs, parsed.baseline)
  const saved = (await call('list')).find((goods) => goods.articleNumber === 'IMAGE-IMPORT')
  assert.ok(saved.imageUrl)
  assert.ok(saved.colors.every((color) => color.imageUrl))
  assert.equal(saved.colors[0].colorNameSource, 'auto')
  const again = await parseImport(bytes, importInspector())
  assert.deepEqual(again.preview.issues, [])
  assert.equal(again.preview.summary.unchangedRowCount, 2)
  assert.equal((await importGoodsBatch(again.inputs, again.baseline)).goodsCount, 0)
  assert.deepEqual((await call('list')).find((goods) => goods.id === saved.id), saved)
  await call('remove', saved.id)
})

test('Excel image import rejects conflicting, ambiguous, misplaced, invalid and oversized pictures and image links', async () => {
  const ExcelJS = (await import('exceljs')).default
  const { parseImport } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  async function preview(setup, inspector = importInspector()) {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('货品数据')
    sheet.addRow(['货号', '颜色编码', '颜色色值', '货品主图', '颜色缩略图'])
    sheet.addRow(['IMAGE-INVALID', 'IMAGE-INVALID-A', '#FF0000'])
    sheet.addRow(['IMAGE-INVALID', 'IMAGE-INVALID-B', '#FF0000'])
    const add = (col, row, data = uploadImage().data, extension = 'png') => sheet.addImage(workbook.addImage({ buffer: Buffer.from(data), extension }), { tl: { col, row }, ext: { width: 20, height: 20 } })
    setup(sheet, add)
    return parseImport(Buffer.from(await workbook.xlsx.writeBuffer()), inspector)
  }
  let parsed = await preview((sheet, add) => { add(3.1, 1.1); add(3.1, 2.1, new Uint8Array([1, 2])) })
  assert.match(parsed.preview.issues[0].message, /主图必须一致/)
  parsed = await preview((sheet, add) => { add(4.1, 1.1); add(4.2, 1.2) })
  assert.match(parsed.preview.issues[0].message, /只能放一张/)
  parsed = await preview((sheet, add) => add(2.1, 1.1))
  assert.match(parsed.preview.issues[0].message, /图片左上角/)
  parsed = await preview((sheet, add) => add(4.1, 5.1))
  assert.equal(parsed.preview.issues[0].row, 6)
  parsed = await preview((sheet, add) => { sheet.mergeCells('D2:E2'); add(3.1, 1.1) })
  assert.match(parsed.preview.issues[0].message, /不能合并/)
  parsed = await preview((sheet, add) => add(4.1, 1.1, new Uint8Array(10 * 1024 * 1024 + 1)))
  assert.match(parsed.preview.issues[0].message, /单张不能超过/)
  parsed = await preview((sheet, add) => add(4.1, 1.1, new Uint8Array([1]), 'svg'))
  assert.match(parsed.preview.issues[0].message, /格式不支持/)
  let closed = false
  parsed = await preview((sheet, add) => add(4.1, 1.1), () => ({ async inspect() { throw new Error('图片损坏') }, close() { closed = true } }))
  assert.match(parsed.preview.issues[0].message, /图片损坏/)
  assert.equal(closed, true)
  for (const value of ['https://example.com/image.png', { formula: 'IMAGE("https://example.com/image.png")' }]) {
    parsed = await preview((sheet) => { sheet.getCell('E2').value = value })
    assert.match(parsed.preview.issues[0].message, /不支持路径、链接、公式/)
  }
})

test('picture-only batch updates clean replaced files, preserve omitted colors, and roll back all staged pictures on failure', async () => {
  const { importGoodsBatch, previewGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const value = input('PICTURE-UPDATE', { image: uploadImage(), colors: [
    { code: 'PICTURE-UPDATE-A', colorName: '绿色', colorHex: '#28876C', image: uploadImage() },
    { code: 'PICTURE-UPDATE-B', colorName: '绿色', colorHex: '#28876C', image: uploadImage() }
  ] })
  const original = (await call('create', value)).goods
  const replacement = { ...uploadImage(), data: new Uint8Array([...uploadImage().data, 0]) }
  const update = { ...value, image: replacement, colors: [{ ...value.colors[0], image: replacement }] }
  const files = (await readdir(join(directory, 'goods-images'))).sort()
  const plan = previewGoodsBatch([update])
  assert.equal(plan.summary.updatedColorCount, 1)
  assert.deepEqual(plan.rows[0].changes.map((change) => change.field), ['imageUrl', 'colorImageUrl'])
  const database = databaseModule.getDatabase()
  const pending = importGoodsBatch([update], plan.baseline)
  database.prepare('UPDATE goods SET name = ? WHERE id = ?').run('暂存图片期间发生修改', original.id)
  await assert.rejects(pending, /预览后发生变化/)
  assert.deepEqual((await readdir(join(directory, 'goods-images'))).sort(), files)
  database.prepare('UPDATE goods SET name = ? WHERE id = ?').run(original.name, original.id)
  database.exec(`CREATE TRIGGER fail_picture_import BEFORE INSERT ON goods WHEN NEW.article_number = 'PICTURE-FAIL' BEGIN SELECT RAISE(ABORT, 'picture batch failure'); END`)
  try {
    await assert.rejects(importGoodsBatch([update, input('PICTURE-FAIL', { image: replacement })]), /picture batch failure/)
    assert.deepEqual((await readdir(join(directory, 'goods-images'))).sort(), files)
    assert.deepEqual((await call('list')).find((goods) => goods.id === original.id), original)
  } finally { database.exec('DROP TRIGGER fail_picture_import') }
  await importGoodsBatch([update], plan.baseline)
  const saved = (await call('list')).find((goods) => goods.id === original.id)
  assert.notEqual(saved.imageUrl, original.imageUrl)
  assert.notEqual(saved.colors[0].imageUrl, original.colors[0].imageUrl)
  assert.equal(saved.colors[0].id, original.colors[0].id)
  assert.deepEqual(saved.colors[1], original.colors[1])
  await assert.rejects(access(imageFilePath(original.imageUrl)))
  await assert.rejects(access(imageFilePath(original.colors[0].imageUrl)))
  const stableFiles = (await readdir(join(directory, 'goods-images'))).sort()
  assert.equal((await importGoodsBatch([update])).goodsCount, 0)
  assert.deepEqual((await readdir(join(directory, 'goods-images'))).sort(), stableFiles)
  await assert.rejects(importGoodsBatch([update], plan.baseline), /预览后发生变化/)
  await call('remove', saved.id)
})

test('Excel image updates preserve manual sources and update only automatic values unless explicitly filled', async () => {
  const ExcelJS = (await import('exceljs')).default
  const { parseImport } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const original = (await call('create', input('PICTURE-SOURCES', { colors: [
    { code: 'PICTURE-SOURCES-A', colorName: '红色', colorNameSource: 'auto', colorHex: '#FF0000', colorHexSource: 'auto' },
    { code: 'PICTURE-SOURCES-B', colorName: '指定名称', colorNameSource: 'input', colorHex: '#123456', colorHexSource: 'picker' }
  ] }))).goods
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('货品数据')
  sheet.addRow(['货号', '颜色编码', '颜色缩略图', '颜色色值', '颜色名称'])
  sheet.addRow(['PICTURE-SOURCES', 'PICTURE-SOURCES-A'])
  sheet.addRow(['PICTURE-SOURCES', 'PICTURE-SOURCES-B'])
  const id = workbook.addImage({ buffer: Buffer.from(uploadImage().data), extension: 'png' })
  for (const row of [1.1, 2.1]) sheet.addImage(id, { tl: { col: 2.1, row }, ext: { width: 20, height: 20 } })
  let parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()), importInspector('#0000FF'))
  assert.deepEqual(parsed.preview.issues, [])
  assert.equal(parsed.inputs[0].colors[0].colorHex, '#0000FF')
  assert.equal(parsed.inputs[0].colors[0].colorName, '蓝色')
  assert.equal(parsed.inputs[0].colors[1].colorHex, '#123456')
  assert.equal(parsed.inputs[0].colors[1].colorName, '指定名称')
  assert.equal(parsed.inputs[0].colors[1].colorHexSource, 'picker')
  sheet.getCell('D2').value = '#00FF00'
  sheet.getCell('E2').value = '明确名称'
  parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()), importInspector('#0000FF'))
  assert.equal(parsed.inputs[0].colors[0].colorHex, '#00FF00')
  assert.equal(parsed.inputs[0].colors[0].colorHexSource, 'input')
  assert.equal(parsed.inputs[0].colors[0].colorName, '明确名称')
  sheet.getCell('D2').value = null
  sheet.getCell('E2').value = null
  parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()), importInspector(null))
  assert.equal(parsed.inputs[0].colors[0].colorHex, original.colors[0].colorHex, 'transparent image keeps the current automatic color')
  parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()), () => ({
    async inspect() { return { thumbnail: `data:image/png;base64,${'A'.repeat(16 * 1024 * 1024)}`, hex: '#000000' } }, close() {}
  }))
  assert.match(parsed.preview.issues.at(-1).message, /图片预览总大小/)
  await call('remove', original.id)
})

test('image import rejects unsupported cell-image archives and excessive expanded workbook or batch image size', async () => {
  const ExcelJS = (await import('exceljs')).default
  const { validateImportArchive } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const { validateGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  assert.throws(() => validateImportArchive(Buffer.from('bad file')), /无效/)
  assert.throws(() => validateImportArchive(Buffer.alloc(20 * 1024 * 1024 + 1)), /20 MB/)
  const workbook = new ExcelJS.Workbook()
  workbook.addWorksheet('货品数据').addRow(['货号', '颜色编码'])
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer())
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02])
  const offset = bytes.indexOf(signature)
  const excessive = Buffer.from(bytes)
  excessive.writeUInt32LE(129 * 1024 * 1024, offset + 24)
  assert.throws(() => validateImportArchive(excessive), /128 MB/)
  const cellImage = Buffer.from(bytes)
  const nameLength = cellImage.readUInt16LE(offset + 28)
  const name = 'xl/richData/' + 'x'.repeat(nameLength - 12)
  cellImage.write(name.padEnd(nameLength, 'x'), offset + 46, nameLength)
  assert.throws(() => validateImportArchive(cellImage), /置于单元格/)
  const image = { kind: 'replace', extension: 'png', data: new Uint8Array(10 * 1024 * 1024) }
  assert.throws(() => validateGoodsBatch(Array.from({ length: 9 }, (_, i) => input(`IMAGE-BUDGET-${i}`, { image }))), /80 MB/)
})

test('Excel exports selected fields with numeric cells, literal formula text and portable images', async () => {
  const ExcelJS = (await import('exceljs')).default
  const { documentWorkbook, documentHtml } = await server.ssrLoadModule('/src/main/goods-transfer-document.ts')
  const { exportValue } = await import('@ims/contracts')
  const created = await call('create', input('EXPORT-001', { name: '=HYPERLINK("https://example.com")' }))
  const goods = created.goods
  const fields = ['articleNumber', 'name', 'colorStock', 'colorUnitPrice', 'colorImageUrl']
  const image = 'data:image/png;base64,' + Buffer.from(uploadImage().data).toString('base64')
  const document = { fields, rows: [[...fields.slice(0, 4).map((field) => exportValue(goods, goods.colors[0], field)), image]], format: 'xlsx', title: '颜色明细' }
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await documentWorkbook(document))
  const sheet = workbook.getWorksheet('货品数据')
  assert.equal(sheet.columnCount, fields.length)
  assert.equal(sheet.rowCount, 2)
  sheet.getRow(1).eachCell((cell) => {
    assert.equal(cell.font.size, 12)
    assert.equal(cell.alignment.horizontal, 'center')
    assert.equal(cell.alignment.vertical, 'middle')
  })
  assert.equal(sheet.views[0].showGridLines, false)
  assert.equal(sheet.views[0].ySplit, 1)
  assert.equal(sheet.pageSetup.printTitlesRow, '1:1')
  assert.equal(sheet.getCell('A2').value, 'EXPORT-001')
  assert.equal(sheet.getCell('B2').value, goods.name)
  assert.equal(sheet.getCell('D2').value, 19.99)
  assert.equal(sheet.getImages().length, 1)
  const html = documentHtml({ ...document, format: 'pdf', rows: [['<script>alert(1)</script>', '测试', 1, 19.99, image]] })
  assert.match(html, /&lt;script&gt;/)
  assert.doesNotMatch(html, /<script>/)
  assert.doesNotMatch(html, /货品总库存/)
  assert.match(html, /data:image\/png;base64/)
  await call('remove', goods.id)
})

test('Excel exports numeric formats and local dates that match Excel previews and PDF displays', async () => {
  const ExcelJS = (await import('exceljs')).default
  const { documentWorkbook, documentHtml } = await server.ssrLoadModule('/src/main/goods-transfer-document.ts')
  const { EXPORT_FIELDS, exportValue } = await import('@ims/contracts')
  const created = await call('create', input('000123', {
    colors: [{ code: '000007', colorName: '绿色', colorHex: '#28876C', stock: 7 }]
  }))
  const goods = {
    ...created.goods,
    createdAt: new Date(2026, 0, 2, 0, 4, 5).toISOString(),
    updatedAt: new Date(2026, 10, 12, 13, 14, 15).toISOString()
  }
  const fields = EXPORT_FIELDS.filter((field) => !('image' in field)).map((field) => field.key)
  const row = fields.map((field) => exportValue(goods, goods.colors[0], field))
  const zeroRow = row.map((value) => typeof value === 'number' ? 0 : value)
  const document = { fields, rows: [row, zeroRow], format: 'xlsx', title: '颜色明细' }
  try {
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(await documentWorkbook(document))
    const sheet = workbook.getWorksheet('货品数据')
    const previews = [documentHtml(document), documentHtml({ ...document, format: 'pdf' })]
    assert.equal(sheet.pageSetup.orientation, 'landscape')
    assert.equal(sheet.getCell('A2').alignment.horizontal, 'left')
    assert.ok(sheet.getColumn(fields.indexOf('createdAt') + 1).width >= 26)
    for (const [column, field] of fields.entries()) {
      const cell = sheet.getCell(2, column + 1)
      const zeroCell = sheet.getCell(3, column + 1)
      const value = row[column]
      if (typeof value === 'number') {
        const integer = ['stock', 'colorCount', 'capacity', 'cartonCount'].includes(field)
        const measurement = ['volume', 'weight', 'colorVolume', 'colorWeight'].includes(field)
        const decimals = integer ? 0 : measurement ? 4 : 2
        const format = measurement ? `0.${'#'.repeat(decimals)}` : decimals === 0 ? '0' : `0.${'0'.repeat(decimals)}`
        const display = measurement ? String(Number(value.toFixed(decimals))) : value.toFixed(decimals)
        const zeroDisplay = integer || measurement ? '0' : '0.00'
        assert.equal(cell.type, ExcelJS.ValueType.Number, field)
        assert.equal(cell.value, value, `${field} retains its original precision`)
        assert.equal(cell.numFmt, format, field)
        assert.equal(cell.alignment.horizontal, 'right', field)
        assert.equal(zeroCell.type, ExcelJS.ValueType.Number, field)
        assert.equal(zeroCell.value, 0, field)
        assert.equal(zeroCell.numFmt, cell.numFmt, field)
        for (const html of previews) {
          assert.ok(html.includes(`>${display}<`), field)
          assert.ok(html.includes(`>${zeroDisplay}<`), `${field} displays zero`)
        }
      } else if (field === 'createdAt' || field === 'updatedAt') {
        assert.equal(cell.type, ExcelJS.ValueType.Date, field)
        assert.equal(cell.numFmt, 'yyyy/mm/dd hh:mm:ss', field)
        assert.equal(cell.alignment.horizontal, 'center', field)
        const expected = field === 'createdAt' ? new Date(Date.UTC(2026, 0, 2, 0, 4, 5)) : new Date(Date.UTC(2026, 10, 12, 13, 14, 15))
        assert.equal(cell.value.toISOString(), expected.toISOString(), field)
        for (const html of previews) {
          assert.ok(html.includes(field === 'createdAt' ? '2026/01/02 00:04:05' : '2026/11/12 13:14:15'), field)
        }
      } else {
        assert.equal(cell.type, ExcelJS.ValueType.String, field)
        assert.equal(cell.value, value, field)
      }
    }
  } finally { await call('remove', goods.id) }
})

test('PDF card titles identify goods and colors independently of selected fields and preserve preview snapshots', async () => {
  const { prepareExportDocument } = (Object.assign({}, await server.ssrLoadModule('/src/main/goods-transfer.ts'), await server.ssrLoadModule('/tests/helpers/in-process-local.ts')))
  const { documentHtml } = await server.ssrLoadModule('/src/main/goods-transfer-document.ts')
  const created = await call('create', input('PDF-TITLE-001', { colors: [
    { code: 'PDF-TITLE-A', colorName: '深蓝色', colorHex: '#000080', stock: 3 },
    { code: 'PDF-TITLE-B', colorName: '', colorHex: '#FFFFFF', stock: 4 }
  ] }))
  assert.equal(created.ok, true)
  const goods = created.goods
  try {
    const colorRequest = { goodsIds: [goods.id], dimension: 'color', format: 'pdf', fields: ['colorStock'] }
    const prepared = await prepareExportDocument(colorRequest, { goods: [goods], loadImage: async () => null })
    const expectedTitles = goods.colors.map((color) => [goods.articleNumber, color.code, color.colorName].filter(Boolean).join(' · '))
    assert.deepEqual(prepared.document.cardTitles, expectedTitles)
    assert.deepEqual(prepared.document.fields, ['colorStock'])
    assert.deepEqual(prepared.document.rows, [[3], [4]])
    assert.deepEqual([...prepared.html.matchAll(/<h2>(.*?)<\/h2>/g)].map((match) => match[1]), expectedTitles)
    assert.doesNotMatch(prepared.html, /货品资料 · \d|<dt>货号<\/dt>|<dt>颜色编码<\/dt>/)

    const goodsExport = await prepareExportDocument({ ...colorRequest, dimension: 'goods', fields: ['stock'] }, { goods: [goods], loadImage: async () => null })
    assert.match(goodsExport.html, /<h2>PDF-TITLE-001<\/h2>/)

    const changed = await call('update', goods.id, { ...goods, image: { kind: 'keep' },
      colors: goods.colors.map((color) => ({ ...color, colorName: '更新后的名称', image: { kind: 'keep' } }))
    })
    assert.equal(changed.ok, true)
    assert.equal(documentHtml(prepared.document), prepared.html, 'saved PDF keeps the previewed titles')
    assert.deepEqual((await prepareExportDocument({ ...colorRequest, format: 'xlsx' }, { goods: [goods], loadImage: async () => null })).document.cardTitles, undefined)
  } finally { await call('remove', goods.id) }
})

test('PDF card titles escape markup and skip missing segments when rendered from selected fields', async () => {
  const { documentHtml } = await server.ssrLoadModule('/src/main/goods-transfer-document.ts')
  const document = { title: '颜色明细', format: 'pdf', fields: ['colorName', 'code', 'articleNumber'],
    rows: [['蓝色', 'C-02', 'G-01'], ['', 'C-03', 'G-01']] }
  const html = documentHtml(document)
  assert.match(html, /<h2>G-01 · C-02 · 蓝色<\/h2>/)
  assert.match(html, /<h2>G-01 · C-03<\/h2>/)
  const escaped = documentHtml({ ...document, cardTitles: ['G<&> · C-02 · <script>alert(1)</script>', 'G-01 · C-03'] })
  assert.match(escaped, /<h2>G&lt;&amp;&gt; · C-02 · &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/h2>/)
  assert.doesNotMatch(escaped, /<script>/)
})

test('PDF cards display selected pictures once above details, with a larger main picture and labelled color picture', async () => {
  const { documentHtml } = await server.ssrLoadModule('/src/main/goods-transfer-document.ts')
  const image = 'data:image/png;base64,' + Buffer.from(uploadImage().data).toString('base64')
  const document = { title: '颜色明细', format: 'pdf', fields: ['colorImageUrl', 'colorStock', 'imageUrl', 'name'],
    rows: [[image, 3, image, '花纹布料']] }
  const html = documentHtml(document)
  const article = html.match(/<article[\s\S]*?<\/article>/)[0]
  assert.equal((article.match(/<img /g) ?? []).length, 2)
  assert.ok(article.indexOf('main-image') < article.indexOf('color-image'))
  assert.match(article, /card-media paired/)
  assert.match(article, /<figcaption>货品主图<\/figcaption>/)
  assert.match(article, /<figcaption>颜色缩略图<\/figcaption>/)
  const details = article.match(/<dl[\s\S]*?<\/dl>/)[0]
  assert.doesNotMatch(details, /<img|货品主图|颜色缩略图/)
  assert.match(details, /<dd>3.00<\/dd>/)
  assert.match(details, /<div class="wide"><dt>货品名称<\/dt><dd>花纹布料<\/dd>/)
})

test('PDF cards adapt to one, missing or unselected images without large empty image blocks', async () => {
  const { documentHtml } = await server.ssrLoadModule('/src/main/goods-transfer-document.ts')
  const image = 'data:image/png;base64,' + Buffer.from(uploadImage().data).toString('base64')
  const document = { title: '货品资料', format: 'pdf', fields: ['articleNumber', 'imageUrl', 'colorImageUrl'] }
  for (const images of [[image, ''], ['', image], ['', '']]) {
    const html = documentHtml({ ...document, rows: [['PHOTO-001', ...images]] })
    const article = html.match(/<article[\s\S]*?<\/article>/)[0]
    assert.equal((article.match(/<img /g) ?? []).length, images.filter(Boolean).length)
    assert.doesNotMatch(article, /card-media paired|<img src=""/)
    assert.match(article, /暂无图片/)
    if (images.every((value) => !value)) assert.doesNotMatch(article, /card-media|card-image-frame/)
  }
  const textOnly = documentHtml({ ...document, fields: ['articleNumber'], rows: [['PHOTO-001']] }).match(/<article[\s\S]*?<\/article>/)[0]
  assert.doesNotMatch(textOnly, /card-media|card-missing-images|暂无图片|<img/)
  const imagesOnly = documentHtml({ ...document, fields: ['imageUrl'], rows: [[image]] }).match(/<article[\s\S]*?<\/article>/)[0]
  assert.match(imagesOnly, /main-image/)
  assert.doesNotMatch(imagesOnly, /<dl/)
})

test('PDF HEX fields show matching swatches before the code and keep invalid or unselected values as text', async () => {
  const { documentHtml } = await server.ssrLoadModule('/src/main/goods-transfer-document.ts')
  const document = { title: '颜色明细', format: 'pdf', fields: ['colorHex'],
    rows: [['#75899F'], ['#FFFFFF'], ['#000000'], ['#ff0000'], [''], ['#FFFFFF;display:none'], ['<script>']] }
  const html = documentHtml(document)
  const articles = [...html.matchAll(/<article[\s\S]*?<\/article>/g)].map((match) => match[0])
  for (const [index, hex] of ['#75899F', '#FFFFFF', '#000000', '#ff0000'].entries()) {
    assert.ok(articles[index].includes(`style="background-color:${hex}" aria-hidden="true"></span><span>${hex}</span>`))
  }
  assert.equal((html.match(/class="card-color-chip"/g) ?? []).length, 4)
  assert.match(articles[4], /<dd>—<\/dd>/)
  assert.match(articles[5], /<dd>#FFFFFF;display:none<\/dd>/)
  assert.match(articles[6], /&lt;script&gt;/)
  const table = documentHtml({ ...document, format: 'xlsx' })
  assert.doesNotMatch(table, /class="card-color-chip"/)
  const unselected = documentHtml({ ...document, fields: ['colorName'], rows: [['蓝色']] })
  assert.doesNotMatch(unselected, /class="card-color-chip"/)
})

test('export filenames use local time through the current minute with filesystem-safe separators', async () => {
  const { exportFileBaseName } = await server.ssrLoadModule('/src/main/goods-transfer-document.ts')
  assert.equal(exportFileBaseName('货品资料', new Date(2026, 0, 2, 0, 4, 59)), '货品资料-2026-01-02_00-04')
  assert.equal(exportFileBaseName('颜色明细', new Date(2026, 11, 31, 23, 59, 59)), '颜色明细-2026-12-31_23-59')
  assert.equal(exportFileBaseName('货品资料', new Date(2026, 11, 31, 23, 60, 0)), '货品资料-2027-01-01_00-00')
})

test('PDF presentation updates escape user text, toggle watermarks and preserve frozen goods', async () => {
  const { documentHtml } = await server.ssrLoadModule('/src/main/goods-transfer-document.ts')
  const { decoratePdfHtml, DEFAULT_PDF_OPTIONS, normalizePdfOptions, pdfExportTime } = await import('@ims/contracts')
  const document = { title: '货品资料', format: 'pdf', fields: ['articleNumber'], rows: [['KEPT-001']], exportedAt: '2026/10/21 10:20:30' }
  const original = documentHtml(document)
  assert.match(original, /<!--pdf-company-start-->遠成箱包<!--pdf-company-end-->/)
  assert.match(original, /class="pdf-watermark"[^>]*><span>遠成箱包<\/span>/)
  assert.match(original, /class="pageNumber"/)
  assert.match(original, /class="totalPages"/)
  const changed = decoratePdfHtml(original, { companyName: '<公司 & "$&">', watermarkEnabled: true, watermarkText: '<script>机密</script>' }, '2026/10/21 11:22:33')
  assert.match(changed, /&lt;公司 &amp; &quot;\$&amp;&quot;&gt;/)
  assert.match(changed, /&lt;script&gt;机密&lt;\/script&gt;/)
  assert.doesNotMatch(changed, /<script>/)
  assert.match(changed, /2026\/10\/21 11:22:33/)
  assert.doesNotMatch(changed, /2026\/10\/21 10:20:30/)
  assert.equal(changed.match(/<main[\s\S]*?<\/main>/)[0], original.match(/<main[\s\S]*?<\/main>/)[0])
  assert.doesNotMatch(decoratePdfHtml(changed, { ...DEFAULT_PDF_OPTIONS, watermarkEnabled: false }), /<div class="pdf-watermark"/)
  assert.doesNotMatch(documentHtml({ ...document, format: 'xlsx' }), /class="pdf-header"|class="pdf-footer"|<div class="pdf-watermark"/)
  assert.equal(pdfExportTime(new Date(2026, 0, 2, 3, 4, 5)), '2026/01/02 03:04:05')
  assert.deepEqual(normalizePdfOptions(undefined), DEFAULT_PDF_OPTIONS)
  assert.deepEqual(normalizePdfOptions({ companyName: ' 公司 ', watermarkEnabled: false, watermarkText: ' ' }), {
    companyName: '公司', watermarkEnabled: false, watermarkText: ''
  })
  for (const invalid of [null, {}, { ...DEFAULT_PDF_OPTIONS, companyName: ' ' },
    { ...DEFAULT_PDF_OPTIONS, companyName: '长'.repeat(61) }, { ...DEFAULT_PDF_OPTIONS, watermarkEnabled: 'yes' },
    { ...DEFAULT_PDF_OPTIONS, watermarkText: ' ' }, { ...DEFAULT_PDF_OPTIONS, watermarkText: '长'.repeat(81) }]) {
    assert.throws(() => normalizePdfOptions(invalid))
  }
})

test('paged queries have stable ordering, complete colors, global totals and recover after deleting the last page', async () => {
  const created = []
  try {
    for (let index = 0; index < 7; index++) {
      const result = await call('create', input(`PAGING-${index}`, {
        image: index === 0 ? uploadImage() : { kind: 'keep' },
        colors: [
          { code: `PAGING-${index}-A`, colorName: '红色', colorHex: '#FF0000', stock: index },
          { code: `PAGING-${index}-B`, colorName: '绿色', colorHex: '#00FF00', stock: 2 }
        ]
      }))
      assert.equal(result.ok, true)
      created.push(result.goods)
    }
    const database = databaseModule.getDatabase()
    for (const goods of created) {
      database.prepare('UPDATE goods SET updated_at = ? WHERE id = ?').run('2026-10-20T00:00:00.000Z', goods.id)
    }
    const pages = [1, 2, 3].map((page) => call('list-page', { page, pageSize: 3, keyword: ' paging- ' }))
    assert.deepEqual(pages.map((page) => page.items.length), [3, 3, 1])
    assert.ok(pages.every((page) => page.total === 7 && page.pageSize === 3))
    assert.deepEqual(pages.flatMap((page) => page.items.map((goods) => goods.id)), created.map((goods) => goods.id).reverse())
    assert.deepEqual(pages[0].items[0].colors, created.at(-1).colors)
    assert.equal(pages[0].items[0].stock, created.at(-1).stock)

    const allGoods = await call('list')
    const withCapacity = allGoods.filter((goods) => goods.capacity > 0)
    const cartonsOf = (goods) => Math.ceil(goods.stock / goods.capacity)
    assert.deepEqual(pages[0].overview, {
      total: allGoods.length,
      colors: allGoods.reduce((sum, goods) => sum + goods.colors.length, 0),
      stock: allGoods.reduce((sum, goods) => sum + goods.stock, 0),
      stockVolume: withCapacity.length > 0 ? Number(withCapacity.reduce((sum, goods) => sum + cartonsOf(goods) * goods.volume, 0).toFixed(4)) : null,
      stockCartons: withCapacity.length > 0 ? withCapacity.reduce((sum, goods) => sum + cartonsOf(goods), 0) : null,
      totalValueCents: allGoods.flatMap((goods) => goods.colors).reduce((sum, color) => sum + BigInt(Math.round(color.unitPrice * 100)) * BigInt(color.stock), 0n).toString()
    })
    await call('remove', created[0].id)
    const clamped = call('list-page', { page: 3, pageSize: 3, keyword: 'PAGING-' })
    assert.equal(clamped.page, 2)
    assert.equal(clamped.total, 6)
    assert.equal(clamped.items.length, 3)
  } finally {
    for (const goods of created) await call('remove', goods.id)
  }
})

test('catalog valuation uses color prices, stays global through search and paging, and follows stock, price, deletion and undo', async () => {
  const baseline = BigInt(call('list-page', { page: 1, pageSize: 1 }).overview.totalValueCents)
  const { importGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const value = input('VALUATION', { unitPrice: 999, colors: [
    { code: 'VALUATION-A', colorName: '红色', colorHex: '#FF0000', unitPrice: 10.01, stock: 3 },
    { code: 'VALUATION-B', colorName: '绿色', colorHex: '#00FF00', unitPrice: 0.10, stock: 7 },
    { code: 'VALUATION-C', colorName: '白色', colorHex: '#FFFFFF', unitPrice: 0, stock: 900 },
    { code: 'VALUATION-D', colorName: '蓝色', colorHex: '#0000FF', unitPrice: 50, stock: 0 }
  ] })
  const created = await call('create', value)
  assert.equal(created.ok, true)
  const read = (keyword = '', page = 1) => BigInt(call('list-page', { page, pageSize: 1, keyword }).overview.totalValueCents) - baseline
  try {
    assert.equal(read(), 3073n)
    assert.equal(read('VALUATION'), 3073n)
    assert.equal(read('missing-valuation'), 3073n)
    assert.equal(read('', 2), 3073n)
    const stocks = created.goods.colors.map((color, index) => ({ id: color.id, stock: index === 0 ? 4 : color.stock }))
    assert.equal((await call('update-stock', created.goods.id, stocks)).ok, true)
    assert.equal(read(), 4074n)
    assert.equal((await call('undo')).ok, true)
    assert.equal(read(), 3073n)
    await importGoodsBatch([{ ...value, colors: [{ ...value.colors[0], unitPrice: 20.02 }] }])
    assert.equal(read(), 6076n)
    await call('remove', created.goods.id)
    assert.equal(read(), 0n)
    assert.equal((await call('undo')).ok, true)
    assert.equal(read(), 6076n)
  } finally { await call('remove', created.goods.id) }
})

test('catalog valuation preserves cents beyond the JavaScript safe range and SQLite integer range', async () => {
  const baseline = BigInt(call('list-page', { page: 1, pageSize: 1 }).overview.totalValueCents)
  const created = await call('create', input('VALUATION-LARGE', { colors: [
    { code: 'VALUATION-LARGE-A', colorName: '', colorHex: '#000000', unitPrice: 90071992547409, stock: Number.MAX_SAFE_INTEGER }
  ] }))
  assert.equal(created.ok, true)
  try {
    const result = call('list-page', { page: 1, pageSize: 1 }).overview.totalValueCents
    assert.equal(BigInt(result) - baseline, 9007199254740900n * 9007199254740991n)
    const { formatPriceCents } = await server.ssrLoadModule('/apps/ui/src/components/GoodsAttributes.tsx')
    assert.equal(formatPriceCents('0'), '0.00')
    assert.equal(formatPriceCents('10'), '0.10')
    assert.equal(formatPriceCents('123456789'), '1,234,567.89')
    assert.equal(formatPriceCents('900719925474099312'), '9,007,199,254,740,993.12')
  } finally { await call('remove', created.goods.id) }
})

test('paged search matches names and color codes across pages and treats wildcard characters literally', async () => {
  const result = await call('create', input('SEARCH-%_\\', {
    name: '分页搜索名称',
    colors: [
      { code: 'MATCH-ONE', colorName: '红色', colorHex: '#FF0000' },
      { code: 'MATCH-TWO', colorName: '绿色', colorHex: '#00FF00' }
    ]
  }))
  assert.equal(result.ok, true)
  try {
    for (const keyword of ['分页搜索名称', 'match-', '%_\\']) {
      const page = call('list-page', { page: 1, pageSize: 1, keyword })
      assert.equal(page.total, 1)
      assert.deepEqual(page.items, [result.goods])
    }
    const empty = call('list-page', { page: 50, pageSize: 20, keyword: 'nonexistent-paging-search' })
    assert.equal(empty.total, 0)
    assert.equal(empty.page, 1)
    assert.deepEqual(empty.items, [])
    assert.ok(empty.overview.total > 0)
  } finally {
    await call('remove', result.goods.id)
  }
})

test('paged queries validate IPC input and bound page size', () => {
  for (const query of [
    null, {}, { page: 0, pageSize: 20 }, { page: 1.5, pageSize: 20 },
    { page: Infinity, pageSize: 20 }, { page: '1', pageSize: 20 },
    { page: 1, pageSize: 0 }, { page: 1, pageSize: 101 }, { page: 1, pageSize: 2.5 },
    { page: 1, pageSize: 20, keyword: 123 }
  ]) {
    assert.throws(() => call('list-page', query))
  }
})

test('new color drafts copy current defaults, start with zero stock, and keep independent values', () => {
  const defaults = { unitPrice: '19.99', cartonSize: '0.1*0.1*0.12', volume: '0.0012', weight: '0.125' }
  const first = createColorDraft(defaults)
  assert.equal(first.colorHex, '#000000')
  assert.equal(first.colorHexSource, 'auto')
  assert.equal(first.stock, '0')
  assert.equal(first.unitPrice, '19.99')
  defaults.unitPrice = '29.99'
  const second = createColorDraft(defaults)
  assert.equal(first.unitPrice, '19.99')
  assert.equal(second.unitPrice, '29.99')
  assert.equal('cartonSize' in second, false)
  assert.equal('volume' in second, false)
  assert.equal(second.weight, '0.125')
  assert.notEqual(first.key, second.key)
  const existing = createColorDraft(defaults, { code: 'EXISTING', colorName: '白色', colorHex: '#FFFFFF', stock: 8, unitPrice: 0, cartonSize: '', volume: 0, weight: 0 })
  assert.equal(existing.stock, '8')
  assert.equal(existing.unitPrice, '0')
  assert.equal('volume' in existing, false)
  assert.equal(existing.weight, '0')
  assert.equal(existing.colorHex, '#FFFFFF')
  assert.equal(existing.colorHexSource, 'input')
  const automatic = createColorDraft(defaults, { colorHex: '#0055FF', colorHexSource: 'auto', unitPrice: 0, cartonSize: '', volume: 0, weight: 0, stock: 0 })
  assert.equal(automatic.colorHexSource, 'auto')
  const generated = createColorDraft(defaults, undefined, 'AUTO-001')
  assert.equal(generated.code, 'AUTO-001')
  assert.equal(generated.colorName, '黑色')
})

test('carton size suggestions normalize and deduplicate all valid database values', async () => {
  const { listCartonSizes } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const database = new DatabaseSync(':memory:')
  try {
    runMigrations(database)
    assert.deepEqual(listCartonSizes(database), [])
    const insert = database.prepare("INSERT INTO goods (name, article_number, created_at, updated_at, carton_size) VALUES ('箱规', ?, '', '', ?)")
    const sizes = ['', ' ', '75*44*74', '75*44*74', ' 75 × 44 x 74 ', '10*20*30', '2*3*4', '.5*2.1234*3',
      '0*0*0', 'invalid', '1*2', '-1*2*3', '1.00001*2*3', '9'.repeat(101) + '*1*1', '9'.repeat(30) + '*1*1']
    sizes.forEach((size, index) => insert.run(`SUGGEST-${index}`, size))
    assert.deepEqual(listCartonSizes(database), ['.5*2.1234*3', '0*0*0', '2*3*4', '10*20*30', '75*44*74'])
  } finally {
    database.close()
  }
})

test('carton size suggestions reflect creates, updates, removals and undo through IPC', async () => {
  const api = exposed.get('goodsApi')
  const original = '81*82*83'
  const replacement = '91*92*93'
  const create = await api.create(input('CARTON-SUGGEST', { cartonSize: original }))
  assert.equal(create.ok, true)
  try {
    assert.ok((await api.listCartonSizes()).includes(original))
    const update = await api.update(create.goods.id, { ...create.goods, image: { kind: 'keep' }, cartonSize: replacement })
    assert.equal(update.ok, true)
    assert.ok(!(await api.listCartonSizes()).includes(original))
    assert.ok((await api.listCartonSizes()).includes(replacement))
    await api.remove(create.goods.id)
    assert.ok(!(await api.listCartonSizes()).includes(replacement))
    assert.equal((await api.undo()).ok, true)
    assert.ok((await api.listCartonSizes()).includes(replacement))
  } finally {
    if ((await api.list()).some((goods) => goods.id === create.goods.id)) await api.remove(create.goods.id)
  }
})

test('carton sizes normalize separators and calculate rounded volumes in drafts', async () => {
  const { normalizeCartonSize, volumeFromCartonSize } = await import('@ims/contracts')
  const { withCartonSize } = await server.ssrLoadModule('/apps/ui/src/components/goods-drafts.ts')
  assert.equal(normalizeCartonSize(' 75 × 44 x 74 '), '75*44*74')
  assert.equal(volumeFromCartonSize('75*44*74'), 0.2442)
  assert.equal(volumeFromCartonSize('111.11*111.11*100'), 1.2345)
  assert.equal(volumeFromCartonSize(''), 0)
  for (const value of ['75*44', '75*44*74*1', '-1*2*3', '1*2*three', '1.00001*2*3', '999999999999999999999999999999999*2*3']) {
    assert.equal(volumeFromCartonSize(value), null, value)
  }
  const draft = { unitPrice: '19.99', cartonSize: '', volume: '0', weight: '0.125' }
  assert.deepEqual(withCartonSize(draft, '75*44*74'), { ...draft, cartonSize: '75*44*74', volume: '0.2442' })
  assert.equal(withCartonSize(draft, 'invalid').volume, '')
  assert.equal(withCartonSize({ ...draft, cartonSize: '75*44*74', volume: '0.2442' }, '').volume, '0')
})

test('dominant color counts visible RGB pixels, preserves black and ignores fully transparent pixels', async () => {
  const { dominantHex } = await server.ssrLoadModule('/apps/ui/src/components/dominant-color.ts')
  assert.equal(dominantHex(new Uint8ClampedArray([
    255, 255, 255, 0, 255, 255, 255, 0, 255, 255, 255, 0,
    200, 16, 32, 255, 0, 85, 255, 255, 200, 16, 32, 255
  ])), '#C81020')
  assert.equal(dominantHex(new Uint8ClampedArray([0, 0, 0, 255])), '#000000')
  assert.equal(dominantHex(new Uint8ClampedArray([255, 0, 0, 0])), null)
})

test('create and list persist defaults, color overrides, exact cents and summed stock', async () => {
  const value = input('CREATE')
  value.colors.push({ code: 'CREATE-02', colorName: '黑色', colorHex: '#000000', stock: 7, unitPrice: 0.29, cartonSize: '0*0*0', volume: 999, weight: 1.5 })
  value.colors.push({ code: 'CREATE-03', colorName: '白色', colorHex: '#FFFFFF', stock: 4, unitPrice: 0, cartonSize: '0*0*0', volume: 0, weight: 0 })
  const result = await call('create', value)
  assert.equal(result.ok, true)
  const goods = result.goods
  assert.equal(goods.stock, 11)
  assert.equal(goods.unitPrice, 19.99)
  assert.equal(goods.colors[0].stock, 0)
  assert.equal(goods.colors[0].unitPrice, 19.99)
  assert.equal('volume' in goods.colors[0], false)
  assert.equal(goods.colors[0].weight, 0.125)
  assert.equal(goods.colors[1].unitPrice, 0.29)
  assert.equal('volume' in goods.colors[1], false)
  assert.equal(goods.colors[2].unitPrice, 0)
  assert.equal(goods.colors[2].weight, 0)
  const row = databaseModule.getDatabase().prepare('SELECT unit_price_cents FROM goods_colors WHERE code = ?').get('CREATE-02')
  assert.equal(row.unit_price_cents, 29)
  assert.deepEqual((await call('list')).find((item) => item.id === goods.id), goods)
})

test('goods packaging derives cubic meters, ignores obsolete color fields and survives undo', async () => {
  const created = await call('create', input('CARTON', {
    cartonSize: '75*44*74', volume: 1, capacity: 12,
    colors: [
      { code: 'CARTON-A', colorName: '红色', colorHex: '#FF0000', cartonSize: '10*20*30', volume: 999 },
      { code: 'CARTON-B', colorName: '蓝色', colorHex: '#0000FF', volume: 999 }
    ]
  }))
  assert.equal(created.ok, true)
  assert.equal(created.goods.cartonSize, '75*44*74')
  assert.equal(created.goods.volume, 0.2442)
  assert.equal('volume' in created.goods.colors[0], false)
  assert.equal('cartonSize' in created.goods.colors[1], false)
  assert.equal(created.goods.capacity, 12)
  const changed = await call('update', created.goods.id, {
    ...created.goods, image: { kind: 'keep' }, cartonSize: '111.11*111.11*100', volume: 999, capacity: 20,
    colors: created.goods.colors.map((color, index) => ({ ...color, cartonSize: index === 0 ? '' : color.cartonSize, volume: 999 }))
  })
  assert.equal(changed.ok, true)
  assert.equal(changed.goods.volume, 1.2345)
  assert.equal('cartonSize' in changed.goods.colors[0], false)
  assert.equal('volume' in changed.goods.colors[0], false)
  assert.equal(changed.goods.capacity, 20)
  await call('remove', created.goods.id)
  assert.equal((await call('undo')).ok, true)
  assert.deepEqual((await call('list')).find((goods) => goods.id === created.goods.id), changed.goods)
  const blank = await call('create', input('CARTON-BLANK', {
    cartonSize: '', volume: 123,
    colors: [{ code: 'CARTON-BLANK-A', colorName: '', colorHex: '#000000', cartonSize: '', volume: 456 }]
  }))
  assert.equal(blank.ok, true)
  assert.equal(blank.goods.volume, 0)
  assert.equal('volume' in blank.goods.colors[0], false)
  for (const cartonSize of ['75*44', '-1*2*3', '1.00001*2*3', 'invalid']) {
    const invalid = await call('update', blank.goods.id, { ...blank.goods, image: { kind: 'keep' }, cartonSize })
    assert.equal(invalid.ok, false, cartonSize)
    assert.match(invalid.message, /箱规/)
  }
  assert.deepEqual((await call('list')).find((goods) => goods.id === blank.goods.id), blank.goods)
  await call('remove', created.goods.id)
  await call('remove', blank.goods.id)
})

test('legacy blank carton sizes preserve historical volumes until a size is provided or cleared', async () => {
  const created = await call('create', input('CARTON-LEGACY'))
  databaseModule.getDatabase().prepare('UPDATE goods SET carton_size = ?, volume = ? WHERE id = ?').run('', 12.5, created.goods.id)
  const legacy = (await call('list')).find((goods) => goods.id === created.goods.id)
  const preserved = await call('update', legacy.id, {
    ...legacy, name: '历史体积保留', image: { kind: 'keep' }, volume: 999,
    colors: legacy.colors.map((color) => ({ ...color, volume: 999 }))
  })
  assert.equal(preserved.ok, true)
  assert.equal(preserved.goods.volume, 12.5)
  assert.equal('volume' in preserved.goods.colors[0], false)
  const calculated = await call('update', legacy.id, {
    ...preserved.goods, image: { kind: 'keep' }, cartonSize: '75*44*74',
    colors: preserved.goods.colors.map((color) => ({ ...color, cartonSize: '10*20*30' }))
  })
  assert.equal(calculated.goods.volume, 0.2442)
  assert.equal('volume' in calculated.goods.colors[0], false)
  const cleared = await call('update', legacy.id, {
    ...calculated.goods, image: { kind: 'keep' }, cartonSize: '',
    colors: calculated.goods.colors.map((color) => ({ ...color, cartonSize: '' }))
  })
  assert.equal(cleared.goods.volume, 0)
  assert.equal('volume' in cleared.goods.colors[0], false)
  await call('remove', legacy.id)
})

test('article numbers are required and unique, while goods names may repeat', async () => {
  const first = await call('create', input('UNIQUE-01'))
  const second = await call('create', input('UNIQUE-02'))
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(first.goods.name, second.goods.name)
  const duplicate = await call('create', input(' UNIQUE-01 ', {
    colors: [{ code: 'UNIQUE-03-COLOR', colorName: '黑色', colorHex: '#000000' }]
  }))
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.message, /货号已存在/)
  const conflictingEdit = await call('update', second.goods.id, input('UNIQUE-02', { articleNumber: 'UNIQUE-01' }))
  assert.equal(conflictingEdit.ok, false)
  assert.match(conflictingEdit.message, /货号创建后不可修改/)
  const ownNumber = await call('update', first.goods.id, input('UNIQUE-01', { name: '更新货品名称' }))
  assert.equal(ownNumber.ok, true)
  const missingNumber = await call('create', input('   '))
  assert.equal(missingNumber.ok, false)
  assert.match(missingNumber.message, /货号不能为空/)
  assert.throws(() => databaseModule.getDatabase().prepare('UPDATE goods SET article_number = ? WHERE id = ?').run('UNIQUE-01', second.goods.id))
  assert.equal((await call('list')).find((goods) => goods.id === second.goods.id).articleNumber, 'UNIQUE-02')
})

test('color codes remain unique within a goods record and across goods', async () => {
  const original = await call('create', input('COLOR-CODE-OWNER'))
  assert.equal(original.ok, true)
  const ownedColor = original.goods.colors[0]
  const duplicateInGoods = await call('create', input('DUPLICATE-COLORS', {
    colors: [{ ...ownedColor, code: 'REPEATED' }, { ...ownedColor, code: 'REPEATED' }]
  }))
  assert.equal(duplicateInGoods.ok, false)
  assert.match(duplicateInGoods.message, /颜色编码重复/)
  const duplicateAcrossGoods = await call('create', input('DUPLICATE-OWNER', { colors: [ownedColor] }))
  assert.equal(duplicateAcrossGoods.ok, false)
  assert.match(duplicateAcrossGoods.message, /颜色编码已被其他货品使用/)
  const ownEdit = await call('update', original.goods.id, input('COLOR-CODE-OWNER', {
    colors: [{ ...ownedColor, colorName: '更新名称' }]
  }))
  assert.equal(ownEdit.ok, true)
  assert.equal(ownEdit.goods.colors[0].colorName, '更新名称')
})

test('editing and removing colors recomputes stock without overwriting existing color attributes', async () => {
  const value = input('EDIT')
  value.colors[0].stock = 5
  const created = await call('create', value)
  const existingColor = created.goods.colors[0]
  const updated = await call('update', created.goods.id, {
    ...value, unitPrice: 35, cartonSize: '1*1*2', volume: 999, weight: 3, stock: 999,
    colors: [existingColor, { code: 'EDIT-02', colorName: '白色', colorHex: '#FFFFFF', stock: 3 }]
  })
  assert.equal(updated.ok, true)
  assert.equal(updated.goods.stock, 8)
  assert.equal(updated.goods.colors[0].unitPrice, 19.99)
  assert.equal(updated.goods.colors[0].weight, 0.125)
  assert.equal(updated.goods.colors[1].unitPrice, 35)
  assert.equal('volume' in updated.goods.colors[1], false)
  const reduced = await call('update', created.goods.id, { ...value, colors: [updated.goods.colors[1]] })
  assert.equal(reduced.goods.stock, 3)
  const cleared = await call('update', created.goods.id, { ...value, colors: [{ ...reduced.goods.colors[0], stock: 0 }] })
  assert.equal(cleared.goods.stock, 0)
})

test('invalid numeric and carton input is rejected without changing stored data', async () => {
  const created = await call('create', input('VALIDATION'))
  const original = created.goods
  const invalidCases = [
    { unitPrice: -1 }, { unitPrice: 1.234 }, { unitPrice: Infinity }, { unitPrice: '12' },
    { unitPrice: Number.MAX_SAFE_INTEGER }, { cartonSize: -1 }, { cartonSize: '1*2' }, { cartonSize: NaN }, { weight: 0.00001 },
    { colors: [] }, { colors: [null] },
    ...[-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1].map((stock) => ({ colors: [{ ...original.colors[0], stock }] })),
    { colors: [{ ...original.colors[0], unitPrice: -1 }] },
    ...[-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, '12', null].map((capacity) => ({ capacity })),
    { colors: [{ ...original.colors[0], weight: 0.00001 }] },
    { colors: [{ ...original.colors[0], stock: Number.MAX_SAFE_INTEGER }, { ...original.colors[0], code: 'OVERFLOW', stock: 1 }] }
  ]
  for (const patch of invalidCases) {
    const result = await call('update', original.id, { ...input('VALIDATION'), ...patch })
    assert.equal(result.ok, false, `should reject ${JSON.stringify(patch)}`)
  }
  assert.deepEqual((await call('list')).find((item) => item.id === original.id), original)
})

test('forms and both goods views display carton sizes and readonly computed volumes', async () => {
  const result = await call('create', input('RENDER', { cartonSize: '75*44*74', capacity: 5, colors: [{ code: 'RENDER-01', colorName: '绿色', colorHex: '#28876C', stock: 12, unitPrice: 0.29, cartonSize: '1*1*0.002', volume: 999, weight: 0.125 }] }))
  const goods = result.goods
  const noop = () => {}
  const form = renderUi(createElement(GoodsForm, { goods, onClose: noop, onSaved: noop }))
  const stockInput = form.match(/<input[^>]*aria-label="货品库存"[^>]*>/)?.[0]
  assert.ok(stockInput)
  assert.match(stockInput, /readonly=""/i)
  assert.match(stockInput, /value="12"/)
  for (const label of ['单箱体积（m³）', '所需箱数']) {
    const volumeInput = form.match(new RegExp(`<input[^>]*aria-label="${label}"[^>]*>`))?.[0]
    assert.ok(volumeInput)
    assert.match(volumeInput, /readonly=""/i)
  }
  assert.match(form, /value="0.29"/)
  assert.match(form, /value="75\*44\*74"/)
  assert.doesNotMatch(form, /颜色箱规|颜色体积/)
  assert.match(form, /包装属性/)
  assert.match(form, /aria-label="所需箱数"[^>]*value="3"/)
  assert.match(form, /value="0.125"/)
  assert.equal(form.match(/step="0.0001"/g)?.length, 2)
  assert.match(form, /颜色编码/)
  assert.match(form, /aria-label="货品主图说明"/)
  assert.match(form, /aria-label="颜色缩略图说明"/)
  assert.doesNotMatch(form, /class="form-help"(?! role="status")|class="form-image-note"/)
  assert.doesNotMatch(form, /SKU|Sku|sku/)
  assert.match(form, /aria-label="货号说明"/)
  assert.equal(form.match(/<input[^>]*class="mono"[^>]*readOnly=""/g)?.length, 2, 'edit form should freeze article number and color code')
  const createForm = renderUi(createElement(GoodsForm, { goods: null, onClose: noop, onSaved: noop }))
  assert.match(createForm, /aria-label="货号说明"/)
  assert.equal(createForm.match(/value="0"/g)?.length, 5)
  assert.equal(createForm.match(/readOnly=""/g)?.length, 3, 'create form should have readonly stock and volume summaries')
  assert.ok(createForm.indexOf('>货号<') < createForm.indexOf('货品名称'), 'article number should be the first goods field')
  for (const View of [GoodsTable, GoodsGrid]) {
    const html = renderUi(createElement(View, { goods: [goods], onEdit: noop, onManageStock: noop, onDelete: noop }))
    assert.match(html, /单价（元）/)
    assert.match(html, /箱规（cm）/)
    assert.match(html, /单箱体积（m³）/)
    assert.match(html, /重量（g）/)
    assert.match(html, /19.99/)
    assert.match(html, />75\*44\*74</)
    assert.match(html, />0\.2442</)
    assert.match(html, /容量（个\/箱）/)
    assert.match(html, /所需箱数（箱）/)
    assert.match(html, />0\.125</)
    assert.match(html, />12</)
    assert.doesNotMatch(html, /SKU|Sku|sku/)
    if (View === GoodsGrid) {
      assert.match(html, /包装属性/)
      assert.doesNotMatch(html.match(/<li class="card-color"[\s\S]*?<\/li>/)?.[0] ?? '', /箱规|体积|容量|所需箱数/)
      assert.match(html, /<h3[^>]*>RENDER<\/h3>/)
      assert.ok(html.indexOf('>RENDER</h3>') < html.indexOf('class="card-meta"'))
      const disclosure = html.match(/<details\b[^>]*>/)?.[0]
      assert.ok(disclosure, 'card colors should use a native disclosure')
      assert.doesNotMatch(disclosure, /\bopen(?:\s|=|>)/, 'card colors should be collapsed by default')
      assert.match(html, /<summary[^>]*>/)
      assert.match(html, /RENDER-01/)
    } else {
      assert.ok(html.indexOf('>货号</th>') < html.indexOf('>货品名称</th>'))
      assert.doesNotMatch(html, /包装属性/)
      assert.match(html, /<td class="cell-article mono">RENDER<\/td>/)
    }
  }
})

test('stock management updates only color stock and validates input and ownership', async () => {
  const created = await call('create', input('STOCK', {
    colors: [
      { code: 'STOCK-01', colorName: '绿色', colorHex: '#28876C', stock: 1 },
      { code: 'STOCK-02', colorName: '黑色', colorHex: '#000000', stock: 2 }
    ]
  }))
  assert.equal(created.ok, true)
  const goods = created.goods
  const [first, second] = goods.colors
  const updated = await call('update-stock', goods.id, [{ id: second.id, stock: 40 }, { id: first.id, stock: 30 }])
  assert.equal(updated.ok, true)
  assert.equal(updated.goods.stock, 70)
  assert.equal(updated.goods.colors[0].stock, 30)
  assert.equal(updated.goods.colors[1].stock, 40)
  assert.equal(updated.goods.colors[0].unitPrice, first.unitPrice)
  assert.equal(updated.goods.name, goods.name)
  assert.ok(Date.parse(updated.goods.updatedAt) >= Date.parse(goods.updatedAt))

  const missingColor = await call('update-stock', goods.id, [{ id: first.id, stock: 1 }])
  assert.equal(missingColor.ok, false)
  const foreignGoods = await call('create', input('STOCK-OTHER'))
  const foreignColor = await call('update-stock', goods.id, [
    { id: first.id, stock: 1 }, { id: foreignGoods.goods.colors[0].id, stock: 1 }
  ])
  assert.equal(foreignColor.ok, false)
  assert.match(foreignColor.message, /颜色不存在或不属于当前货品/)
  const missingGoods = await call('update-stock', 999999, [{ id: first.id, stock: 1 }])
  assert.equal(missingGoods.ok, false)
  for (const stocks of [
    null, [], [{ id: first.id, stock: -1 }], [{ id: first.id, stock: 1.5 }],
    [{ id: first.id, stock: '3' }], [{ id: first.id, stock: 1 }, { id: first.id, stock: 2 }]
  ]) {
    const result = await call('update-stock', goods.id, stocks)
    assert.equal(result.ok, false, `should reject ${JSON.stringify(stocks)}`)
  }
  const unchanged = (await call('list')).find((item) => item.id === goods.id)
  assert.equal(unchanged.stock, 70)

  const noop = () => {}
  const html = renderUi(createElement(GoodsStockDialog, { goods: updated.goods, onClose: noop, onSaved: noop }))
  assert.match(html, /库存管理/)
  assert.match(html, /STOCK/)
  assert.match(html, /绿色 库存/)
  assert.match(html, /value="30"/)
  assert.match(html, /总库存/)

  await call('remove', goods.id)
  await call('remove', foreignGoods.goods.id)
})

test('saving unchanged stock leaves the goods untouched and records no undo step', async () => {
  const created = await call('create', input('STOCK-NOOP', {
    colors: [{ code: 'STOCK-NOOP-01', colorName: '绿色', colorHex: '#28876C', stock: 5 }]
  }))
  const goods = created.goods
  const colorId = goods.colors[0].id

  const changed = await call('update-stock', goods.id, [{ id: colorId, stock: 9 }])
  assert.equal(changed.ok, true)
  const unchanged = await call('update-stock', goods.id, [{ id: colorId, stock: 9 }])
  assert.equal(unchanged.ok, true)
  assert.equal(unchanged.goods.updatedAt, changed.goods.updatedAt)

  // 空保存不占撤销步骤：第一次撤销就回到真正的上一次修改
  const undone = await call('undo')
  assert.equal(undone.ok, true)
  assert.equal((await call('list')).find((item) => item.id === goods.id).stock, 5)
  await call('remove', goods.id)
})

test('updates that omit goods-level attributes keep the stored values', async () => {
  const value = input('PARTIAL', { name: '保留名称' })
  const created = await call('create', value)
  const goods = created.goods
  const { name, unitPrice, weight, ...omitted } = value

  const updated = await call('update', goods.id, { ...omitted, colors: goods.colors })
  assert.equal(updated.ok, true, JSON.stringify(updated))
  assert.equal(updated.goods.name, '保留名称')
  assert.equal(updated.goods.unitPrice, goods.unitPrice)
  assert.equal(updated.goods.weight, goods.weight)
  assert.equal(updated.goods.cartonSize, goods.cartonSize)
  assert.equal(updated.goods.capacity, goods.capacity)

  // 显式清空仍然生效
  const cleared = await call('update', goods.id, { ...value, name: '' })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.goods.name, '')
  await call('remove', goods.id)
})

test('undo restores deleted goods with images and reverts stock updates', async () => {
  const value = input('UNDO', {
    image: uploadImage(),
    colors: [
      { code: 'UNDO-01', colorName: '绿色', colorHex: '#28876C', stock: 5, image: uploadImage() },
      { code: 'UNDO-02', colorName: '黑色', colorHex: '#000000', stock: 7 }
    ]
  })
  const created = await call('create', value)
  const goods = created.goods
  const mainImage = imageFilePath(goods.imageUrl)
  const colorImage = imageFilePath(goods.colors[0].imageUrl)

  const stocks = goods.colors.map((color) => ({ id: color.id, stock: color.stock + 10 }))
  const updated = await call('update-stock', goods.id, stocks)
  assert.equal(updated.ok, true)
  assert.equal(updated.goods.stock, 32)
  const undoneStock = await call('undo')
  assert.equal(undoneStock.ok, true)
  assert.match(undoneStock.summary, /库存/)
  const reverted = (await call('list')).find((item) => item.id === goods.id)
  assert.equal(reverted.stock, 12)

  const beforeDelete = (await call('list')).find((item) => item.id === goods.id)
  await call('remove', goods.id)
  await assert.rejects(access(mainImage))
  await assert.rejects(access(colorImage))
  assert.ok(!(await call('list')).some((item) => item.id === goods.id))
  const undoneDelete = await call('undo')
  assert.equal(undoneDelete.ok, true)
  assert.match(undoneDelete.summary, /UNDO/)
  const restored = (await call('list')).find((item) => item.id === goods.id)
  assert.deepEqual(restored, beforeDelete)
  assert.deepEqual(restored.colors.map((color) => color.id), goods.colors.map((color) => color.id))
  await access(mainImage)
  await access(colorImage)

  await call('remove', goods.id)
  await call('create', input('UNDO'))
  const conflicted = await call('undo')
  assert.equal(conflicted.ok, false)
  assert.match(conflicted.message, /货号已被使用/)
  const duplicate = (await call('list')).find((item) => item.articleNumber === 'UNDO')
  await call('remove', duplicate.id)
  await call('undo')
})

test('undo rejects stock changes after colors were edited', async () => {
  const created = await call('create', input('UNDO-STOCK', {
    colors: [{ code: 'UNDO-STOCK-01', colorName: '绿色', colorHex: '#28876C', stock: 3 }]
  }))
  const goods = created.goods
  await call('update-stock', goods.id, [{ id: goods.colors[0].id, stock: 9 }])
  const edited = await call('update', goods.id, input('UNDO-STOCK', {
    colors: [{ code: 'UNDO-STOCK-01', colorName: '绿色', colorHex: '#28876C', stock: 9 }]
  }))
  assert.equal(edited.ok, true)
  assert.notEqual(edited.goods.colors[0].id, goods.colors[0].id)
  const stale = await call('undo')
  assert.equal(stale.ok, false)
  assert.match(stale.message, /颜色已被编辑/)
  assert.equal((await call('list')).find((item) => item.id === goods.id).stock, 9)
  await call('remove', goods.id)
})

test('stock undo rejects later edits, imports and added colors without changing newer data', async () => {
  const { importGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  for (const change of ['edit', 'import', 'new-color']) {
    const articleNumber = `UNDO-STALE-${change}`
    const original = (await call('create', input(articleNumber, { colors: [
      { code: `${articleNumber}-A`, colorName: '红色', colorHex: '#FF0000', stock: 10 },
      { code: `${articleNumber}-B`, colorName: '蓝色', colorHex: '#0000FF', stock: 5 }
    ] }))).goods
    try {
      const changed = await call('update-stock', original.id, original.colors.map((color) => ({ id: color.id, stock: color.stock + 10 })))
      assert.equal(changed.ok, true)
      const colors = changed.goods.colors.map((color, index) => ({ ...color, stock: index === 1 && change !== 'new-color' ? 30 : color.stock }))
      if (change === 'edit') {
        assert.equal((await call('update', original.id, input(articleNumber, { colors }))).ok, true)
      } else {
        if (change === 'new-color') colors.push({ code: `${articleNumber}-C`, colorName: '白色', colorHex: '#FFFFFF', stock: 1 })
        await importGoodsBatch([input(articleNumber, { colors: colors.map(({ id, ...color }) => color) })])
      }
      const beforeUndo = (await call('list')).find((goods) => goods.id === original.id)
      assert.equal(beforeUndo.colors[0].id, original.colors[0].id)
      const result = await call('undo')
      assert.equal(result.ok, false, change)
      assert.match(result.message, /库存已发生变化|颜色已被编辑/)
      assert.deepEqual((await call('list')).find((goods) => goods.id === original.id), beforeUndo, 'reject the entire undo without reverting unaffected colors')
    } finally { await call('remove', original.id) }
  }
})

test('consecutive stock undos work after unrelated imports and no-op reimports', async () => {
  const { importGoodsBatch } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const original = (await call('create', input('UNDO-CHAIN', { colors: [
    { code: 'UNDO-CHAIN-A', colorName: '红色', colorHex: '#FF0000', stock: 10 }
  ] }))).goods
  const other = (await call('create', input('UNDO-UNRELATED'))).goods
  try {
    for (const stock of [20, 30]) {
      assert.equal((await call('update-stock', original.id, [{ id: original.colors[0].id, stock }])).ok, true)
    }
    await importGoodsBatch([input('UNDO-UNRELATED', { colors: [{ code: other.colors[0].code, colorName: '绿色', colorHex: '#28876C', stock: 50 }] })])
    await importGoodsBatch([input('UNDO-CHAIN', { colors: [{ code: 'UNDO-CHAIN-A', colorName: '红色', colorHex: '#FF0000', stock: 30 }] })])
    for (const stock of [20, 10]) {
      assert.equal((await call('undo')).ok, true)
      assert.equal((await call('list')).find((goods) => goods.id === original.id).stock, stock)
    }
    assert.equal((await call('list')).find((goods) => goods.id === other.id).stock, 50)
  } finally {
    await call('remove', original.id)
    await call('remove', other.id)
  }
})

test('names are optional and article numbers and color codes freeze after creation', async () => {
  const created = await call('create', input('IMMUTABLE', {
    name: '  ',
    colors: [{ code: 'IMMUTABLE-001', colorName: '', colorHex: '#28876C' }]
  }))
  assert.equal(created.ok, true)
  assert.equal(created.goods.name, '')
  assert.equal(created.goods.colors[0].colorName, '')

  const changedArticle = await call('update', created.goods.id, input('IMMUTABLE-NEW', {
    colors: created.goods.colors
  }))
  assert.equal(changedArticle.ok, false)
  assert.match(changedArticle.message, /货号创建后不可修改/)

  const changedCode = await call('update', created.goods.id, input('IMMUTABLE', {
    colors: [{ ...created.goods.colors[0], code: 'IMMUTABLE-002' }]
  }))
  assert.equal(changedCode.ok, false)
  assert.match(changedCode.message, /颜色编码创建后不可修改/)

  const kept = await call('update', created.goods.id, input('IMMUTABLE', {
    name: '命名货品',
    colors: [
      { ...created.goods.colors[0], colorName: '绿色', stock: 4 },
      { code: 'IMMUTABLE-CUSTOM', colorName: '新增花色', colorHex: '#000000' }
    ]
  }))
  assert.equal(kept.ok, true)
  assert.equal(kept.goods.name, '命名货品')
  assert.equal(kept.goods.colors[0].colorName, '绿色')
  assert.equal(kept.goods.colors[0].code, 'IMMUTABLE-001')
  assert.equal(kept.goods.colors[1].code, 'IMMUTABLE-CUSTOM')
  await call('remove', created.goods.id)
})


test('version 10 packaging migration converts cubic meters once and removes color packaging only', async () => {
  const database = new DatabaseSync(':memory:')
  try {
    database.exec('PRAGMA foreign_keys = ON')
    const files = ['001-create-app-metadata', '002-create-products', '003-add-product-attributes', '004-rename-goods', '005-rename-colors', '006-add-color-images', '007-add-color-hex-source', '008-add-color-name-source', '009-round-measurements', '010-add-carton-sizes']
    database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)')
    for (const [index, file] of files.entries()) {
      const { up } = await import('@ims/local-service/migrations/' + file)
      up(database)
      database.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(index + 1, file, '')
    }
    database.exec(`INSERT INTO goods (id, name, article_number, created_at, updated_at, carton_size, volume, weight)
      VALUES (1, '包装箱', 'PACKAGING-MIGRATION', '', '', '75*44*74', 244200, 300);
      INSERT INTO goods_colors (goods_id, code, color_name, color_hex, sort_order, stock, carton_size, volume, weight)
      VALUES (1, 'PACKAGING-MIGRATION-A', '红色', '#FF0000', 0, 13, '10*20*30', 6000, 12);`)
    const color = database.prepare('SELECT * FROM goods_colors').get()
    assert.equal(runMigrations(database), 14)
    assert.equal(runMigrations(database), 14)
    const goods = database.prepare('SELECT * FROM goods').get()
    assert.equal(goods.volume, 0.2442)
    assert.equal(goods.capacity, 0)
    assert.equal(goods.carton_size, '75*44*74')
    assert.equal(goods.weight, 300)
    assert.deepEqual({ ...database.prepare('SELECT * FROM goods_colors').get() }, withoutPackaging(color))
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { database.close() }
})

test('carton counts use total goods stock, round up, handle unset capacity and follow stock undo', async () => {
  const { cartonsForStock } = await import('@ims/contracts')
  const { exportValue } = await import('@ims/contracts')
  for (const [stock, capacity, count] of [[0, 0, null], [12, 0, null], [0, 12, 0], [24, 12, 2], [25, 12, 3], [1, 12, 1], [Number.MAX_SAFE_INTEGER, 2, 4503599627370496]]) {
    assert.equal(cartonsForStock(stock, capacity), count)
  }
  const created = await call('create', input('CARTON-COUNT', { capacity: 12, colors: [
    { code: 'CARTON-COUNT-A', colorName: '', colorHex: '#000000', stock: 6 },
    { code: 'CARTON-COUNT-B', colorName: '', colorHex: '#FFFFFF', stock: 7 }
  ] }))
  assert.equal(exportValue(created.goods, undefined, 'cartonCount'), 2)
  const updated = await call('update-stock', created.goods.id, created.goods.colors.map((color) => ({ id: color.id, stock: 12 })))
  assert.equal(exportValue(updated.goods, undefined, 'cartonCount'), 2)
  const over = await call('update-stock', created.goods.id, updated.goods.colors.map((color, i) => ({ id: color.id, stock: i ? 13 : 12 })))
  assert.equal(exportValue(over.goods, undefined, 'cartonCount'), 3)
  await call('undo')
  assert.equal(exportValue((await call('list')).find((goods) => goods.id === created.goods.id), undefined, 'cartonCount'), 2)
  await call('remove', created.goods.id)
})

test('catalog sorting orders goods by article number, stock, unit price and update time', async () => {
  const database = databaseModule.getDatabase()
  const samples = [
    { articleNumber: 'SORT-A', unitPrice: 30, stock: 5, updatedAt: '2026-03-01T10:00:00.000Z' },
    { articleNumber: 'SORT-B', unitPrice: 10, stock: 20, updatedAt: '2026-01-01T10:00:00.000Z' },
    { articleNumber: 'SORT-C', unitPrice: 20, stock: 10, updatedAt: '2026-02-01T10:00:00.000Z' }
  ]
  for (const sample of samples) {
    await call('create', input(sample.articleNumber, {
      name: '排序样品',
      unitPrice: sample.unitPrice,
      colors: [{ code: `${sample.articleNumber}-01`, colorName: '绿色', colorHex: '#28876C', stock: sample.stock }]
    }))
    database.prepare('UPDATE goods SET updated_at = ? WHERE article_number = ?').run(sample.updatedAt, sample.articleNumber)
  }
  const page = (sort) => call('list-page', { page: 1, pageSize: 10, keyword: 'SORT-', sort })
  const numbers = (result) => result.items.map((goods) => goods.articleNumber)
  assert.deepEqual(numbers(await page({ field: 'articleNumber', order: 'asc' })), ['SORT-A', 'SORT-B', 'SORT-C'])
  assert.deepEqual(numbers(await page({ field: 'articleNumber', order: 'desc' })), ['SORT-C', 'SORT-B', 'SORT-A'])
  assert.deepEqual(numbers(await page({ field: 'stock', order: 'asc' })), ['SORT-A', 'SORT-C', 'SORT-B'])
  assert.deepEqual(numbers(await page({ field: 'stock', order: 'desc' })), ['SORT-B', 'SORT-C', 'SORT-A'])
  assert.deepEqual(numbers(await page({ field: 'unitPrice', order: 'asc' })), ['SORT-B', 'SORT-C', 'SORT-A'])
  assert.deepEqual(numbers(await page({ field: 'unitPrice', order: 'desc' })), ['SORT-A', 'SORT-C', 'SORT-B'])
  assert.deepEqual(numbers(await page({ field: 'updatedAt', order: 'asc' })), ['SORT-B', 'SORT-C', 'SORT-A'])
  assert.deepEqual(numbers(await page({ field: 'updatedAt', order: 'desc' })), ['SORT-A', 'SORT-C', 'SORT-B'])
  // An unknown field or order falls back to the default newest-first order.
  assert.deepEqual(numbers(await page({ field: 'name', order: 'asc' })), ['SORT-A', 'SORT-C', 'SORT-B'])
  assert.deepEqual(numbers(await page({ field: 'stock', order: 'sideways' })), ['SORT-A', 'SORT-C', 'SORT-B'])
  // Inherited object names must not reach the SQL either.
  assert.deepEqual(numbers(await page({ field: 'toString', order: 'asc' })), ['SORT-A', 'SORT-C', 'SORT-B'])
  // Sorting spans the whole catalog, so pages keep the requested order.
  const first = await call('list-page', { page: 1, pageSize: 2, keyword: 'SORT-', sort: { field: 'articleNumber', order: 'asc' } })
  const second = await call('list-page', { page: 2, pageSize: 2, keyword: 'SORT-', sort: { field: 'articleNumber', order: 'asc' } })
  assert.equal(first.total, 3)
  assert.deepEqual(numbers(first), ['SORT-A', 'SORT-B'])
  assert.deepEqual(numbers(second), ['SORT-C'])
  for (const sample of samples) {
    await call('remove', database.prepare('SELECT id FROM goods WHERE article_number = ?').get(sample.articleNumber).id)
  }
})
