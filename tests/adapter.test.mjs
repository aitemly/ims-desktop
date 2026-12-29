import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { createTestViteServer } from './helpers/test-server.mjs'
import {
  LOCAL_SOURCE_CAPABILITIES,
  NO_SOURCE_CAPABILITIES,
  REMOTE_SOURCE_CAPABILITIES
} from '@ims/contracts'

const METHODS = ['list', 'listPage', 'listCartonSizes', 'create', 'update', 'updateStock', 'remove', 'removeMany', 'undo']
const FUTURE = '2028-01-01T00:00:00.000Z'

let vite
let DataSourceManager
let SwitchPrecheckBroker
let RemoteConnectionService
let RemoteSessionStore
let createRemoteSessionGoodsBackend
let tempRoot
let remoteHttpClientModule

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'ims-t05-adapter-'))
  globalThis.__imsAdapterTest = { fetch: async () => { throw new Error('unexpected fetch') }, userData: tempRoot }
  vite = await createTestViteServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'ims-t05-adapter-electron',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0ims-t05-adapter-electron' : null },
      load(id) {
        if (id !== '\0ims-t05-adapter-electron') return null
        return `
          const env = globalThis.__imsAdapterTest
          export const app = { getPath: () => env.userData, getVersion: () => '0.10.1-test', isPackaged: false }
          export const net = { fetch: (input, init) => env.fetch(input instanceof URL ? input.toString() : input, init) }
          export const ipcMain = { handle: () => {} }
          export const BrowserWindow = { getAllWindows: () => [] }
          export const safeStorage = { isEncryptionAvailable: () => true, encryptString: (v) => Buffer.from(v), decryptString: (b) => b.toString() }
        `
      }
    }]
  })
  ;({ DataSourceManager } = await vite.ssrLoadModule('/src/main/data-source/manager.ts'))
  ;({ SwitchPrecheckBroker } = await vite.ssrLoadModule('/src/main/data-source/precheck.ts'))
  ;({ RemoteConnectionService } = await vite.ssrLoadModule('/src/main/remote/service.ts'))
  ;({ RemoteSessionStore } = await vite.ssrLoadModule('/src/main/remote/session-store.ts'))
  ;({ createRemoteSessionGoodsBackend } = await vite.ssrLoadModule('/src/main/adapter-remote/session-backend.ts'))
  remoteHttpClientModule = await vite.ssrLoadModule('/src/main/remote/client.ts')
})

after(async () => {
  await vite?.close()
  delete globalThis.__imsAdapterTest
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
})

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function fakeBackend(source, overrides = {}) {
  const calls = []
  const access = {
    source,
    calls,
    list: (ctx) => { calls.push({ method: 'list', ctx }); return overrides.list ? overrides.list(ctx) : [{ id: 1, marker: `${source.toUpperCase()}-ROW` }] },
    listPage: (ctx, q) => { calls.push({ method: 'listPage', ctx, q }); return overrides.listPage ? overrides.listPage(ctx, q) : { source, items: [], total: 0, page: 1, pageSize: 20 } },
    listCartonSizes: (ctx) => { calls.push({ method: 'listCartonSizes', ctx }); return [`${source}-20*10*5`] },
    create: (ctx, input) => { calls.push({ method: 'create', ctx, input }); return overrides.create ? overrides.create(ctx, input) : Promise.resolve({ ok: true, goods: { articleNumber: input?.articleNumber ?? source } }) },
    update: (ctx, id, input) => { calls.push({ method: 'update', ctx, id, input }); return overrides.update ? overrides.update(ctx, id, input) : Promise.resolve({ ok: true, id }) },
    updateStock: (ctx, id, stocks) => { calls.push({ method: 'updateStock', ctx, id, stocks }); return Promise.resolve({ ok: true, id }) },
    remove: (ctx, id) => { calls.push({ method: 'remove', ctx, id }); return Promise.resolve() },
    removeMany: (ctx, ids) => { calls.push({ method: 'removeMany', ctx, ids }); return Promise.resolve() },
    undo: (ctx) => { calls.push({ method: 'undo', ctx }); return Promise.resolve({ ok: true, summary: `${source}-undo` }) }
  }
  return access
}

function fakeTransfer(source) {
  const calls = []
  return {
    source,
    calls,
    previewImport: async (bytes) => { calls.push({ method: 'preview', bytes }); return { inputs: [], baseline: source, preview: {} } },
    confirmImport: async (inputs) => { calls.push({ method: 'confirm', inputs }); return { createdGoodsCount: 0, updatedGoodsCount: 0, createdColorCount: 0, updatedColorCount: 0, unchangedRowCount: 0, goodsCount: 0, colorCount: 0 } }
  }
}

function makePersistence(initial = null) {
  return {
    value: initial,
    saves: [],
    loadActive() { return this.value },
    saveActive(next) { this.value = next; this.saves.push(next) }
  }
}

function ctx(gen = 0, source = 'remote') {
  return { source, generation: gen, undoContextId: `u-${gen}` }
}

/** 四装配共享路由断言：在任意“当前活动源具备已注册后端”的装配下验证统一入口行为。 */
async function assertActiveRoutingInvariants(manager, backends, expectedActive) {
  const state = manager.getState()
  assert.equal(state.active, expectedActive)
  const activeAccess = backends[expectedActive]
  const inactiveSources = ['local', 'remote'].filter((s) => s !== expectedActive)

  const callsBefore = Object.fromEntries(Object.entries(backends).filter(([, v]) => v).map(([k, b]) => [k, b.calls.length]))

  const listResult = await manager.list()
  assert.ok(Array.isArray(listResult))
  const page = await manager.listPage({ page: 1, pageSize: 20 })
  assert.ok(page && typeof page === 'object')
  assert.deepEqual(await manager.listCartonSizes(), [`${expectedActive}-20*10*5`])
  await manager.create({ articleNumber: 'ROUTE-1' })
  await manager.update(1, { name: 'x' })
  await manager.updateStock(1, [{ id: 10, stock: 3 }])
  await manager.remove(1)
  await manager.removeMany([1])
  const undoCallsBefore = activeAccess.calls.filter((c) => c.method === 'undo').length
  if (state.capabilities.undo) {
    const undoRes = await manager.undo()
    assert.equal(undoRes.ok, true)
  } else {
    assert.throws(() => manager.undo(), { code: 'UNDO_UNAVAILABLE' })
  }
  if (!state.capabilities.undo) assert.equal(activeAccess.calls.filter((c) => c.method === 'undo').length, undoCallsBefore)

  // 全部 9 个方法只调用活动后端，未选/其他后端调用数为 0，context.source 由管理器裁决而非入参
  for (const call of activeAccess.calls.slice(callsBefore[expectedActive])) {
    assert.equal(call.ctx.source, expectedActive, `${call.method} context.source must be active source`)
    assert.equal(call.ctx.generation, state.generation)
  }
  for (const other of inactiveSources) {
    if (backends[other]) assert.equal(backends[other].calls.length, callsBefore[other], `inactive backend ${other} must not be called`)
  }

  // 所有 dispatcher 方法均不接受调用方指定来源（接口参数只有业务参数）
  assert.equal(manager.list.length, 0)
  assert.equal(manager.create.length, 1)
}

test('Task 05 four assemblies run shared routing invariants plus assembly-specific source and capability rules', { timeout: 8000 }, async () => {
  // 1. 纯本地装配
  {
    const local = fakeBackend('local')
    const persistence = makePersistence(null)
    const manager = await DataSourceManager.create({ backends: { local }, defaultSource: 'local', persistence, transfer: { local: fakeTransfer('local') } })
    await assertActiveRoutingInvariants(manager, { local }, 'local')
    assert.deepEqual(manager.getState().availableSources, { local: true, remote: false })
    assert.equal(manager.getState().capabilities.undo, true)
    assert.equal(manager.getState().capabilities.importExcel, true)
    assert.equal(manager.supportsImport(), true)
  }

  // 2. 纯远端装配（本地后端不存在）：本地调用绝不落库，撤销/导入在后台硬拒绝
  {
    const remote = fakeBackend('remote')
    const localTransfer = fakeTransfer('local')
    const persistence = makePersistence(null)
    const manager = await DataSourceManager.create({ backends: { remote }, defaultSource: 'remote', persistence })
    void localTransfer
    await assertActiveRoutingInvariants(manager, { remote }, 'remote')
    assert.deepEqual(manager.getState().availableSources, { local: false, remote: true })
    assert.equal(manager.getState().capabilities.undo, false)
    assert.equal(manager.getState().capabilities.importExcel, false)

    // 远端默认不支持撤销：即便 backend 声明了 undo 方法，后台仍显式拒绝且从不调用
    assert.throws(() => manager.undo(), { code: 'UNDO_UNAVAILABLE' })
    assert.equal(remote.calls.filter((c) => c.method === 'undo').length, 0)
    // 远端导入受限且绝不写本地
    assert.equal(manager.supportsImport(), false)
    assert.throws(() => manager.previewImport(new Uint8Array([1])), { code: 'REMOTE_IMPORT_UNAVAILABLE' })
    assert.throws(() => manager.confirmImport([], 'b'), { code: 'REMOTE_IMPORT_UNAVAILABLE' })
    // 本地后端缺失：即使显式切换也失败，原选择与持久化值不变
    const before = manager.getState()
    await assert.rejects(() => manager.switchSource('local'), { code: 'LOCAL_DATA_UNAVAILABLE' })
    assert.deepEqual(manager.getState(), before)
    assert.deepEqual(persistence.saves, [])
  }

  // 3. 双源装配：相同业务结构但不同内容，切换路由不串源，能力随源切换
  {
    const local = fakeBackend('local')
    const remote = fakeBackend('remote')
    const persistence = makePersistence('local')
    const manager = await DataSourceManager.create({ backends: { local, remote }, persistence, transfer: { local: fakeTransfer('local') } })
    await assertActiveRoutingInvariants(manager, { local, remote }, 'local')

    const localList = await manager.list()
    assert.equal(localList[0].marker, 'LOCAL-ROW')
    const beforeSwitchGen = manager.getState().generation
    const switched = await manager.switchSource('remote')
    assert.equal(switched.active, 'remote')
    assert.equal(switched.generation, beforeSwitchGen + 1)
    assert.equal(manager.getState().capabilities.undo, false)
    const remoteList = await manager.list()
    assert.equal(remoteList[0].marker, 'REMOTE-ROW')
    assert.ok(!localList.some((item) => item.marker === 'REMOTE-ROW'))
    assert.throws(() => manager.undo(), { code: 'UNDO_UNAVAILABLE' })

    await manager.switchSource('local')
    assert.equal((await manager.list())[0].marker, 'LOCAL-ROW')
    assert.deepEqual(persistence.saves, ['remote', 'local'])
  }

  // 4. 无源/未选择装配（显式 active=null）：全部业务方法立即失败且不触碰任何后端或存储选择
  {
    const persistence = makePersistence(null)
    const manager = await DataSourceManager.create({ backends: {}, defaultSource: null, persistence })
    const state = manager.getState()
    assert.equal(state.active, null)
    assert.deepEqual(state.availableSources, { local: false, remote: false })
    assert.deepEqual(state.capabilities, NO_SOURCE_CAPABILITIES)
    assert.equal(persistence.saves.length, 0, 'unselected startup never persists a source')

    const businessCalls = [
      () => manager.list(), () => manager.listPage({ page: 1, pageSize: 20 }), () => manager.listCartonSizes(),
      () => manager.create({}), () => manager.update(1, {}), () => manager.updateStock(1, []),
      () => manager.remove(1), () => manager.removeMany([1]), () => manager.undo(),
      () => manager.previewImport(new Uint8Array([1])), () => manager.confirmImport([], 'b')
    ]
    for (const call of businessCalls) {
      assert.throws(call, { code: 'DATA_SOURCE_UNSELECTED' }, 'every business call must fail immediately when unselected')
    }
    await assert.rejects(() => manager.switchSource('local'), { code: 'LOCAL_DATA_UNAVAILABLE' })
    await assert.rejects(() => manager.switchSource('remote'), { code: 'REMOTE_DATA_UNAVAILABLE' })
    assert.equal(manager.getState().active, null)
    assert.deepEqual(persistence.saves, [])
  }
})

test('backend registration is separate from startup: registering/unregistering never auto-changes active selection', { timeout: 8000 }, async () => {
  const persistence = makePersistence(null)
  const manager = await DataSourceManager.create({ backends: {}, defaultSource: null, persistence })
  const seen = []
  const off = manager.subscribe((s) => seen.push(s))

  const local = fakeBackend('local')
  manager.registerBackend('local', local)
  assert.equal(manager.getState().active, null, 'registering a backend must not silently select it when unselected')
  assert.equal(manager.getState().availableSources.local, true)
  assert.equal(manager.getState().capabilities.undo, false, 'state capabilities reflect active source (still null)')
  assert.equal(manager.getCapabilities('local').undo, true, 'explicit source capability lookup returns local capabilities')
  assert.equal(local.calls.length, 0)
  assert.ok(seen.length >= 1)

  // 显式选择 local 后才进入工作路由并持久化
  const selected = await manager.switchSource('local')
  assert.equal(selected.active, 'local')
  assert.equal(persistence.value, 'local')

  // 注销当前后端：保持已选 active='local' 不变，能力清零，业务调用显式失败，不自动改源
  manager.registerBackend('remote', fakeBackend('remote'))
  manager.unregisterBackend('local')
  const afterUnregister = manager.getState()
  assert.equal(afterUnregister.active, 'local')
  assert.equal(afterUnregister.availableSources.local, false)
  assert.deepEqual(afterUnregister.capabilities, NO_SOURCE_CAPABILITIES)
  assert.throws(() => manager.list(), { code: 'LOCAL_DATA_UNAVAILABLE' })

  // 已选源缺失时同源 switch 幂等；显式选择 remote 才切换
  const sameSwitch = await manager.switchSource('local')
  assert.equal(sameSwitch.active, 'local')
  assert.deepEqual(persistence.saves, ['local'])
  await manager.switchSource('remote')
  assert.equal(persistence.value, 'remote')
  assert.equal(typeof off, 'function')
  off()
})

test('persisted local choice in remote-only assembly stays local (missing backend), never auto-switches or reads remote', { timeout: 8000 }, async () => {
  const remote = fakeBackend('remote')
  const persistence = makePersistence('local')
  const manager = await DataSourceManager.create({ backends: { remote }, persistence })
  const state = manager.getState()
  assert.equal(state.active, 'local')
  assert.equal(state.availableSources.local, false)
  assert.equal(persistence.value, 'local', 'persisted choice is not rewritten when backend is missing')
  assert.throws(() => manager.list(), { code: 'LOCAL_DATA_UNAVAILABLE' })
  assert.equal(remote.calls.length, 0)
})

test('switch order, concurrent switch, precheck timeout, write drain timeout, stale reads, persist failure and migration block', { timeout: 8000 }, async () => {
  // 1. 严格顺序：switchBlocker → checking/precheck（新业务已被拒）→ draining 取消旧读并等待写 → validateTarget → persist → generation/undoContext 更新与广播
  const order = []
  let manager
  const writeGate = deferred()
  const writeStarted = deferred()
  const oldReadControllerObserved = deferred()
  const oldReadStarted = deferred()

  const local = fakeBackend('local', {
    create: () => {
      order.push('write-start')
      writeStarted.resolve()
      return writeGate.promise.then(() => ({ ok: true, goods: {} }))
    },
    list: (context) => {
      order.push('old-read-start')
      oldReadStarted.resolve()
      return new Promise((resolve, reject) => {
        context.signal.addEventListener('abort', () => {
          order.push('read-aborted')
          oldReadControllerObserved.resolve()
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }, { once: true })
      })
    }
  })
  const remote = fakeBackend('remote')
  manager = await DataSourceManager.create({
    backends: { local, remote },
    defaultSource: 'local',
    persistence: {
      loadActive: () => 'local',
      async saveActive(target) { order.push(`persist:${target}`) }
    },
    switchBlocker: () => { order.push('blocker-check'); return null },
    precheck: async (req) => {
      order.push('precheck')
      assert.equal(manager.getState().transitioning, true)
      // 预检查期间新业务已同步拒绝
      assert.throws(() => manager.list(), { code: 'DATA_SOURCE_BUSY' })
      await assert.rejects(() => manager.switchSource('local'), { code: 'DATA_SOURCE_BUSY' })
      void req
      return { ok: true }
    },
    validateTarget: async (target) => { order.push(`validate:${target}`) }
  })
  manager.subscribe((s) => { if (s.active === 'remote' && !s.transitioning) order.push('broadcast-remote-committed') })

  const keepAlive = setInterval(() => {}, 10)
  try {
  const inflightWrite = manager.create({ articleNumber: 'INFLIGHT' })
  await writeStarted.promise
  const inflightOldRead = manager.list().catch((e) => e) // 旧读随后被切换取消
  await oldReadStarted.promise

  const switching = manager.switchSource('remote')
  await oldReadControllerObserved.promise
  // draining 仍在等待写入完成：写未完成前绝不 validate/persist
  assert.equal(order.includes('validate:remote'), false)
  assert.equal(order.includes('persist:remote'), false)

  writeGate.resolve({ ok: true, goods: {} })
  const committed = await switching
  const inflightResult = await inflightWrite
  const oldReadError = await inflightOldRead

  assert.equal(committed.active, 'remote')
  assert.equal(inflightResult.ok, true, 'in-flight write completed against original source before switch commits')
  assert.ok(oldReadError && (oldReadError.name === 'AbortError' || oldReadError.code === 'STALE_DATA_SOURCE'))
  // 明确按相对顺序断言每个关键阶段（写开始发生在切换前，位置在 blocker 前，单独核对后半段顺序）
  assert.ok(order.indexOf('blocker-check') < order.indexOf('precheck'))
  assert.ok(order.indexOf('precheck') < order.indexOf('read-aborted'))
  assert.ok(order.indexOf('read-aborted') < order.indexOf('validate:remote'))
  assert.ok(order.indexOf('validate:remote') < order.indexOf('persist:remote'))
  assert.ok(order.indexOf('persist:remote') < order.indexOf('broadcast-remote-committed'))
  } finally { clearInterval(keepAlive) }
})

test('switch barrier edge cases across dual-source assembly: precheck timeout, drain timeout, persistence failure, stale read, concurrent switch and migration blocker', { timeout: 8000 }, async () => {
  // A. 并发切换 + 未回复窗口（precheck 超时）
  {
    const local = fakeBackend('local')
    const remote = fakeBackend('remote')
    const persistence = makePersistence('local')
    let precheckGate = deferred()
    const manager = await DataSourceManager.create({
      backends: { local, remote }, persistence,
      precheck: () => precheckGate.promise,
      precheckTimeoutMs: 40,
      drainTimeoutMs: 40
    })
    const p1 = manager.switchSource('remote')
    await new Promise((r) => setTimeout(r, 5))
    await assert.rejects(() => manager.switchSource('remote'), { code: 'DATA_SOURCE_BUSY' }, 'concurrent second switch rejected')
    await assert.rejects(() => p1, { code: 'DATA_SOURCE_PRECHECK_TIMEOUT' }, 'unresponsive precheck times out and aborts switch')
    assert.equal(manager.getState().active, 'local')
    assert.equal(manager.getState().transitioning, false)
    assert.equal(persistence.saves.length, 0)
    precheckGate.resolve({ ok: true })
  }

  // B. 在途写超时（drain timeout）不取消原写、保留原源；持久化失败保留原状态与 generation
  {
    const writeGate = deferred()
    const local = fakeBackend('local', { update: () => writeGate.promise.then(() => ({ ok: true })) })
    const remote = fakeBackend('remote')
    let failPersist = false
    const persistence = {
      value: 'local',
      async saveActive(next) {
        if (failPersist) throw new Error('disk full')
        this.value = next
      }
    }
    const manager = await DataSourceManager.create({
      backends: { local, remote }, persistence,
      drainTimeoutMs: 30,
      precheck: async () => ({ ok: true })
    })
    const keepAlive = setInterval(() => {}, 5)
    try {
    const w = manager.update(1, {})
    await assert.rejects(() => manager.switchSource('remote'), { code: 'DATA_SOURCE_SWITCH_TIMEOUT' })
    assert.equal(manager.getState().active, 'local')
    assert.equal(persistence.value, 'local')
    writeGate.resolve({ ok: true })
    await w

    failPersist = true
    const beforeFail = manager.getState()
    await assert.rejects(() => manager.switchSource('remote'), { code: 'DATA_SOURCE_SWITCH_FAILED' })
    assert.deepEqual(manager.getState(), beforeFail, 'persistence failure keeps generation, undoContextId and active unchanged')
    } finally { clearInterval(keepAlive) }
  }

  // C. 旧读在切换后返回旧结果时按 STALE_DATA_SOURCE 丢弃（后端忽略 abort 仍返回也不能投递旧世代数据）
  {
    const slowRead = deferred()
    const local = fakeBackend('local', { list: () => slowRead.promise })
    const remote = fakeBackend('remote')
    const manager = await DataSourceManager.create({
      backends: { local, remote }, persistence: makePersistence('local'),
      precheck: async () => ({ ok: true })
    })
    const oldReadPromise = manager.list()
    await manager.switchSource('remote')
    slowRead.resolve([{ id: 1, marker: 'STALE-LOCAL-OLD' }])
    await assert.rejects(() => oldReadPromise, { code: 'STALE_DATA_SOURCE' })
    assert.equal((await manager.list())[0]?.marker, 'REMOTE-ROW', 'current list returns fresh remote data, not stale local rows')
  }

  // D. 迁移中切换阻塞 + 同源切换幂等（同源 switch 不充当重连操作）
  {
    let migrating = true
    const persistence = makePersistence('local')
    let checks = 0
    const manager = await DataSourceManager.create({
      backends: { local: fakeBackend('local'), remote: fakeBackend('remote') },
      persistence,
      switchBlocker: () => migrating ? '首次迁移尚未完成' : null,
      validateTarget: async () => { checks += 1 }
    })
    const before = manager.getState()
    await assert.rejects(() => manager.switchSource('remote'), { code: 'DATA_SOURCE_BUSY' })
    assert.deepEqual(manager.getState(), before)
    assert.equal(checks, 0)
    assert.deepEqual(persistence.saves, [])
    // 同源切换幂等：不写持久化、不校验目标、不变 generation
    await manager.switchSource('local')
    assert.equal(checks, 0)
    assert.equal(manager.getState().generation, before.generation)
  }
})

// ---------- 远端会话绑定 Remote Adapter（真实 RemoteHttpClient + net.fetch 模拟服务端） ----------

function apiColor(id, code, stock, unitPrice) {
  return {
    id: String(id), code, colorName: '红', colorNameSource: 'input',
    colorHex: '#FF0000', colorHexSource: 'input', image: null,
    stock, unitPrice: String(unitPrice), weight: '0.2'
  }
}

function apiGoods(id, version, name, stock = 5) {
  return {
    id: String(id), version: String(version), name, articleNumber: `R-${id}`,
    image: null, unitPrice: '12.5', cartonSize: '20*10*5', volume: '0.001', capacity: 10, weight: '0.2',
    stock, colors: [apiColor(100 + Number(id), `R-${id}-A`, stock, 12.5)],
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z'
  }
}

function jsonRes(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } })
}
function errRes(code, message, status) {
  return jsonRes({ ok: false, error: { code, message, requestId: 'req-err' } }, status)
}

function createFakeImsService() {
  const server = {
    tokens: new Set(),
    tokenSeq: 0,
    goodsByToken: new Map(),
    calls: [],
    networkFailWriteNext: false,
    lateReadGate: null,
    fetch: async (url, init = {}) => {
      const parsed = new URL(url)
      const method = (init.method ?? 'GET').toUpperCase()
      const path = parsed.pathname
      const headers = new Headers(init.headers)
      const bearer = headers.get('authorization')?.replace(/^Bearer /, '') ?? null
      const record = { method, path, bearer, ifMatch: headers.get('if-match'), query: Object.fromEntries(parsed.searchParams) }
      server.calls.push(record)

      if (method === 'GET' && path === '/api/v1/meta') {
        return jsonRes({ ok: true, value: { service: 'ims-service', apiVersion: 'v1', clientContractVersion: 1, authRequired: true } })
      }
      if (method === 'POST' && path === '/api/v1/auth/login') {
        server.tokenSeq += 1
        const token = `session-token-${server.tokenSeq}`
        server.tokens.add(token)
        server.goodsByToken.set(token, [apiGoods(1, 1, `Goods session ${server.tokenSeq}`)])
        return jsonRes({ ok: true, value: { token, tokenType: 'Bearer', expiresAt: FUTURE, user: { username: 'remote-admin' } } })
      }

      // 其余均要求有效 Bearer Token
      if (!bearer || !server.tokens.has(bearer)) {
        return errRes('UNAUTHENTICATED', '会话无效或已过期', 401)
      }

      if (method === 'GET' && path === '/api/v1/auth/session') {
        return jsonRes({ ok: true, value: { user: { username: 'remote-admin' }, expiresAt: FUTURE } })
      }

      const bucket = server.goodsByToken.get(bearer)
      if (method === 'GET' && path === '/api/v1/goods') {
        const makeBody = () => {
          const items = bucket.map((g) => ({ ...g }))
          return jsonRes({
            ok: true,
            value: {
              items, total: items.length, page: Number(record.query.page ?? 1), pageSize: Number(record.query.pageSize ?? 20),
              overview: {
                total: items.length, stock: String(items.reduce((s, g) => s + g.stock, 0)), colors: items.length,
                stockVolume: null, stockCartons: null, totalValueCents: String(items.reduce((s, g) => s + 1250 * g.stock, 0))
              }
            }
          }, 200, { etag: '"v1"' })
        }
        if (server.lateReadGate) {
          const gate = server.lateReadGate
          server.lateReadGate = null // 只挂起下一次读取
          await gate.promise
        }
        return makeBody()
      }

      if (method === 'PUT' && /^\/api\/v1\/goods\/\d+$/.test(path)) {
        if (server.networkFailWriteNext) {
          server.networkFailWriteNext = false
          throw new Error('simulated socket hang up mid-write')
        }
        const id = path.split('/').pop()
        const current = bucket.find((g) => g.id === id)
        if (!current) return errRes('NOT_FOUND', '货品不存在', 404)
        if (record.ifMatch !== `"${current.version}"`) return errRes('CONFLICT', '版本冲突', 409)
        const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}')
        current.name = body.name ?? current.name
        current.version = String(Number(current.version) + 1)
        return jsonRes({ ok: true, value: { goods: current, changed: true } }, 200, { etag: `"${current.version}"` })
      }

      if (method === 'POST' || method === 'PATCH' || method === 'PUT') {
        return jsonRes({ ok: false, error: { code: 'NOT_IMPLEMENTED', message: 'not in stub', requestId: 'x' } }, 404)
      }
      return errRes('NOT_FOUND', 'route not found', 404)
    }
  }
  return server
}

async function createRemoteHarness(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ims-remote-adapter-'))
  const ims = createFakeImsService()
  globalThis.__imsAdapterTest.fetch = ims.fetch
  globalThis.__imsAdapterTest.userData = dir

  const secureStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (v) => Buffer.from(`ENC:${v}`),
    decryptString: (b) => b.toString().replace(/^ENC:/, '')
  }
  const sessions = new RemoteSessionStore({ directory: dir, secureStorage, platform: 'linux' })
  const configRows = new Map()
  const config = {
    load: () => ({ serviceUrl: configRows.get('serviceUrl') ?? '', username: configRows.get('username') ?? '' }),
    save: (input) => {
      configRows.set('serviceUrl', input.serviceUrl)
      configRows.set('username', input.username)
      return { serviceUrl: input.serviceUrl, username: input.username }
    }
  }
  const remoteService = new RemoteConnectionService({
    config,
    sessions,
    now: () => Date.parse('2027-01-01T00:00:00Z'),
    createClient: (clientOptions) => {
      // 使用生产默认 RemoteHttpClient（内部走 net.fetch → ims.fetch），仅捕获请求器实例数量
      const { RemoteHttpClient } = remoteHttpClientModule
      return new RemoteHttpClient(clientOptions)
    }
  })
  const delegates = []
  const sessionKeyHistory = []
  const backend = createRemoteSessionGoodsBackend({
    remoteService,
    ...(options.createDelegate ? { createDelegate: options.createDelegate } : {})
  })
  return {
    dir, ims, sessions, remoteService, backend, delegates, sessionKeyHistory,
    login: async () => {
      await remoteService.start()
      await remoteService.configure({ serviceUrl: 'https://ims.example' })
      const r = await remoteService.login({ username: 'remote-admin', password: 'RemotePass-123' })
      assert.equal(r.ok, true, JSON.stringify(r))
      return r.value
    },
    cleanup: async () => {
      await remoteService.logout()
      await rm(dir, { recursive: true, force: true })
    }
  }
}


test('remote session backend requires authenticated session and sends Bearer token via real client without leaking token to callers', { timeout: 8000 }, async () => {
  const h = await createRemoteHarness()
  try {
    // 未认证时直接拒绝（抛出 UNAUTHENTICATED），不向服务端发起业务请求
    await assert.rejects(() => h.backend.listPage(ctx(), { page: 1, pageSize: 20 }), (e) => e.code === 'UNAUTHENTICATED')
    assert.equal(h.ims.calls.filter((c) => c.path === '/api/v1/goods').length, 0)

    await h.login()
    const page = await h.backend.listPage(ctx(), { page: 1, pageSize: 20 })
    assert.equal(page.items.length, 1)
    assert.equal(page.items[0].id, 1)
    assert.equal(typeof page.items[0].unitPrice, 'number')
    const goodsCalls = h.ims.calls.filter((c) => c.path === '/api/v1/goods')
    assert.equal(goodsCalls.length, 1)
    assert.match(goodsCalls[0].bearer, /^session-token-/)
    assert.ok(!JSON.stringify(page).includes(goodsCalls[0].bearer), 'returned DTO never exposes token')
  } finally {
    await h.cleanup()
  }
})

test('remote session backend isolates ETag cache per session, handles version conflicts and blocks late responses after session change', { timeout: 8000 }, async () => {
  let delegateInstances = 0
  const { RemoteGoodsDataAccess } = await vite.ssrLoadModule('/src/main/data-access/remote-goods.ts')
  const h = await createRemoteHarness({
    createDelegate: (requester) => {
      delegateInstances += 1
      return new RemoteGoodsDataAccess(requester)
    }
  })
  try {
    await h.login()
    const rCtx = ctx(0, 'remote')
    // 会话 A 读取：缓存 ETag version=1
    await h.backend.listPage(rCtx, { page: 1, pageSize: 20 })

    // 远端其他客户端把 version 改为 2：本地缓存 version=1 更新应返回 CONFLICT 失败而非覆盖
    const bucket = h.ims.goodsByToken.get(h.sessions.getAccessToken())
    bucket[0].version = '2'
    const conflict = await h.backend.update(rCtx, 1, {
      name: '尝试过期版本更新', articleNumber: 'R-1', image: { kind: 'keep' },
      unitPrice: 12.5, cartonSize: '20*10*5', volume: 0.001, capacity: 10, weight: 0.2,
      colors: [{ id: bucket[0].colors[0].id ? Number(bucket[0].colors[0].id) : 101, code: 'R-1-A', colorName: '红', colorHex: '#FF0000', stock: 5, unitPrice: 12.5, weight: 0.2 }]
    })
    assert.equal(conflict.ok, false, 'stale If-Match version returns business conflict result')
    const putCountAfterConflict = h.ims.calls.filter((c) => c.method === 'PUT').length
    assert.equal(putCountAfterConflict, 1)

    // 切换远端账号（重新登录获得新 Token）：会话上下文键改变，后端委托实例重建且不带旧 ETag 缓存
    const firstDelegateCount = delegateInstances
    const reLogin = await h.remoteService.login({ username: 'remote-admin', password: 'RemotePass-123' })
    assert.equal(reLogin.ok, true)
    // 未先 list 直接 update：新会话实例没有旧 ETag，直接拒绝而不发送带旧 If-Match 的写请求！
    const staleWithoutReload = await h.backend.update(ctx(0, 'remote'), 1, { name: 'x' })
    assert.equal(staleWithoutReload.ok, false)
    assert.match(staleWithoutReload.message, /重新加载/)
    assert.equal(h.ims.calls.filter((c) => c.method === 'PUT').length, putCountAfterConflict, 'no stale If-Match write was sent in new session')
    assert.ok(delegateInstances > firstDelegateCount, 'session change created a fresh delegate instance')

    // 旧会话未完成读取在新会话建立后返回：即使底层网络最终成功，也不能把旧结果交给调用方
    const gate = deferred()
    h.ims.lateReadGate = gate
    const slowList = h.backend.listPage(ctx(0, 'remote'), { page: 1, pageSize: 20 })
    // 等待请求已发出（调用数 +1）
    const baseGetCount = h.ims.calls.filter((c) => c.path === '/api/v1/goods').length
    for (let i = 0; i < 100 && h.ims.calls.filter((c) => c.path === '/api/v1/goods').length <= baseGetCount - 1; i += 1) {
      await new Promise((r) => setTimeout(r, 5))
    }
    // 触发 Token 会话轮换：logout 后重新登录得到全新 token
    await h.remoteService.login({ username: 'remote-admin', password: 'RemotePass-123' })
    gate.resolve()
    await assert.rejects(() => slowList, (e) => e.code === 'STALE_DATA_SOURCE')
  } finally {
    await h.cleanup()
  }
})

test('remote session 401 invalidates session without local fallback; OUTCOME_UNKNOWN write counted once and never auto-retried', { timeout: 8000 }, async () => {
  const h = await createRemoteHarness()
  try {
    await h.login()
    const local = fakeBackend('local')
    const manager = await DataSourceManager.create({
      backends: { local, remote: h.backend },
      defaultSource: 'local',
      persistence: makePersistence('local'),
      precheck: async () => ({ ok: true })
    })
    await manager.switchSource('remote')

    // 使远端 Token 失效：模拟服务端会话过期（清空有效 token 集合）
    h.ims.tokens.clear()
    const errs = []
    let lastGen = manager.getState().generation
    const genBefore401 = lastGen
    const offRemoteBridge = h.remoteService.subscribe((st) => { if (st.status === 'unauthenticated') manager.handleRemoteSessionInvalidated() })
    await assert.rejects(() => manager.listPage({ page: 1, pageSize: 20 }), (e) => {
      errs.push(e)
      return e.code === 'UNAUTHENTICATED' || e.code === 'STALE_DATA_SOURCE'
    })
    assert.ok(errs.length === 1)
    void lastGen
    // remoteService 401 回调发布 unauthenticated → 上层保持 active=remote 并推进 generation（挂载点订阅模拟）
    await new Promise((r) => setTimeout(r, 20))
    assert.equal((await h.remoteService.getState()).status, 'unauthenticated')
    assert.equal(manager.getState().active, 'remote', '401 keeps remote selected')
    assert.ok(manager.getState().generation > genBefore401, '401 advances generation to unmount stale remote workspace')
    offRemoteBridge()
    // 会话失效后本地后端调用数仍为 0（绝不回退本地）
    assert.equal(local.calls.length, 0)

    // 重新登录后测试 OUTCOME_UNKNOWN 写入计数与禁止自动重放
    await h.login()
    const manager2 = await DataSourceManager.create({
      backends: { local, remote: h.backend },
      defaultSource: 'remote',
      persistence: makePersistence('remote')
    })
    const listed = await manager2.listPage({ page: 1, pageSize: 20 })
    const goodsId = listed.items[0].id
    h.ims.networkFailWriteNext = true
    const writeBefore = h.ims.calls.filter((c) => c.method === 'PUT').length
    await assert.rejects(
      () => manager2.update(goodsId, {
        name: '未知结果写入', articleNumber: 'R-1', image: { kind: 'keep' }, unitPrice: 12.5, cartonSize: '20*10*5', volume: 0.001, capacity: 10, weight: 0.2,
        colors: [{ id: listed.items[0].colors[0].id, code: listed.items[0].colors[0].code, colorName: '红', colorHex: '#FF0000', stock: 5, unitPrice: 12.5, weight: 0.2 }]
      }),
      (e) => e.code === 'OUTCOME_UNKNOWN'
    )
    assert.equal(h.ims.calls.filter((c) => c.method === 'PUT').length, writeBefore + 1, 'failed write sent exactly once (no automatic replay)')
    assert.equal(manager2.getState().unknownOutcomeCount, 1, 'unknownOutcomeCount incremented once')
    await manager2.acknowledgeUnknownOutcomes()
    assert.equal(manager2.getState().unknownOutcomeCount, 0)
  } finally {
    await h.cleanup()
  }
})
