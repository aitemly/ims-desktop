import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { after, before, test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createNetServer } from 'node:net'
import { createServer } from 'vite'
import zlib from 'node:zlib'
import ExcelJS from 'exceljs'
import { IMPORT_WRITABLE_FIELDS } from '@ims/contracts'
import { registerSharedContract } from './helpers/remote-goods-contract.mjs'
import { createTestLocalMigrationPort } from './helpers/test-migration-port.mjs'

const serviceDirectory = resolve(fileURLToPath(new URL('../..', import.meta.url)), 'ims-service')
const binary = join(serviceDirectory, 'target/debug/ims-service')
const container = process.env.IMS_POSTGRES_CONTAINER ?? 'ims-infra-postgres'
const databaseName = `ims_contract_${process.pid}_${Date.now()}`
const postgresUrl = `postgres://ims:ims-local-dev@127.0.0.1:55432/${databaseName}`
const initialUsername = 'contract-admin'
const initialPassword = 'contract-' + 'value-12345'
const baseEnv = {
  APP_NAME: 'IMS Contract Test',
  APP_ENV: 'local',
  APP_DEBUG: 'false',
  APP_KEY: `base64:${randomBytes(32).toString('base64')}`,
  DATABASE_URL: postgresUrl,
  IMS_INITIAL_USERNAME: initialUsername,
  IMS_INITIAL_PASSWORD: initialPassword,
  FILESYSTEM_DISK: 'local'
}

let temporaryDirectory
let port
let serverProcess
let serverLogs = ''
let viteServer
let RemoteHttpClient
let RemoteGoodsDataAccess
let RemoteImageResolver
let MigrationService
let access
let client
let createRemoteImportTransfer
let importTemplateWorkbook

function runDocker(args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

async function freePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolvePromise(address.port))
    })
  })
}

async function waitForService(url) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`${url}/up`)
      if (response.ok) return
    } catch {
      // The process may still be starting.
    }
    await new Promise((done) => setTimeout(done, 100))
  }
  throw new Error(`Remote service did not start:\n${serverLogs}`)
}

before(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), 'ims-remote-contract-'))
  execFileSync('cargo', ['build'], { cwd: serviceDirectory, stdio: 'pipe' })
  runDocker(['exec', container, 'createdb', '-U', 'ims', databaseName])

  const commandEnv = { ...process.env, ...baseEnv }
  execFileSync(binary, ['migrate', '--force'], { cwd: temporaryDirectory, env: commandEnv, stdio: 'pipe' })
  execFileSync(binary, ['ims:user:create'], { cwd: temporaryDirectory, env: commandEnv, stdio: 'pipe' })

  port = await freePort()
  const serverUrl = `http://127.0.0.1:${port}`
  const serverEnv = { ...commandEnv, APP_URL: serverUrl, SERVER_PORT: String(port), SERVER_HOST: '127.0.0.1' }
  serverProcess = spawn(binary, [], { cwd: temporaryDirectory, env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  const collect = (chunk) => {
    serverLogs = (serverLogs + chunk.toString()).slice(-20000)
  }
  serverProcess.stdout.on('data', collect)
  serverProcess.stderr.on('data', collect)
  await waitForService(serverUrl)

  const login = await fetch(`${serverUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: initialUsername, password: initialPassword })
  })
  assert.equal(login.status, 200, await login.clone().text())
  const loginBody = await login.json()
  const token = loginBody.value.token

  globalThis.__imsRealContract = { directory: temporaryDirectory, fetch: globalThis.fetch }
  viteServer = await createServer({
    root: resolve(fileURLToPath(new URL('..', import.meta.url))),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'real-remote-contract-electron',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0real-remote-contract-electron' : null },
      load(id) {
        if (id !== '\0real-remote-contract-electron') return null
        return `
          export const app = { getPath: () => globalThis.__imsRealContract.directory };
          export const ipcMain = { handle: () => {} };
          export const net = { fetch: (...args) => globalThis.__imsRealContract.fetch(...args) };
          export const safeStorage = {};
          export const BrowserWindow = { getAllWindows: () => [] };
          export const protocol = { handle: () => {} };
        `
      }
    }]
  })
  ;({ RemoteHttpClient } = await viteServer.ssrLoadModule('/src/main/remote/client.ts'))
  ;({ RemoteGoodsDataAccess } = await viteServer.ssrLoadModule('/packages/adapter/src/remote-goods.ts'))
  ;({ createRemoteImportTransfer } = await viteServer.ssrLoadModule('/packages/adapter/src/remote-import.ts'))
  ;({ importTemplateWorkbook } = await viteServer.ssrLoadModule('/packages/excel-import/src/index.ts'))
  ;({ RemoteImageResolver } = await viteServer.ssrLoadModule('/src/main/remote/image-resolver.ts'))
  ;({ MigrationService } = await viteServer.ssrLoadModule('/src/main/migration/service.ts'))
  client = new RemoteHttpClient({
    serviceUrl: serverUrl,
    session: { getAccessToken: () => token, clear: async () => {} },
    fetch: globalThis.fetch
  })
  globalThis.__imsRealContract.client = client
  globalThis.__imsRealContract.serverUrl = serverUrl
  globalThis.__imsRealContract.token = token
  access = new RemoteGoodsDataAccess(client)
})

after(async () => {
  await viteServer?.close()
  delete globalThis.__imsRealContract
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill('SIGTERM')
    await Promise.race([
      new Promise((done) => serverProcess.once('exit', done)),
      new Promise((done) => setTimeout(done, 5000))
    ])
    if (serverProcess.exitCode === null) serverProcess.kill('SIGKILL')
  }
  try {
    runDocker(['exec', container, 'dropdb', '-U', 'ims', '--if-exists', databaseName])
  } finally {
    if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true })
  }
})

function resetRemoteData() {
  runDocker([
    'exec', container, 'psql', '-U', 'ims', '-d', databaseName, '-v', 'ON_ERROR_STOP=1',
    '-c', 'TRUNCATE goods_undo_images, goods_undo_entries, import_preview_images, import_previews, export_preview_images, export_previews, migration_images, migration_chunks, migration_batches, goods_colors, goods, image_objects RESTART IDENTITY CASCADE'
  ])
}

registerSharedContract('Real ims-service RemoteGoodsDataAccess', async () => {
  resetRemoteData()
  return new RemoteGoodsDataAccess(globalThis.__imsRealContract.client)
}, { source: 'remote', supportsUndo: true })

test('real service handles two-adapter optimistic conflicts and real image upload/read', async () => {
  resetRemoteData()
  const url = globalThis.__imsRealContract.serverUrl
  const token = globalThis.__imsRealContract.token
  const first = new RemoteGoodsDataAccess(globalThis.__imsRealContract.client)
  const second = new RemoteGoodsDataAccess(globalThis.__imsRealContract.client)
  const context = { source: 'remote', generation: 0, undoContextId: '11111111-1111-4111-8111-111111111111' }
  const input = {
    articleNumber: 'REAL-1',
    name: 'Real goods',
    image: { kind: 'replace', extension: 'png', data: makePng(2, 2) },
    unitPrice: 19.9,
    cartonSize: '10*20*30',
    capacity: 10,
    weight: 0.25,
    colors: [{ code: 'REAL-1-A', colorName: 'Red', colorHex: '#ff0000', stock: 4, unitPrice: 19.9, weight: 0.25 }]
  }

  const created = await first.create(context, input)
  assert.equal(created.ok, true, created.message)
  assert.equal(created.goods.imageUrl.startsWith('ims-image://remote/'), true)
  assert.equal(created.goods.version, '1')

  const imageId = created.goods.imageUrl.slice('ims-image://remote/'.length)
  const imageDownload = await fetch(`${url}/api/v1/images/${imageId}`, { headers: { authorization: `Bearer ${token}` } })
  assert.equal(imageDownload.status, 200)
  assert.equal(imageDownload.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await imageDownload.arrayBuffer()), input.image.data)

  const both = await Promise.all([first.listPage(context, { page: 1, pageSize: 10 }), second.listPage(context, { page: 1, pageSize: 10 })])
  assert.equal(both[0].items.length, 1)
  const firstUpdate = await first.update(context, created.goods.id, { ...input, image: { kind: 'keep' }, name: 'First' })
  assert.equal(firstUpdate.ok, true)
  const staleUpdate = await second.update(context, created.goods.id, { ...input, image: { kind: 'keep' }, name: 'Second' })
  assert.equal(staleUpdate.ok, false)

  const page = await first.listPage(context, { page: 1, pageSize: 10 })
  assert.equal(page.items[0].name, 'First')
})

test('RemoteImageResolver reads private images with session auth and rejects stale or missing sessions', async () => {
  resetRemoteData()
  const url = globalThis.__imsRealContract.serverUrl
  const token = globalThis.__imsRealContract.token
  const client = new RemoteHttpClient({
    serviceUrl: url,
    session: { getAccessToken: () => token, clear: async () => {} },
    fetch: globalThis.fetch
  })
  const adapter = new RemoteGoodsDataAccess(client)
  const context = { source: 'remote', generation: 4, undoContextId: '11111111-1111-4111-8111-111111111111' }
  const bytes = makePng(3, 2)
  const created = await adapter.create(context, {
    articleNumber: 'IMG-PROTO',
    name: 'Image protocol goods',
    image: { kind: 'replace', extension: 'png', data: bytes },
    unitPrice: 8,
    cartonSize: '',
    capacity: 4,
    weight: 0.1,
    colors: [{ code: 'IMG-PROTO-A', colorName: '', colorHex: '#00FF00', stock: 1, unitPrice: 8, weight: 0.1 }]
  })
  assert.equal(created.ok, true, created.message)
  const imageId = created.goods.imageUrl.slice('ims-image://remote/'.length)

  let activeContext = { origin: url, token, generation: 4 }
  const resolver = new RemoteImageResolver({
    getContext: () => activeContext,
    fetch: globalThis.fetch
  })
  const response = await resolver.load(imageId)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)

  // 退出/切走后拒绝读取，不回退本地；generation 改变后旧世代上下文也不可用
  activeContext = { ...activeContext, generation: 5 }
  assert.equal((await resolver.load(imageId)).status, 200)
  activeContext = null
  assert.equal((await resolver.load(imageId)).status, 401)
  activeContext = { origin: url, token: 'invalid-' + token.slice(0, 20), generation: 6 }
  assert.equal((await resolver.load(imageId)).status, 401)
  resolver.dispose()
})

function makePng(width, height) {
  const rowLength = width * 3 + 1
  const raw = Buffer.alloc(rowLength * height, 0)
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const offset = row * rowLength + 1 + col * 3
      raw[offset] = 255
      raw[offset + 1] = 128
      raw[offset + 2] = 0
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(pngCrc32(Buffer.concat([typeBytes, data])))
  return Buffer.concat([length, typeBytes, data, crc])
}

function pngCrc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
  }
  return (crc ^ 0xffffffff) >>> 0
}

test('real service completes first migration end-to-end with image mapping, verification, and non-empty protection', async () => {
  resetRemoteData()
  const url = globalThis.__imsRealContract.serverUrl
  const token = globalThis.__imsRealContract.token
  const httpClient = new RemoteHttpClient({
    serviceUrl: url,
    session: { getAccessToken: () => token, clear: async () => {} },
    fetch: globalThis.fetch
  })

  const mainPng = makePng(6, 4)
  // 第二张颜色图不同像素，另一处引用同一主图文件路径（内容去重为 2 张图片）
  const colorPng = makePng(5, 4)
  const sharedFile = '11111111-1111-4111-8111-111111111111.png'
  const colorFile = '22222222-2222-4222-8222-222222222222.png'
  const files = new Map([
    [sharedFile, { bytes: mainPng, contentType: 'image/png' }],
    [colorFile, { bytes: colorPng, contentType: 'image/png' }]
  ])
  const localSnapshot = [
    {
      id: 1, articleNumber: 'MIG-REAL-1', name: '迁移货品一',
      imageUrl: `ims-image://local/${sharedFile}`,
      unitPrice: 25.5, cartonSize: '10*20*30', volume: 0.006, capacity: 12, weight: 1.25, stock: 30,
      createdAt: '2026-12-20T08:00:00.000Z', updatedAt: '2026-12-21T10:00:00.000Z',
      colors: [
        { id: 11, code: 'MIG-REAL-1-R', colorName: '正红', colorNameSource: 'input', colorHex: '#CC1122', colorHexSource: 'picker', imageUrl: `ims-image://local/${colorFile}`, stock: 10, unitPrice: 25.5, weight: 0.2 },
        { id: 12, code: 'MIG-REAL-1-B', colorName: '深蓝', colorNameSource: 'input', colorHex: '#112233', colorHexSource: 'input', imageUrl: null, stock: 20, unitPrice: 26, weight: 0.21 }
      ]
    },
    {
      id: 2, articleNumber: 'MIG-REAL-2', name: '迁移货品二',
      imageUrl: `ims-image://local/${sharedFile}`,
      unitPrice: 8, cartonSize: '', volume: 0.02, capacity: 0, weight: 0.5, stock: 5,
      createdAt: '2026-12-19T08:00:00.000Z', updatedAt: '2026-12-19T08:00:00.000Z',
      colors: [
        { id: 21, code: 'MIG-REAL-2-G', colorName: '绿', colorNameSource: 'auto', colorHex: '#33AA55', colorHexSource: 'auto', imageUrl: `ims-image://local/${sharedFile}`, stock: 5, unitPrice: 8, weight: 0.5 }
      ]
    }
  ]
  const snapshotCopy = JSON.stringify(localSnapshot)
  const stagingRoot = join(temporaryDirectory, 'real-migration-staging')
  let metadataPointer = null
  const service = new MigrationService({
    local: createTestLocalMigrationPort({
      goods: () => localSnapshot,
      readImageSync: (imageUrl) => files.get(imageUrl.slice('ims-image://local/'.length)) ?? null,
      stagingRootDir: stagingRoot,
      sourceInstanceId: 'aaaaaaaa-1111-4222-8333-444444444444',
      pointerStore: { load: () => metadataPointer, save: (value) => { metadataPointer = value } }
    }),
    getActiveSource: () => 'local',
    getRemoteClient: async () => httpClient,
    getTargetKey: () => url
  })

  const pre = await service.precheck()
  assert.equal(pre.ok, true, pre.message)
  assert.equal(pre.value.targetEmpty, true)

  const started = await service.start()
  assert.equal(started.ok, true, JSON.stringify(started))
  assert.equal(started.value.phase, 'completed')
  assert.deepEqual(started.value.result, { goodsCount: 2, colorCount: 3, imageCount: 2 })
  assert.equal(metadataPointer, null)
  assert.equal(await service.switchBlockReason(), null)
  assert.equal(JSON.stringify(localSnapshot), snapshotCopy, 'local snapshot input objects unchanged')

  // 查询真实远端目录核对字段、来源与图片可读性
  const list = await httpClient.request({ method: 'GET', path: '/api/v1/goods', query: { page: 1, pageSize: 10 } })
  assert.equal(list.ok, true)
  assert.equal(list.value.total, 2)
  assert.equal(list.value.overview.total, 2)
  const items = list.value.items
  const g1 = items.find((item) => item.articleNumber === 'MIG-REAL-1')
  const g2 = items.find((item) => item.articleNumber === 'MIG-REAL-2')
  assert.equal(g1.name, '迁移货品一')
  assert.equal(g1.unitPrice, '25.5')
  assert.equal(g1.cartonSize, '10*20*30')
  assert.equal(g1.colors[0].colorNameSource, 'input')
  assert.equal(g1.colors[0].colorHexSource, 'picker')
  assert.equal(g1.colors[0].colorHex, '#CC1122')
  assert.equal(g1.colors[0].stock, 10)
  assert.equal(g2.volume, '0.02')

  const imageUrl = g1.image.url
  const imageId = imageUrl.split('/').pop()
  const download = await fetch(`${url}${imageUrl}`, { headers: { authorization: `Bearer ${token}` } })
  assert.equal(download.status, 200)
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), mainPng)

  // 协议解析器在远端活动上下文下能读取迁移后的图片 URL
  const resolver = new RemoteImageResolver({ getContext: () => ({ origin: url, token, generation: 1 }), fetch: globalThis.fetch })
  const protocolResponse = await resolver.load(imageId)
  assert.equal(protocolResponse.status, 200)
  assert.deepEqual(Buffer.from(await protocolResponse.arrayBuffer()), mainPng)
  resolver.dispose()

  // AC-05：目标已有业务数据后再次预检查与迁移均被拒绝，不覆盖不合并
  const afterPre = await service.precheck()
  assert.equal(afterPre.ok, true)
  assert.equal(afterPre.value.targetEmpty, false)
  const again = await service.start()
  assert.equal(again.ok, false)
  assert.equal(again.code, 'MIGRATION_TARGET_NOT_EMPTY')
  const finalList = await httpClient.request({ method: 'GET', path: '/api/v1/goods', query: { page: 1, pageSize: 10 } })
  assert.equal(finalList.value.total, 2)
})


function makeImportContext() {
  return { source: 'remote', generation: 0, undoContextId: '33333333-3333-4333-8333-333333333333' }
}

async function makeImportWorkbook(rows, imageBuffer = null) {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('货品数据')
  sheet.getRow(1).values = IMPORT_WRITABLE_FIELDS.map((field) => field.label)
  for (const values of rows) {
    sheet.addRow(IMPORT_WRITABLE_FIELDS.map((field) => values[field.key] ?? null))
  }
  if (imageBuffer) {
    const imageId = workbook.addImage({ buffer: imageBuffer, extension: 'png' })
    const imageColumn = IMPORT_WRITABLE_FIELDS.findIndex((field) => field.key === 'imageUrl')
    sheet.addImage(imageId, { tl: { col: imageColumn, row: 1 }, ext: { width: 32, height: 32 } })
  }
  return new Uint8Array(await workbook.xlsx.writeBuffer())
}

function fakeImportInspector() {
  return {
    async inspect() { return { thumbnail: 'data:image/png;base64,iVBORw0KGgo=', hex: '#FF8000' } },
    close() {}
  }
}

test('real service remote undo restores stock and deletion through RemoteGoodsDataAccess', async () => {
  resetRemoteData()
  const adapter = new RemoteGoodsDataAccess(client)
  const ctx = makeImportContext()
  const created = await adapter.create(ctx, {
    articleNumber: 'REAL-UNDO-1', name: 'Undo target', unitPrice: 10, cartonSize: '', capacity: 0, weight: 1,
    image: { kind: 'keep' }, colors: [{ code: 'REAL-UNDO-C1', colorName: '黑', colorHex: '#000000', stock: 3 }]
  })
  assert.equal(created.ok, true)
  const colorId = created.goods.colors[0].id
  await adapter.updateStock(ctx, created.goods.id, [{ id: colorId, stock: 11 }])
  assert.equal((await adapter.undo(ctx)).ok, true)
  assert.equal((await adapter.list(ctx)).find((item) => item.id === created.goods.id).stock, 3)
  assert.equal((await adapter.undo(ctx)).ok, false)
  await adapter.remove(ctx, created.goods.id)
  assert.equal((await adapter.undo(ctx)).ok, true)
  assert.equal((await adapter.list(ctx)).some((item) => item.id === created.goods.id), true)
})

test('real service remote Excel import previews and confirms images atomically and enforces baseline and single use', async () => {
  resetRemoteData()
  const template = await importTemplateWorkbook()
  assert.ok(template.byteLength > 1000, 'shared package generates valid template without local RPC')
  const adapter = new RemoteGoodsDataAccess(client)
  const transfer = createRemoteImportTransfer({
    remoteService: {
      async getState() { return { status: 'authenticated' } },
      getSessionContextKey: () => 'real-import-session',
      authenticatedClient: () => client
    },
    inspectorFactory: fakeImportInspector
  })

  const initial = await adapter.create(makeImportContext(), {
    articleNumber: 'EXCEL-EXIST', name: 'Before import', unitPrice: 12, cartonSize: '10*20*30', capacity: 5, weight: 1,
    image: { kind: 'keep' }, colors: [{ code: 'EXCEL-KEEP', colorName: '红', colorHex: '#AA0000', stock: 7 }]
  })
  assert.equal(initial.ok, true)
  const bytes = await makeImportWorkbook([
    { articleNumber: 'EXCEL-EXIST', name: 'After import', code: 'EXCEL-KEEP', colorHex: '#AA0000', colorStock: 12 },
    { articleNumber: 'EXCEL-EXIST', name: 'After import', code: 'EXCEL-ADDED', colorHex: '#00AA00', colorStock: 4 },
    { articleNumber: 'EXCEL-NEW', name: 'New item', code: 'EXCEL-NEW-C', colorHex: '#123456', colorStock: 2 }
  ], makePng(4, 3))

  const session = await transfer.previewImport(bytes)
  assert.equal(session.preview.issues.length, 0, JSON.stringify(session.preview.issues))
  assert.ok(session.previewHandle)
  assert.equal(session.preview.rows.length, 3)
  assert.deepEqual(session.preview.rows.map((row) => row.row).sort((a, b) => a - b), [2, 3, 4])
  assert.equal(session.preview.summary.createdGoodsCount, 1)
  assert.equal(session.preview.summary.updatedGoodsCount, 1)

  const imported = await transfer.confirmImport(session.previewHandle)
  assert.equal(imported.createdGoodsCount, 1)
  assert.equal(imported.updatedGoodsCount, 1)
  await assert.rejects(() => transfer.confirmImport(session.previewHandle), (error) => error.code === 'PREVIEW_EXPIRED')

  const goods = await adapter.list(makeImportContext())
  const updated = goods.find((item) => item.articleNumber === 'EXCEL-EXIST')
  const created = goods.find((item) => item.articleNumber === 'EXCEL-NEW')
  assert.equal(updated.name, 'After import')
  assert.equal(updated.colors.length, 2)
  assert.equal(updated.colors.find((color) => color.code === 'EXCEL-KEEP').stock, 12)
  assert.ok(created)
  const imageUrl = created.imageUrl || updated.imageUrl
  assert.match(imageUrl, /^ims-image:\/\/remote\//)
  const imageResponse = await fetch(`${globalThis.__imsRealContract.serverUrl}/api/v1/images/${imageUrl.split('/').pop()}`, {
    headers: { authorization: `Bearer ${globalThis.__imsRealContract.token}` }
  })
  assert.equal(imageResponse.status, 200)

  const conflictPreview = await transfer.previewImport(await makeImportWorkbook([
    { articleNumber: 'EXCEL-EXIST', name: 'Baseline conflict', code: 'EXCEL-KEEP', colorHex: '#AA0000', colorStock: 99 }
  ]))
  const fresh = new RemoteGoodsDataAccess(client)
  const current = (await fresh.list(makeImportContext())).find((item) => item.articleNumber === 'EXCEL-EXIST')
  await fresh.updateStock(makeImportContext(), current.id, current.colors.map((color) => ({ id: color.id, stock: color.stock + 1 })))
  await assert.rejects(() => transfer.confirmImport(conflictPreview.previewHandle), (error) => error.code === 'IMPORT_BASELINE_CHANGED')
})

test('real export snapshot freezes goods and selected row counts independent of later writes', async () => {
  resetRemoteData()
  const adapter = new RemoteGoodsDataAccess(client)
  const first = await adapter.create(makeImportContext(), {
    articleNumber: 'SNAP-1', name: 'Snapshot original', unitPrice: 5, cartonSize: '', capacity: 0, weight: 1,
    image: { kind: 'keep' }, colors: [{ code: 'SNAP-1-A', colorHex: '#000000', stock: 1 }, { code: 'SNAP-1-B', colorHex: '#111111', stock: 2 }]
  })
  const second = await adapter.create(makeImportContext(), {
    articleNumber: 'SNAP-2', name: 'Snapshot second', unitPrice: 6, cartonSize: '', capacity: 0, weight: 1,
    image: { kind: 'keep' }, colors: [{ code: 'SNAP-2-A', colorHex: '#000000', stock: 3 }]
  })
  assert.equal(first.ok && second.ok, true)
  const prepared = await adapter.prepareExportSnapshot(makeImportContext(), {
    goodsIds: [first.goods.id, second.goods.id], dimension: 'color', format: 'xlsx', fields: ['articleNumber', 'code']
  })
  assert.equal(prepared.goods.length, 2)
  await adapter.update(makeImportContext(), first.goods.id, {
    articleNumber: 'SNAP-1', name: 'Changed after prepare', unitPrice: 5, cartonSize: '', capacity: 0, weight: 1,
    image: { kind: 'keep' }, colors: first.goods.colors.map((color) => ({ ...color, image: { kind: 'keep' } }))
  })
  assert.equal(prepared.goods[0].name, 'Snapshot original')
  assert.equal(prepared.goods[0].colors.length, 2)
})
