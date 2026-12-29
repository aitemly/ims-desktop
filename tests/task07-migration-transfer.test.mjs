import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { createTestViteServer } from './helpers/test-server.mjs'
import { createLocalService } from '@ims/local-service'
import { LOCAL_SOURCE_INSTANCE_METADATA_KEY } from '@ims/contracts'

const dirs = []
let vite
let MigrationService
let registerGoodsTransferHandlers
let appStorage

const ipcHandlers = new Map()
const testState = {
  directory: '',
  openDialogResult: null,
  saveDialogResult: { canceled: true },
  openCalls: 0,
  saveCalls: 0
}

before(async () => {
  testState.directory = await mkdtemp(join(tmpdir(), 'ims-t07-test-'))
  globalThis.__imsT07State = testState
  vite = await createTestViteServer({
    root: new URL('..', import.meta.url).pathname,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 't07-electron-stub',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0t07-electron' : null },
      load(id) {
        if (id !== '\0t07-electron') return null
        return `
          export const app = { getPath: () => globalThis.__imsT07State.directory };
          export const ipcMain = { handle: (ch, fn) => globalThis.__imsT07Handlers.set(ch, fn) };
          export const protocol = { handle: () => {}, registerSchemesAsPrivileged: () => {} };
          export const nativeImage = { createFromBuffer: () => ({ isEmpty: () => true }) };
          export const dialog = {
            showOpenDialog: async () => { globalThis.__imsT07State.openCalls++; return globalThis.__imsT07State.openDialogResult ?? { canceled: true } },
            showSaveDialog: async () => { globalThis.__imsT07State.saveCalls++; return globalThis.__imsT07State.saveDialogResult }
          };
          export class BrowserWindow {
            constructor() {}
            static fromWebContents() { return {} }
            static getAllWindows() { return [] }
            get webContents() { return { send() {}, setWindowOpenHandler() {}, loadURL: async () => {}, loadFile: async () => {}, printToPDF: async () => Buffer.from('%PDF-test'), executeJavaScript: async () => '' } }
            async loadURL() {}
            async loadFile() {}
            destroy() {}
            isDestroyed() { return false }
          }
        `
      }
    }]
  })
  globalThis.__imsT07Handlers = ipcHandlers
  const { bootstrapApplicationStorage } = await vite.ssrLoadModule('/src/main/app-storage/bootstrap.ts')
  const { AuthService, registerAuthHandlers } = await vite.ssrLoadModule('/src/main/auth.ts')
  appStorage = bootstrapApplicationStorage({ userDataDir: testState.directory })
  registerAuthHandlers(new AuthService(appStorage.database))
  ;({ MigrationService } = await vite.ssrLoadModule('/src/main/migration/service.ts'))
  ;({ registerGoodsTransferHandlers } = (Object.assign({}, await vite.ssrLoadModule('/src/main/goods-transfer.ts'), await vite.ssrLoadModule('/tests/helpers/in-process-local.ts'))))
})

after(async () => {
  if (appStorage) appStorage.close()
  if (vite) await vite.close()
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
  delete globalThis.__imsT07Handlers
  delete globalThis.__imsT07State
})

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : (crc >>> 1)
  }
  return (crc ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const t = Buffer.from(type), len = Buffer.alloc(4), crc = Buffer.alloc(4)
  len.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([t, data])))
  return Buffer.concat([len, t, data, crc])
}
function makePng() {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(Buffer.alloc(18))), pngChunk('IEND', Buffer.alloc(0))
  ])
}

function createFakeMigrationServer(options = {}) {
  const server = {
    goods: options.existingGoods ?? 0,
    colors: options.existingColors ?? 0,
    batches: new Map(),
    createCalls: 0,
    commitCalls: 0,
    chunkPuts: 0,
    failChunkAttempts: new Map(),
    async request(opts) {
      const method = opts.method || 'POST'
      const url = new URL(opts.path, 'https://fake.local')
      const parts = url.pathname.split('/').filter(Boolean)
      if (url.pathname === '/api/v1/goods' && method === 'GET') {
        return { ok: true, status: 200, value: { items: [], total: server.goods, page: 1, pageSize: 1, overview: { total: server.goods, stock: 0, colors: server.colors, stockVolume: null, stockCartons: null, totalValueCents: '0' } } }
      }
      if (url.pathname === '/api/v1/migrations/precheck') {
        return { ok: true, status: 200, value: { targetEmpty: server.goods === 0, goodsCount: server.goods, colorCount: server.colors, activeBatchId: [...server.batches.values()].find((b) => b.status !== 'completed' && b.status !== 'cancelled')?.id ?? null } }
      }
      if (url.pathname === '/api/v1/migrations' && method === 'POST') {
        server.createCalls += 1
        const id = randomUUID()
        const batch = { id, status: 'uploading', sourceInstanceId: opts.body.sourceInstanceId, expectedGoodsCount: opts.body.goodsCount, expectedColorCount: opts.body.colorCount, expectedImageCount: opts.body.imageCount, chunks: new Set(), images: new Set(), manifestSha256: opts.body.manifestSha256, result: null }
        server.batches.set(id, batch)
        return { ok: true, status: 200, value: batchPayload(batch) }
      }
      if (parts[3] && server.batches.has(parts[3])) {
        const batch = server.batches.get(parts[3])
        if (parts.length === 4 && method === 'GET') return { ok: true, status: 200, value: batchPayload(batch) }
        if (parts.length === 4 && method === 'DELETE') { batch.status = 'cancelled'; server.batches.delete(batch.id); return { ok: true, status: 200, value: batchPayload(batch) } }
        if (parts[4] === 'chunks' && method === 'PUT') {
          const key = `chunk-${parts[5]}`
          const left = server.failChunkAttempts.get(key) ?? 0
          if (left > 0) { server.failChunkAttempts.set(key, left - 1); return { ok: false, status: 503, error: { code: 'TEMP_UNAVAILABLE', message: 'inject chunk failure' } } }
          server.chunkPuts += 1
          batch.chunks.add(Number(parts[5]))
          return { ok: true, status: 200, value: { chunkNumber: Number(parts[5]), sha256: opts.contentSha256 } }
        }
        if (parts[4] === 'images' && method === 'PUT') {
          batch.images.add(parts[5])
          return { ok: true, status: 200, value: { imageId: parts[5] } }
        }
        if (parts[4] === 'commit' && method === 'POST') {
          server.commitCalls += 1
          batch.status = 'completed'
          batch.result = { resultVersion: 1, goodsCount: batch.expectedGoodsCount, colorCount: batch.expectedColorCount, imageCount: batch.expectedImageCount, manifestSha256: batch.manifestSha256 }
          server.goods = batch.expectedGoodsCount
          server.colors = batch.expectedColorCount
          return { ok: true, status: 200, value: batchPayload(batch) }
        }
      }
      return { ok: false, status: 500, error: { code: 'FAKE_ROUTE', message: `unhandled ${method} ${url.pathname}` } }
    }
  }
  return server
}
function batchPayload(b) {
  return {
    id: b.id, status: b.status, sourceInstanceId: b.sourceInstanceId,
    expectedGoodsCount: b.expectedGoodsCount, expectedColorCount: b.expectedColorCount, expectedImageCount: b.expectedImageCount,
    uploadedChunkCount: b.chunks.size, uploadedImageCount: b.images.size, result: b.result
  }
}

async function seedLocalCatalog(service) {
  service.initialize()
  const res = await service.goods.create({ source: 'local', generation: 1 }, {
    articleNumber: 'LOCAL-MIG-1', name: '本地迁移货品', image: { kind: 'replace', extension: 'png', data: makePng() },
    unitPrice: 88.5, cartonSize: '60*40*30', capacity: 50, weight: 2.4,
    colors: [{ code: 'LOCAL-MIG-C1', colorName: '蓝', colorHex: '#003399', stock: 12 }]
  })
  assert.equal(res.ok, true, res.ok === false ? res.message : '')
}

test('pure-remote migration coordinator never cleans local unfinished pointer/staging; local package resumes after source & target checks without auto switch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ims-t07-mig-'))
  dirs.push(dir)
  const service = createLocalService({ dataDir: dir })
  await seedLocalCatalog(service)
  const port = service.migration

  const server = createFakeMigrationServer()
  let active = 'local'
  let targetUrl = 'https://target-one.example'

  try {
    // 先制造一个上传到一半失败的未完成迁移（指针与暂存目录留在本地）
    server.failChunkAttempts.set('chunk-0', 3)
    const first = new MigrationService({
      local: port, getActiveSource: () => active, getTargetKey: () => targetUrl,
      getRemoteClient: async () => server, sleep: async () => {}
    })
    const started = await first.start()
    assert.equal(started.ok, false)
    const persistedPointer = port.loadMigrationPointer()
    assert.ok(persistedPointer && JSON.parse(persistedPointer).batchId, '未完成指针已持久化到业务库')
    const snapshotId = JSON.parse(persistedPointer).snapshotId
    const stagingDir = join(dir, 'migration-staging', snapshotId)
    assert.equal(existsSync(stagingDir), true)
    const stagingFilesBefore = (await (await import('node:fs/promises')).readdir(stagingDir)).sort()

    // 1) 纯远端包（无 local 端口）：任何操作都不读取、不清理本地指针或暂存
    const pureRemote = new MigrationService({
      local: undefined, getActiveSource: () => 'remote',
      getRemoteClient: async () => server, sleep: async () => {}
    })
    assert.equal(pureRemote.switchBlockReason(), null)
    assert.equal(pureRemote.getState().switchBlocked, false)
    assert.equal((await pureRemote.precheck()).code, 'LOCAL_DATA_UNAVAILABLE')
    assert.equal((await pureRemote.start()).code, 'LOCAL_DATA_UNAVAILABLE')
    assert.equal((await pureRemote.cancel()).code, 'LOCAL_DATA_UNAVAILABLE')
    assert.equal((await pureRemote.reconcile()).code, 'LOCAL_DATA_UNAVAILABLE')
    assert.equal(port.loadMigrationPointer(), persistedPointer, '纯远端模式绝不修改本地指针')
    const { readdir } = await import('node:fs/promises')
    assert.deepEqual((await readdir(stagingDir)).sort(), stagingFilesBefore, '纯远端模式绝不清理本地暂存文件')

    // 2) 恢复含本地包：先识别到未完成任务并阻塞切换
    const resumedService = new MigrationService({
      local: port, getActiveSource: () => active, getTargetKey: () => targetUrl,
      getRemoteClient: async () => server, sleep: async () => {}
    })
    assert.equal(resumedService.getState().canResume, true)
    assert.notEqual(resumedService.switchBlockReason(), null)

    // 3) 目标不匹配：拒绝向错误目标上传，保留暂存与指针
    server.failChunkAttempts.clear()
    const putsBefore = server.chunkPuts
    const wrongTarget = new MigrationService({
      local: port, getActiveSource: () => active, getTargetKey: () => 'https://wrong-target.example',
      getRemoteClient: async () => server, sleep: async () => {}
    })
    const targetMismatch = await wrongTarget.start()
    assert.equal(targetMismatch.ok, false)
    assert.equal(targetMismatch.code, 'MIGRATION_TARGET_MISMATCH')
    assert.equal(server.chunkPuts, putsBefore, '目标不匹配时不得上传任何新分片')
    assert.equal(port.loadMigrationPointer(), persistedPointer, '目标不匹配保留原指针')
    assert.equal(existsSync(stagingDir), true)

    // 4) 原来源实例不匹配（本地库被更换）：拒绝续传并保留现场
    service.database.prepare('UPDATE app_metadata SET value = ? WHERE key = ?').run(randomUUID(), LOCAL_SOURCE_INSTANCE_METADATA_KEY)
    const wrongSource = new MigrationService({
      local: port, getActiveSource: () => active, getTargetKey: () => targetUrl,
      getRemoteClient: async () => server, sleep: async () => {}
    })
    const sourceMismatch = await wrongSource.start()
    assert.equal(sourceMismatch.ok, false)
    assert.equal(sourceMismatch.code, 'MIGRATION_SOURCE_MISMATCH')
    assert.equal(existsSync(stagingDir), true, '来源不匹配保留本地暂存')
    // 还原原来源实例 ID（恢复原任务所属本地库）
    const manifest = port.loadMigrationManifest(snapshotId)
    service.database.prepare('UPDATE app_metadata SET value = ? WHERE key = ?').run(manifest.sourceInstanceId, LOCAL_SOURCE_INSTANCE_METADATA_KEY)

    // 5) 回到原目标与原来源：断点续传成功，且不自动切换活动数据源
    const okResume = new MigrationService({
      local: port, getActiveSource: () => active, getTargetKey: () => targetUrl,
      getRemoteClient: async () => server, sleep: async () => {}
    })
    const finished = await okResume.start()
    assert.equal(finished.ok, true, JSON.stringify(finished))
    assert.equal(finished.value.phase, 'completed')
    assert.equal(active, 'local', '迁移成功不得自动切换活动数据源')
    assert.equal(port.loadMigrationPointer(), null, '完成后清理本地迁移指针')
    assert.equal(existsSync(stagingDir), false, '完成后清理本地暂存目录')
    assert.equal(okResume.switchBlockReason(), null)

    // 6) 非空目标拒绝（即便本地仍有新数据也不创建远端批次）
    const nonEmpty = createFakeMigrationServer({ existingGoods: 5, existingColors: 8 })
    const refused = await new MigrationService({
      local: port, getActiveSource: () => active, getTargetKey: () => targetUrl,
      getRemoteClient: async () => nonEmpty, sleep: async () => {}
    }).start()
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'MIGRATION_TARGET_NOT_EMPTY')
    assert.equal(nonEmpty.createCalls, 0)
  } finally {
    service.close()
  }
})

test('transfer tokens bind window, source, generation and expiry; unselected source rejected; export comes from selected source', async (t) => {
  const localGoodsRow = {
    id: 11, articleNumber: 'ONLY-IN-LOCAL', name: '本地专享', unitPrice: 10, cartonSize: '50*40*30', volume: 0.06, capacity: 100, weight: 1,
    stock: 5, imageUrl: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    colors: [{ id: 111, code: 'L-C1', colorName: '红', colorHex: '#FF0000', stock: 5, unitPrice: 10, weight: 1, imageUrl: null }]
  }
  const remoteGoodsRow = {
    id: 22, articleNumber: 'ONLY-IN-REMOTE', name: '远端专享', unitPrice: 20, cartonSize: '50*40*30', volume: 0.06, capacity: 100, weight: 1,
    stock: 9, imageUrl: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    colors: [{ id: 222, code: 'R-C1', colorName: '蓝', colorHex: '#0000FF', stock: 9, unitPrice: 20, weight: 1, imageUrl: null }]
  }

  const state = { active: 'local', generation: 5, transitioning: false }
  let confirmCalls = 0
  const fakeManager = {
    getState: () => ({ ...state, capabilities: { goods: true, stock: true, images: true, undo: true, exportExcel: true, importExcel: true, firstMigration: true } }),
    list: async () => state.active === 'local' ? [localGoodsRow] : state.active === 'remote' ? [remoteGoodsRow] : [],
    supportsImport: () => true,
    previewImport: async () => ({
      inputs: [{ articleNumber: 'X', name: 'x', unitPrice: 1, cartonSize: '1*1*1', capacity: 1, weight: 1, image: { kind: 'keep' }, colors: [{ code: 'C', colorHex: '#fff', stock: 1 }] }],
      baseline: 'baseline-1',
      preview: { rows: [], issues: [], summary: { createdGoodsCount: 1, updatedGoodsCount: 0, createdColorCount: 1, updatedColorCount: 0, unchangedRowCount: 0 }, goodsCount: 1, colorCount: 1 }
    }),
    confirmImport: async () => { confirmCalls += 1; return { goodsCount: 1, colorCount: 1, skippedCount: 0, failedCount: 0 } }
  }

  assert.throws(() => registerGoodsTransferHandlers({ manager: fakeManager }), /显式注入/)
  assert.throws(() => registerGoodsTransferHandlers({ loadImage: async () => null }), /显式注入/)

  const loader = async () => null
  registerGoodsTransferHandlers({ manager: fakeManager, loadImage: loader })
  const invoke = (name, event, ...args) => ipcHandlers.get(`goods-transfer:${name}`)(event, ...args)
  const eventA = { sender: { id: 9001 } }
  const eventB = { sender: { id: 9002 } }

  // 无 manager 或无快照调 prepareExportDocument 默认拒绝
  const { prepareExportDocument } = (Object.assign({}, await vite.ssrLoadModule('/src/main/goods-transfer.ts'), await vite.ssrLoadModule('/tests/helpers/in-process-local.ts')))
  await assert.rejects(prepareExportDocument({ goodsIds: [11], dimension: 'goods', format: 'xlsx', fields: ['articleNumber'] }), /导出必须显式注入/)

  // 1. 真实两源：选中本地与选中远端导出内容各自来自选中源
  const localExport = await invoke('prepare-export', eventA, { goodsIds: [11], dimension: 'goods', format: 'xlsx', fields: ['articleNumber'] })
  assert.equal(localExport.ok, true, localExport.message)
  assert.match(localExport.value.html, /ONLY-IN-LOCAL/)
  assert.doesNotMatch(localExport.value.html, /ONLY-IN-REMOTE/)

  // 令牌绑定窗口：另一个窗口无法使用
  const wrongWindow = await invoke('save-export', eventB, localExport.value.token)
  assert.equal(wrongWindow.ok, false)
  assert.equal(testState.saveCalls, 0)

  // 切换到远端（generation 变化）后旧本地导出 token 拒绝保存且不弹保存框
  state.active = 'remote'; state.generation = 6
  const staleSave = await invoke('save-export', eventA, localExport.value.token)
  assert.equal(staleSave.ok, false)
  assert.match(staleSave.message, /数据源已切换/)
  assert.equal(testState.saveCalls, 0, '切换后禁止保存旧源预览')

  const remoteExport = await invoke('prepare-export', eventA, { goodsIds: [22], dimension: 'goods', format: 'xlsx', fields: ['articleNumber'] })
  assert.equal(remoteExport.ok, true)
  assert.match(remoteExport.value.html, /ONLY-IN-REMOTE/)
  assert.doesNotMatch(remoteExport.value.html, /ONLY-IN-LOCAL/)

  // 来源字段本身变化（即使 generation 未变）也拒绝
  state.active = 'local'
  const sameGenTokenExport = await invoke('prepare-export', eventA, { goodsIds: [11], dimension: 'goods', format: 'xlsx', fields: ['articleNumber'] })
  assert.equal(sameGenTokenExport.ok, true)
  state.active = 'remote' // 保持 generation = 6 不变
  const sourceMismatchSave = await invoke('save-export', eventA, sameGenTokenExport.value.token)
  assert.equal(sourceMismatchSave.ok, false)
  assert.match(sourceMismatchSave.message, /数据源已切换/)

  // 2. 预览有效期（超过 15 分钟）拒绝使用
  state.active = 'local'; state.generation = 7
  const expExport = await invoke('prepare-export', eventA, { goodsIds: [11], dimension: 'goods', format: 'xlsx', fields: ['articleNumber'] })
  assert.equal(expExport.ok, true)
  const realNow = Date.now()
  t.mock.method(Date, 'now', () => realNow + 16 * 60 * 1000)
  const expiredSave = await invoke('save-export', eventA, expExport.value.token)
  t.mock.restoreAll()
  assert.equal(expiredSave.ok, false)
  assert.match(expiredSave.message, /预览已失效/)
  assert.equal(testState.saveCalls, 0)

  // 3. 未选择数据源（active: null）拒绝预览与导入，不弹文件选择框
  state.active = null; state.generation = 8
  const nullExport = await invoke('prepare-export', eventA, { goodsIds: [11], dimension: 'goods', format: 'xlsx', fields: ['articleNumber'] })
  assert.equal(nullExport.ok, false)
  assert.match(nullExport.message, /尚未选择数据源/)
  const nullImport = await invoke('preview-import', eventA)
  assert.equal(nullImport.ok, false)
  assert.match(nullImport.message, /尚未选择数据源/)
  assert.equal(testState.openCalls, 0, '未选择数据源时不弹导入文件选择框')

  // 4. 导入预览确认绑定来源与有效期
  state.active = 'local'; state.generation = 9
  const xlsxPath = join(testState.directory, 't07-import.xlsx')
  await writeFile(xlsxPath, Buffer.from('dummy-xlsx-bytes-passed-to-manager'))
  testState.openDialogResult = { canceled: false, filePaths: [xlsxPath] }
  const prev1 = await invoke('preview-import', eventA)
  assert.equal(prev1.ok, true, prev1.message)
  assert.ok(prev1.value.token)
  // 切换来源后 confirm-import 拒绝且不调用 confirmImport
  state.active = 'remote'; state.generation = 10
  const staleConfirm = await invoke('confirm-import', eventA, prev1.value.token)
  assert.equal(staleConfirm.ok, false)
  assert.match(staleConfirm.message, /数据源已切换/)
  assert.equal(confirmCalls, 0)

  // 导入预览过期拒绝
  state.active = 'local'; state.generation = 11
  const prev2 = await invoke('preview-import', eventA)
  assert.equal(prev2.ok, true)
  const t2 = Date.now()
  t.mock.method(Date, 'now', () => t2 + 20 * 60 * 1000)
  const expiredConfirm = await invoke('confirm-import', eventA, prev2.value.token)
  t.mock.restoreAll()
  assert.equal(expiredConfirm.ok, false)
  assert.match(expiredConfirm.message, /预览已失效/)
  assert.equal(confirmCalls, 0, '过期导入预览绝不执行确认写入')
})
