import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createTestViteServer } from './helpers/test-server.mjs'
import ExcelJS from 'exceljs'

let vite
let RemoteImageResolver
let parseRemoteImageId
let isRemoteImageId
let RemoteConnectionService
let DataSourceManager
let RemoteGoodsDataAccess
let appStorage
let databaseModule
let transferModule
let goodsModule
let registerAuthHandlers
let directory

const channels = new Map()
const imageHandlers = new Map()
const openDialogs = []
const saveDialogs = []
const localImageFetches = []
let nativeImageSize = { width: 64, height: 32 }

const fakeNativeImage = {
  createFromBuffer: (buffer) => ({
    isEmpty: () => buffer.byteLength === 0,
    getSize: () => nativeImageSize,
    resize: ({ width }) => ({
      toPNG: () => Buffer.concat([Buffer.from('thumb:'), buffer.subarray(0, 8), Buffer.from(`:${width ?? ''}`)])
    })
  })
}

const PNG_BYTES = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  Buffer.from('test-image-body')
])

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function okImageResponse(bytes = PNG_BYTES, extraHeaders = {}) {
  return new Response(bytes, {
    status: 200,
    headers: { 'Content-Type': 'image/png', ETag: '"etag-1"', ...extraHeaders }
  })
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ims-remote-images-'))
  globalThis.__imsRemoteImagesTest = { directory }
  vite = await createTestViteServer({
    root: join(import.meta.dirname, '..'),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'test-remote-images-electron',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0test-remote-images-electron' : null },
      load(id) {
        if (id !== '\0test-remote-images-electron') return null
        return `
          const state = () => globalThis.__imsRemoteImagesTest;
          export const app = { getPath: () => state().directory };
          export const ipcMain = { handle: (name, handler) => globalThis.__imsTestChannels.set(name, handler) };
          export const protocol = { handle: (scheme, handler) => globalThis.__imsTestImageHandlers.set(scheme, handler) };
          export const net = { fetch: (url) => globalThis.__imsTestLocalImageFetch(url) };
          export const safeStorage = { isEncryptionAvailable: () => false };
          export const BrowserWindow = {
            getAllWindows: () => [],
            fromWebContents: () => ({}),
          };
          export const dialog = {
            showOpenDialog: async () => { globalThis.__imsTestOpenDialogs.push(1); return { canceled: true } },
            showSaveDialog: async () => { globalThis.__imsTestSaveDialogs.push(1); return { canceled: true } }
          };
          export const nativeImage = globalThis.__imsTestNativeImage;
        `
      }
    }]
  })
  globalThis.__imsTestChannels = channels
  globalThis.__imsTestImageHandlers = imageHandlers
  globalThis.__imsTestNativeImage = fakeNativeImage
  globalThis.__imsTestOpenDialogs = openDialogs
  globalThis.__imsTestSaveDialogs = saveDialogs
  globalThis.__imsTestLocalImageFetch = async (url) => {
    localImageFetches.push(url)
    return new Response('local-image')
  }

  ;({ RemoteImageResolver, parseRemoteImageId, isRemoteImageId } = await vite.ssrLoadModule('/src/main/remote/image-resolver.ts'))
  ;({ RemoteConnectionService } = await vite.ssrLoadModule('/src/main/remote/service.ts'))
  ;({ DataSourceManager } = await vite.ssrLoadModule('/packages/adapter/src/router.ts'))
  ;({ RemoteGoodsDataAccess } = await vite.ssrLoadModule('/packages/adapter/src/remote-goods.ts'))
  databaseModule = await vite.ssrLoadModule('/tests/helpers/in-process-local.ts')
  databaseModule.initializeDatabase()
  const authModule = await vite.ssrLoadModule('/src/main/auth.ts')
  registerAuthHandlers = authModule.registerAuthHandlers
  const { bootstrapApplicationStorage } = await vite.ssrLoadModule('/src/main/app-storage/bootstrap.ts')
  appStorage = bootstrapApplicationStorage({ userDataDir: directory })
  registerAuthHandlers(new authModule.AuthService(appStorage.database))
  goodsModule = await vite.ssrLoadModule('/tests/helpers/in-process-local.ts')
  transferModule = (Object.assign({}, await vite.ssrLoadModule('/src/main/goods-transfer.ts'), await vite.ssrLoadModule('/tests/helpers/in-process-local.ts')))
  await vite.ssrLoadModule('/tests/helpers/in-process-local.ts')
})

after(async () => {
  appStorage?.close()
  databaseModule?.closeDatabase()
  await vite?.close()
  delete globalThis.__imsRemoteImagesTest
  delete globalThis.__imsTestChannels
  delete globalThis.__imsTestImageHandlers
  delete globalThis.__imsTestNativeImage
  delete globalThis.__imsTestOpenDialogs
  delete globalThis.__imsTestSaveDialogs
  delete globalThis.__imsTestLocalImageFetch
  if (directory) await rm(directory, { recursive: true, force: true })
})

test('remote image URL helpers accept only canonical UUID image URLs', () => {
  const id = randomUUID()
  assert.equal(isRemoteImageId(id), true)
  assert.equal(isRemoteImageId(`${id}.png`), false)
  assert.equal(isRemoteImageId('abc'), false)
  assert.equal(parseRemoteImageId(`ims-image://remote/${id}`), id)
  assert.equal(parseRemoteImageId(`ims-image://local/${id}`), null)
  assert.equal(parseRemoteImageId(`ims-image://remote/${id}.png`), null)
  assert.equal(parseRemoteImageId(`ims-image://remote/${id}/extra`), null)
  assert.equal(parseRemoteImageId(`ims-image://remote/${id}?x=1`), null)
  assert.equal(parseRemoteImageId(`ims-image://remote:8080/${id}`), null)
  assert.equal(parseRemoteImageId(`ims-image://user@remote/${id}`), null)
})

test('resolver rejects malformed IDs or missing session without network and never falls back', async () => {
  const calls = []
  let current = null
  const resolver = new RemoteImageResolver({
    getContext: () => current,
    fetch: async (...args) => { calls.push(args); return okImageResponse() }
  })
  assert.equal((await resolver.load('bad')).status, 404)
  current = { origin: 'https://ims.example.test/base', token: 'token-a', generation: 0 }
  assert.equal((await resolver.load('abc.png')).status, 404)
  current = null
  assert.equal((await resolver.load(randomUUID())).status, 401)
  assert.equal(calls.length, 0)
  resolver.dispose()
})

test('resolver authenticates with Bearer on base path, validates MIME and uses bounded in-memory LRU', async () => {
  const calls = []
  const context = { origin: 'https://ims.example.test/base', token: 'token-b', generation: 3 }
  const resolver = new RemoteImageResolver({
    getContext: () => context,
    fetch: async (url, init) => {
      calls.push({ url, init })
      return okImageResponse(PNG_BYTES, { ETag: '"etag-b"' })
    },
    maxCacheBytes: PNG_BYTES.byteLength + 8
  })
  const id1 = randomUUID()
  const id2 = randomUUID()
  const first = await resolver.load(id1)
  assert.equal(first.status, 200)
  assert.equal(first.headers.get('content-type'), 'image/png')
  assert.equal(first.headers.get('etag'), '"etag-b"')
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), PNG_BYTES)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `https://ims.example.test/base/api/v1/images/${id1}`)
  assert.equal(calls[0].init.headers.Authorization, 'Bearer token-b')
  assert.equal(calls[0].init.headers['X-Client-Contract-Version'], '1')
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(calls[0].init.credentials, 'omit')

  const cached = await resolver.load(id1)
  assert.deepEqual(Buffer.from(await cached.arrayBuffer()), PNG_BYTES)
  assert.equal(calls.length, 1, 'second read must hit memory cache')

  // 第二张图超过缓存总容量时逐出第一张，随后再读第一张需要重新拉取
  await resolver.load(id2)
  assert.equal(calls.length, 2)
  await resolver.load(id1)
  assert.equal(calls.length, 3)

  // 非法 MIME 拒绝且不入缓存
  const badMime = await new RemoteImageResolver({
    getContext: () => context,
    fetch: async () => new Response('<html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
  }).load(randomUUID())
  assert.equal(badMime.status, 502)
  resolver.dispose()
})

test('resolver enforces byte limits on declared and streamed lengths and maps upstream errors', async () => {
  const context = { origin: 'http://127.0.0.1:8080', token: 'token-c', generation: 0 }
  let mode = 'declared-too-big'
  const fetch = async () => {
    if (mode === 'declared-too-big') return okImageResponse(PNG_BYTES, { 'Content-Length': '999999999' })
    if (mode === 'stream-too-big') return new Response(PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } })
    if (mode === 'missing') return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
    if (mode === 'server-error') return new Response('{}', { status: 500, headers: { 'Content-Type': 'application/json' } })
    if (mode === 'bad-request') return new Response('{}', { status: 400, headers: { 'Content-Type': 'application/json' } })
    throw new Error('network down')
  }
  const resolver = new RemoteImageResolver({ getContext: () => context, fetch, maxImageBytes: 16 })
  assert.equal((await resolver.load(randomUUID())).status, 502)
  mode = 'stream-too-big'
  assert.equal((await resolver.load(randomUUID())).status, 502)
  mode = 'missing'
  assert.equal((await resolver.load(randomUUID())).status, 404)
  mode = 'server-error'
  assert.equal((await resolver.load(randomUUID())).status, 503)
  mode = 'bad-request'
  assert.equal((await resolver.load(randomUUID())).status, 502)
  mode = 'network-error'
  assert.equal((await resolver.load(randomUUID())).status, 502)
  resolver.dispose()
})

test('resolver aborts in-flight reads and rejects late bodies when generation or session changes', async () => {
  const baseContext = { origin: 'https://ims.example.test', token: 'token-d', generation: 1 }
  let context = baseContext
  const listeners = new Set()
  let fetchCalls = 0
  let mode = 'abortable'

  const resolver = new RemoteImageResolver({
    getContext: () => context,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    fetch: async (_url, init) => {
      fetchCalls += 1
      if (mode === 'ignore-signal') {
        await new Promise((done) => setTimeout(done, 25))
        return okImageResponse(PNG_BYTES)
      }
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      })
    }
  })
  const notify = () => { for (const listener of listeners) listener() }

  const inflight = resolver.load(randomUUID())
  context = { ...baseContext, generation: 2 }
  notify()
  assert.equal((await inflight).status, 410)

  // 请求忽略 AbortSignal 并在返回后才核对上下文：晚到结果仍必须丢弃，且不能写入缓存
  mode = 'ignore-signal'
  context = baseContext
  const id = randomUUID()
  const late = resolver.load(id)
  context = { ...baseContext, token: 'token-e' }
  assert.equal((await late).status, 410)

  // 同 ID 在新 token 下读取会重新发请求（旧上下文结果未缓存）
  context = baseContext
  mode = 'abortable'
  const third = resolver.load(id)
  context = null
  notify()
  assert.equal((await third).status, 410)
  assert.equal((await resolver.load(id)).status, 401)
  assert.ok(fetchCalls >= 3)
  resolver.dispose()
})

test('resolver clears cached private bytes on logout and handles 401 and timeout statuses', async () => {
  const context = { origin: 'https://ims.example.test', token: 'token-f', generation: 0 }
  let current = context
  let fetchCalls = 0
  let unauthorizedToken = null
  let mode = 'ok'
  const resolver = new RemoteImageResolver({
    getContext: () => current,
    fetch: async (_url, init) => {
      fetchCalls += 1
      if (mode === '401') return new Response('{"ok":false}', { status: 401, headers: { 'Content-Type': 'application/json' } })
      if (mode === 'slow') return new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(new Error('timeout')), { once: true }))
      return okImageResponse()
    },
    onUnauthorized: (token) => { unauthorizedToken = token },
    timeoutMs: 40
  })
  const id = randomUUID()
  assert.equal((await resolver.load(id)).status, 200)
  current = null
  resolver.handleContextChange()
  current = { ...context, token: 'token-new' }
  assert.equal((await resolver.load(id)).status, 200)
  assert.equal(fetchCalls, 2, 'logout must clear cached private image bytes')

  mode = '401'
  assert.equal((await resolver.load(randomUUID())).status, 401)
  assert.equal(unauthorizedToken, 'token-new')

  mode = 'slow'
  assert.equal((await resolver.load(randomUUID())).status, 504)
  resolver.dispose()

  // Token 在两次调用之间被外部替换（未触发通知）：缓存命中也不得跨会话复用
  let mutableToken = 'first-token'
  let cacheFetchCount = 0
  const crossSession = new RemoteImageResolver({
    getContext: () => ({ origin: 'https://ims.example.test', token: mutableToken, generation: 0 }),
    fetch: async () => { cacheFetchCount += 1; return okImageResponse() }
  })
  assert.equal((await crossSession.load(id)).status, 200)
  mutableToken = 'second-token'
  assert.equal((await crossSession.load(id)).status, 200)
  assert.equal(cacheFetchCount, 2)
  crossSession.dispose()
})

test('RemoteConnectionService exposes main-only session context and invalidates only matching token', async () => {
  const url = 'http://127.0.0.1:54321'
  const future = new Date(Date.now() + 60_000).toISOString()
  let stored = { serviceUrl: url, username: 'owner', token: 'session-token-1', expiresAt: future }
  const sessions = {
    get: () => stored,
    getAccessToken: () => stored?.token ?? null,
    restore: async () => stored,
    save: async (value) => { stored = value; return { persisted: true } },
    clear: async () => { stored = null },
    getPersistenceStatus: () => 'memory-only'
  }
  const service = new RemoteConnectionService({
    config: { load: () => ({ serviceUrl: url, username: 'owner' }), save: (value) => value },
    sessions,
    createClient: () => ({
      request: async ({ path }) => path === '/api/v1/meta'
        ? { ok: true, value: { service: 'ims-service', apiVersion: 'v1', authRequired: true, clientContractVersion: 1 }, status: 200, requestId: 'r', etag: null }
        : { ok: true, value: { user: { username: 'owner' }, expiresAt: future }, status: 200, requestId: 'r', etag: null }
    })
  })
  await service.start()
  await new Promise((done) => setTimeout(done, 10))
  assert.deepEqual(service.getImageSession(), { serviceUrl: url, token: 'session-token-1' })

  await service.invalidateSessionToken('stale-token')
  assert.equal(sessions.getAccessToken(), 'session-token-1')

  await service.invalidateSessionToken('session-token-1')
  assert.equal(sessions.getAccessToken(), null)
  assert.equal(service.getImageSession(), null)
})

test('DataSourceManager routes export/import by active source, isolates tokens and guards import with write lease', async () => {
  databaseModule.getDatabase().exec('DELETE FROM goods_colors; DELETE FROM goods;')
  const localAccess = goodsModule.createLocalGoodsDataAccess()
  const localCreated = await localAccess.create({ source: 'local', generation: 0, undoContextId: 'u0' }, {
    articleNumber: 'LOCAL-ONLY',
    name: '本地独有货品',
    image: { kind: 'keep' },
    unitPrice: 10,
    cartonSize: '10*10*10',
    capacity: 10,
    weight: 1,
    colors: [{ code: 'LOCAL-C1', colorName: '红', colorHex: '#FF0000', stock: 5, unitPrice: 10, weight: 1 }]
  })
  assert.equal(localCreated.ok, true)

  const remoteImageId = randomUUID()
  const remoteGoods = {
    id: 777,
    version: '1',
    articleNumber: 'REMOTE-ONLY',
    name: '远端独有货品',
    imageUrl: `ims-image://remote/${remoteImageId}`,
    unitPrice: 20,
    cartonSize: '20*20*20',
    volume: 0.008,
    capacity: 10,
    weight: 1,
    stock: 8,
    colors: [{ id: 1, code: 'REM-C1', colorName: '蓝', colorHex: '#0000FF', colorNameSource: 'input', colorHexSource: 'input', imageUrl: null, stock: 8, unitPrice: 20, weight: 1 }],
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:00:00Z'
  }
  const remoteCalls = []
  const fakeRemoteAccess = {
    list: async (context) => { remoteCalls.push(['list', context.source]); return [remoteGoods] },
    listPage: async () => ({ items: [remoteGoods], total: 1, page: 1, pageSize: 100 }),
    listCartonSizes: async () => [],
    create: async () => ({ ok: true, goods: remoteGoods }),
    update: async () => ({ ok: true, goods: remoteGoods }),
    updateStock: async () => ({ ok: true, goods: remoteGoods }),
    remove: async () => {},
    removeMany: async () => {},
    undo: async () => ({ ok: false, message: '未开放' })
  }

  let preparedImport
  let confirmGate = null
  let localConfirmCalls = 0
  const importCalls = []
  const persistence = { value: 'local', loadActive() { return this.value }, saveActive(next) { this.value = next } }
  const manager = await DataSourceManager.create({
    backends: { local: localAccess, remote: fakeRemoteAccess },
    transfer: {
      local: {
        previewImport: async (bytes) => transferModule.createLocalGoodsImportTransfer().previewImport(bytes),
        confirmImport: async (handle) => {
          assert.equal(handle, preparedImport.handle)
          const { inputs, baseline } = preparedImport
          localConfirmCalls += 1
          if (confirmGate) await confirmGate.promise
          const result = await goodsModule.importGoodsBatch(inputs, baseline)
          importCalls.push('local')
          return result
        }
      }
    },
    persistence
  })

  const exportImageRequests = []
  transferModule.registerGoodsTransferHandlers({
    manager,
    loadImage: async (url) => {
      exportImageRequests.push(url)
      if (url.startsWith('ims-image://remote/')) return { bytes: PNG_BYTES, contentType: 'image/png' }
      return { bytes: PNG_BYTES, contentType: 'image/png' }
    }
  })
  const event = { sender: { id: 4242 } }
  const invoke = (name, ...args) => channels.get(`goods-transfer:${name}`)(event, ...args)

  // 1. 本地导出通过 manager 路由，token 在切换后失效且不触发保存对话框
  const localExport = await invoke('prepare-export', {
    goodsIds: [localCreated.goods.id], dimension: 'color', format: 'xlsx', fields: ['articleNumber', 'imageUrl']
  })
  assert.equal(localExport.ok, true)
  assert.match(localExport.value.html, /LOCAL-ONLY/)

  await manager.switchSource('remote')
  assert.equal(manager.getState().active, 'remote')

  // 切换后旧本地导出 token 不可保存
  const staleSave = await invoke('save-export', localExport.value.token)
  assert.equal(staleSave.ok, false)
  assert.match(staleSave.message, /数据源已切换/)
  assert.equal(saveDialogs.length, 0)

  // 2. 远端导出读取活动源数据与远端图片 URL，绝不读取本地目录
  exportImageRequests.length = 0
  const remoteExport = await invoke('prepare-export', {
    goodsIds: [777], dimension: 'color', format: 'xlsx', fields: ['articleNumber', 'imageUrl']
  })
  assert.equal(remoteExport.ok, true)
  assert.match(remoteExport.value.html, /REMOTE-ONLY/)
  assert.doesNotMatch(remoteExport.value.html, /LOCAL-ONLY/)
  assert.deepEqual(exportImageRequests, [`ims-image://remote/${remoteImageId}`])
  assert.ok(remoteExport.value.html.includes(`data:image/png;base64,${Buffer.from(fakeNativeImage.createFromBuffer(PNG_BYTES).resize({ width: 64 }).toPNG()).toString('base64')}`))

  // 3. 远端导入未开放时 manager 与 IPC 均明确失败，不弹文件选择框、不调用本地导入
  assert.equal(manager.supportsImport(), false)
  await assert.rejects(async () => manager.previewImport(new Uint8Array([1])), (error) => error.code === 'REMOTE_IMPORT_UNAVAILABLE')
  await assert.rejects(async () => manager.confirmImport('unavailable'), (error) => error.code === 'REMOTE_IMPORT_UNAVAILABLE')
  const remotePreviewIpc = await invoke('preview-import')
  assert.equal(remotePreviewIpc.ok, false)
  assert.match(remotePreviewIpc.message, /远端 Excel 导入尚未开放/)
  assert.equal(openDialogs.length, 0)
  assert.equal(localConfirmCalls, 0)
  assert.equal(persistence.value, 'remote')

  // 4. 导入确认计入写入租约：确认未结束时切换等待在途写入完成后才提交
  await manager.switchSource('local')
  confirmGate = deferred()
  const gate = confirmGate
  const inputs = [{
    articleNumber: 'IMPORT-LEASE',
    name: '租约导入货品',
    image: { kind: 'keep' },
    unitPrice: 5,
    cartonSize: '10*10*10',
    capacity: 10,
    weight: 0.5,
    colors: [{ code: 'IMP-C1', colorName: '绿', colorHex: '#00FF00', stock: 3, unitPrice: 5, weight: 0.5 }]
  }]
  const { baseline } = await goodsModule.previewGoodsBatch(inputs)
  preparedImport = { handle: 'lease', inputs, baseline }
  const confirmPromise = manager.confirmImport(preparedImport.handle)
  void confirmPromise.catch(() => {})

  // 写入已同步登记，switchSource 开始排空等待
  const switchPromise = manager.switchSource('remote')
  await new Promise((done) => setTimeout(done, 20))
  assert.equal(manager.getState().active, 'local', 'switch must not commit before import write settles')
  assert.equal(manager.getState().transitioning, true)

  gate.resolve()
  confirmGate = null
  const confirmResult = await confirmPromise
  assert.equal(confirmResult.createdGoodsCount, 1)
  const afterSwitch = await switchPromise
  assert.equal(afterSwitch.active, 'remote')
  assert.deepEqual(importCalls, ['local'], 'import confirm must only write local')
  assert.equal(remoteCalls.some(([method]) => method === 'create'), false)
  assert.ok(goodsModule.listGoods(databaseModule.getDatabase()).some((item) => item.articleNumber === 'IMPORT-LEASE'))

  await manager.switchSource('local')
  manager.dispose?.()
})

test('image upload via RemoteGoodsDataAccess inside create holds the manager write lease', async () => {
  const imageUuid = randomUUID()
  const uploadGate = deferred()
  const calls = []
  const fakeClient = {
    request: async (options) => {
      calls.push({ path: options.path, method: options.method, hasForm: !!options.form })
      if (options.path === '/api/v1/images') {
        assert.equal(options.form instanceof FormData, true)
        await uploadGate.promise
        return { ok: true, value: { id: imageUuid }, status: 201, requestId: 'r1', etag: null }
      }
      if (options.path === '/api/v1/goods' && options.method === 'POST') {
        return {
          ok: true,
          value: {
            goods: {
              id: '5', version: '1', name: '远端上传', articleNumber: 'UP-1',
              image: { id: imageUuid }, unitPrice: '10', cartonSize: '', volume: '0', capacity: 10,
              weight: '1', stock: 2, colors: [{
                id: '9', code: 'UP-1-C', colorName: '', colorNameSource: 'auto', colorHex: '#FFFFFF',
                colorHexSource: 'auto', image: null, stock: 2, unitPrice: '10', weight: '1'
              }], createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z'
            }
          },
          status: 201, requestId: 'r2', etag: '"1"'
        }
      }
      throw new Error(`unexpected request ${options.method} ${options.path}`)
    }
  }
  const remoteAdapter = new RemoteGoodsDataAccess(fakeClient)
  const manager = await DataSourceManager.create({
    backends: { local: goodsModule.createLocalGoodsDataAccess(), remote: remoteAdapter },
    persistence: { loadActive: () => 'remote', saveActive: () => {} }
  })
  const contextGeneration = manager.getState().generation
  const createPromise = manager.create({
    articleNumber: 'UP-1',
    name: '远端上传',
    image: { kind: 'replace', extension: 'png', data: PNG_BYTES },
    unitPrice: 10,
    cartonSize: '',
    capacity: 10,
    weight: 1,
    colors: [{ code: 'UP-1-C', colorName: '', colorHex: '#FFFFFF', stock: 2, unitPrice: 10, weight: 1 }]
  })
  const createResultPromise = Promise.resolve(createPromise)
  await new Promise((done) => setTimeout(done, 10))
  const switchPromise = manager.switchSource('local')
  let switched = false
  void switchPromise.then(() => { switched = true })

  await new Promise((done) => setTimeout(done, 20))
  assert.equal(switched, false, 'switch must wait for in-flight remote image upload write lease')
  uploadGate.resolve()
  const result = await createResultPromise
  assert.equal(result.ok, true)
  assert.equal(result.goods.imageUrl, `ims-image://remote/${imageUuid}`)
  const state = await switchPromise
  assert.equal(state.active, 'local')
  assert.equal(state.generation, contextGeneration + 1)
  assert.deepEqual(calls.map((entry) => entry.path), ['/api/v1/images', '/api/v1/goods'])
  assert.equal(manager.getState().active, 'local')
})

test('parseImport with an explicit baseline snapshot never reads or matches local SQLite rows', async () => {
  const { parseImport } = await vite.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('货品数据')
  sheet.addRow(['货号', '颜色编码', '颜色名称', '单价', '箱规', '容量', '重量', '库存'])
  sheet.addRow(['EXPLICIT-BASE', 'EXP-C1', '红', 12, '10*20*30', 10, 0.5, 7])
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer())
  const inspector = () => ({ inspect: async () => ({ thumbnail: '', hex: null }), close: () => {} })

  const remoteBaseline = [{
    id: 99, articleNumber: 'EXPLICIT-BASE', name: '', imageUrl: 'ims-image://remote/33333333-3333-4333-8333-333333333333',
    unitPrice: 12, cartonSize: '10*20*30', volume: 0.006, capacity: 10, weight: 0.5, stock: 7,
    colors: [{ id: 100, code: 'EXP-C1', colorName: '红', colorHex: '#FF0000', colorNameSource: 'input', colorHexSource: 'input', imageUrl: null, stock: 7, unitPrice: 12, weight: 0.5 }],
    createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z'
  }]
  // 远端基线含 ims-image://remote/ 图片 URL，不应触发本地文件名解析异常或本地库比较
  const parsed = await parseImport(bytes, inspector, remoteBaseline)
  assert.equal(parsed.preview.issues.length, 0, JSON.stringify(parsed.preview.issues))
  assert.ok(parsed.baseline.length > 0)
  assert.equal(parsed.preview.goodsCount, 1)
  assert.equal(parsed.preview.summary.unchangedRowCount, 1)
  assert.equal(goodsModule.listGoods(databaseModule.getDatabase()).some((item) => item.articleNumber === 'EXPLICIT-BASE'), false)
})
