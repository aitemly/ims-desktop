import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { createUiTestRenderer } from './helpers/ui-render.mjs'
import { createTestViteServer } from './helpers/test-server.mjs'

let server
let DataSourceManager
let DataSourceError
let createAppMetadataDataSourcePersistence
let describeDataSource
let DataSourceSwitcher
let renderUi

const METHODS = ['list', 'listPage', 'listCartonSizes', 'create', 'update', 'updateStock', 'remove', 'removeMany', 'undo']

before(async () => {
  server = await createTestViteServer({
    root: resolve(fileURLToPath(new URL('..', import.meta.url))),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'test-data-source-electron',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0test-data-source-electron' : null },
      load(id) {
        if (id !== '\0test-data-source-electron') return null
        return `
          export const app = { getPath: () => globalThis.__imsDataSourceTest.directory };
          export const ipcMain = { handle: () => {} };
        `
      }
    }]
  })
  ;({ DataSourceManager } = await server.ssrLoadModule('/src/main/data-source/manager.ts'))
  ;({ DataSourceError } = await server.ssrLoadModule('/src/main/data-source/errors.ts'))
  ;({ createAppMetadataDataSourcePersistence } = await server.ssrLoadModule('/src/main/data-source/store.ts'))
  ;({ describeDataSource, DataSourceSwitcher } = await server.ssrLoadModule('/apps/ui/src/components/DataSourceSwitcher.tsx'))
  renderUi = (await createUiTestRenderer(server)).render
})

after(async () => {
  await server?.close()
  delete globalThis.__imsDataSourceTest
})

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** 可注入的假后端：记录上下文，可按方法挂起（gate）或抛错（failures） */
function createFakeAccess(source) {
  const calls = []
  const gates = new Map()
  const failures = new Map()
  const access = { source, capabilities: { undo: true }, calls, gates, failures }
  for (const method of METHODS) {
    access[method] = async (context, ...args) => {
      calls.push({ method, source: context.source, generation: context.generation, undoContextId: context.undoContextId, args })
      const gate = gates.get(method)
      if (gate) await gate.promise
      const failure = failures.get(method)
      if (failure) throw failure
      return { source, method }
    }
  }
  return access
}

/** 内存持久化：记录写入，可让下一次保存挂起或失败 */
function createPersistence(initial = null) {
  const state = { value: initial, saves: [], gate: null, failNext: null, loadCalls: 0 }
  return {
    state,
    loadActive() {
      state.loadCalls += 1
      return state.value
    },
    async saveActive(source) {
      if (state.gate) await state.gate.promise
      if (state.failNext) {
        const error = state.failNext
        state.failNext = null
        throw error
      }
      state.saves.push(source)
      state.value = source
    }
  }
}

async function createManager({ remote = false, persisted = null, drainTimeoutMs } = {}) {
  const local = createFakeAccess('local')
  const remoteAccess = remote ? createFakeAccess('remote') : undefined
  const persistence = createPersistence(persisted)
  const events = []
  const manager = await DataSourceManager.create({ local, remote: remoteAccess, persistence, drainTimeoutMs })
  manager.subscribe((state) => events.push(state))
  return { manager, local, remote: remoteAccess, persistence, events }
}

const tick = () => new Promise((done) => setImmediate(done))

test('missing or invalid persisted values start local while a persisted remote never falls back', async () => {
  for (const persisted of [null, undefined, '', 'cloud', 42, {}, 'LOCAL']) {
    const { manager, persistence } = await createManager({ persisted })
    const state = manager.getState()
    assert.deepEqual(
      { active: state.active, generation: state.generation, transitioning: state.transitioning, availableSources: state.availableSources },
      { active: 'local', generation: 0, transitioning: false, availableSources: { local: true, remote: false } },
      JSON.stringify(persisted)
    )
    assert.equal(typeof state.undoContextId, 'string')
    assert.ok(state.undoContextId.length > 0)
    assert.deepEqual(persistence.state.saves, [])
  }

  // 持久化为远端但没有远端后端：仍保持远端，存储值不变；业务请求不得落到本地
  const { manager, persistence, local } = await createManager({ persisted: 'remote' })
  assert.equal(manager.getState().active, 'remote')
  assert.equal(persistence.state.value, 'remote')
  assert.deepEqual(persistence.state.saves, [])
  assert.throws(() => manager.list(), { code: 'REMOTE_DATA_UNAVAILABLE' })
  assert.deepEqual(local.calls, [])

  // 有远端后端时按持久化值恢复
  const restored = await createManager({ remote: true, persisted: 'remote' })
  assert.equal(restored.manager.getState().active, 'remote')
  assert.deepEqual(restored.persistence.state.saves, [])
})

test('async persistence adapters are awaited before the active source is decided', async () => {
  const local = createFakeAccess('local')
  const remote = createFakeAccess('remote')
  const persistence = createPersistence('remote')
  const manager = await DataSourceManager.create({
    local,
    remote,
    persistence: { loadActive: async () => persistence.loadActive(), saveActive: (source) => persistence.saveActive(source) }
  })
  assert.equal(manager.getState().active, 'remote')

  const failing = await DataSourceManager.create({
    local,
    persistence: { loadActive: async () => { throw new Error('storage unavailable') }, saveActive() {} }
  })
  assert.equal(failing.getState().active, 'local')
})

test('a missing remote target cannot be switched to and leaves persistence, active source and generation untouched', async () => {
  const { manager, local, persistence, events } = await createManager({ persisted: 'local' })
  const before = manager.getState()

  await assert.rejects(() => manager.switchSource('remote'), (error) => {
    assert.ok(error instanceof DataSourceError)
    assert.equal(error.code, 'REMOTE_DATA_UNAVAILABLE')
    return true
  })
  await assert.rejects(() => manager.switchSource('cloud'), { code: 'INVALID_DATA_SOURCE' })
  await assert.rejects(() => manager.switchSource(undefined), { code: 'INVALID_DATA_SOURCE' })

  const after = manager.getState()
  assert.deepEqual(after, before)
  assert.equal(persistence.state.value, 'local')
  assert.deepEqual(persistence.state.saves, [])
  // 切换尝试会广播 transitioning 翻转，但不会提交新状态
  assert.deepEqual(events.map((state) => [state.phase, state.active, state.generation, state.transitioning]), [
    ['checking', 'local', 0, true], ['draining', 'local', 0, true], ['idle', 'local', 0, false]
  ])
  assert.deepEqual((await manager.list()), { source: 'local', method: 'list' })
  assert.equal(local.calls.length, 1)
})

test('switching with an injected remote updates generation, undo context, persistence and broadcasts; switching back works', async () => {
  const { manager, local, remote, persistence, events } = await createManager({ remote: true })
  const initial = manager.getState()
  assert.equal(initial.generation, 0)

  const committed = await manager.switchSource('remote')
  assert.deepEqual(
    { active: committed.active, generation: committed.generation, transitioning: committed.transitioning, availableSources: committed.availableSources },
    { active: 'remote', generation: 1, transitioning: false, availableSources: { local: true, remote: true } }
  )
  assert.notEqual(committed.undoContextId, initial.undoContextId)
  assert.deepEqual(manager.getState(), committed)
  assert.deepEqual(persistence.state.saves, ['remote'])
  assert.equal(persistence.state.value, 'remote')
  assert.deepEqual(events.map((state) => [state.phase, state.active, state.generation, state.transitioning, state.undoContextId]), [
    ['checking', 'local', 0, true, initial.undoContextId],
    ['draining', 'local', 0, true, initial.undoContextId],
    ['committing', 'local', 0, true, initial.undoContextId],
    ['idle', 'remote', 1, false, committed.undoContextId]
  ])

  // 业务请求只路由到活动后端，且携带当前世代与撤销上下文
  assert.deepEqual(await manager.listPage({ page: 1, pageSize: 10 }), { source: 'remote', method: 'listPage' })
  assert.deepEqual(await manager.create({ name: 'x' }), { source: 'remote', method: 'create' })
  assert.equal(local.calls.length, 0)
  assert.deepEqual(remote.calls.map((call) => [call.method, call.source, call.generation, call.undoContextId]), [
    ['listPage', 'remote', 1, committed.undoContextId],
    ['create', 'remote', 1, committed.undoContextId]
  ])

  const back = await manager.switchSource('local')
  assert.deepEqual([back.active, back.generation, back.transitioning], ['local', 2, false])
  assert.notEqual(back.undoContextId, committed.undoContextId)
  assert.deepEqual(persistence.state.saves, ['remote', 'local'])
  assert.deepEqual(await manager.undo(), { source: 'local', method: 'undo' })
  assert.equal(remote.calls.length, 2)
  assert.deepEqual(local.calls.map((call) => [call.method, call.generation, call.undoContextId]), [['undo', 2, back.undoContextId]])
})

test('same-source switching is idempotent', async () => {
  const { manager, persistence, events } = await createManager({ remote: true })
  const initial = manager.getState()
  assert.deepEqual(await manager.switchSource('local'), initial)
  await manager.switchSource('remote')
  const remoteState = manager.getState()
  events.length = 0
  assert.deepEqual(await manager.switchSource('remote'), remoteState)
  assert.equal(manager.getState().generation, 1)
  assert.deepEqual(persistence.state.saves, ['remote'])
  assert.deepEqual(events, [])
})

test('new operations and switches are rejected while a switch is in transition', async () => {
  const { manager, local, remote, persistence } = await createManager({ remote: true })
  persistence.state.gate = deferred()
  const switching = manager.switchSource('remote')
  await tick()

  assert.equal(manager.getState().transitioning, true)
  assert.equal(manager.getState().active, 'local')
  for (const operation of [
    () => manager.list(),
    () => manager.listPage({ page: 1, pageSize: 10 }),
    () => manager.listCartonSizes(),
    () => manager.create({}),
    () => manager.update(1, {}),
    () => manager.updateStock(1, []),
    () => manager.remove(1),
    () => manager.removeMany([1]),
    () => manager.undo()
  ]) {
    // 切换期间在捕获阶段同步拒绝：不可能有操作夹在活动源检查与登记之间
    assert.throws(operation, { code: 'DATA_SOURCE_BUSY' })
  }
  await assert.rejects(() => manager.switchSource('local'), { code: 'DATA_SOURCE_BUSY' })
  assert.deepEqual(local.calls, [])
  assert.deepEqual(remote.calls, [])

  persistence.state.gate.resolve()
  const committed = await switching
  assert.deepEqual([committed.active, committed.generation, committed.transitioning], ['remote', 1, false])
  assert.deepEqual(await manager.list(), { source: 'remote', method: 'list' })
})

test('a slow in-flight write blocks switching and finishes against its original source', async () => {
  const { manager, local, remote, persistence } = await createManager({ remote: true })
  const gate = deferred()
  local.gates.set('create', gate)

  const write = manager.create({ name: 'slow' })
  await tick()
  const switching = manager.switchSource('remote')
  await tick()

  // 写入未结束前切换不能提交，也不能放行新操作
  let settled = false
  void switching.then(() => { settled = true })
  await tick()
  assert.equal(settled, false)
  assert.equal(manager.getState().transitioning, true)
  assert.equal(manager.getState().generation, 0)
  assert.throws(() => manager.create({ name: 'late' }), { code: 'DATA_SOURCE_BUSY' })
  assert.deepEqual(persistence.state.saves, [])

  gate.resolve()
  assert.deepEqual(await write, { source: 'local', method: 'create' })
  const committed = await switching
  assert.deepEqual([committed.active, committed.generation], ['remote', 1])
  assert.deepEqual(remote.calls, [])
  assert.deepEqual(local.calls.map((call) => [call.method, call.source, call.generation]), [['create', 'local', 0]])

  // 切换之后的新写入落在新数据源上，不存在跨源混合
  assert.deepEqual(await manager.create({ name: 'after' }), { source: 'remote', method: 'create' })
  assert.equal(local.calls.length, 1)
  assert.deepEqual(remote.calls.map((call) => [call.method, call.generation]), [['create', 1]])
})

test('a timed-out drain abandons the switch but lets the original-source write finish', async () => {
  const { manager, local, persistence } = await createManager({ remote: true, drainTimeoutMs: 20 })
  const gate = deferred()
  local.gates.set('create', gate)
  const write = manager.create({ name: 'still-running' })
  const switching = manager.switchSource('remote')
  await assert.rejects(switching, { code: 'DATA_SOURCE_SWITCH_TIMEOUT' })

  assert.equal(manager.getState().active, 'local')
  assert.equal(manager.getState().generation, 0)
  assert.equal(manager.getState().transitioning, false)
  assert.deepEqual(persistence.state.saves, [])

  gate.resolve()
  assert.deepEqual(await write, { source: 'local', method: 'create' })
  assert.equal(manager.getState().active, 'local')
})

test('a failing in-flight write still releases the switch barrier', async () => {
  const { manager, local } = await createManager({ remote: true })
  const gate = deferred()
  local.gates.set('remove', gate)
  local.failures.set('remove', new Error('write failed'))
  const write = manager.remove(1)
  await tick()
  const switching = manager.switchSource('remote')
  gate.resolve()
  await assert.rejects(write, /write failed/)
  const committed = await switching
  assert.deepEqual([committed.active, committed.generation, committed.transitioning], ['remote', 1, false])
})

test('a synchronous backend keeps its synchronous results, errors and empty write leases', async () => {
  const syncAccess = { source: 'local', calls: [] }
  for (const method of METHODS) {
    syncAccess[method] = (context, ...args) => {
      syncAccess.calls.push({ method, source: context.source, generation: context.generation, args })
      if (method === 'listPage') throw new Error('同步校验失败')
      return { source: 'local', method }
    }
  }
  const persistence = createPersistence()
  const manager = await DataSourceManager.create({ local: syncAccess, remote: createFakeAccess('remote'), persistence })

  assert.deepEqual(manager.list(), { source: 'local', method: 'list' })
  assert.throws(() => manager.listPage({}), /同步校验失败/)
  // 同步写入在调用内结束：不占用租约，切换无需等待
  assert.deepEqual(manager.create({ name: 'x' }), { source: 'local', method: 'create' })
  const committed = await manager.switchSource('remote')
  assert.deepEqual([committed.active, committed.generation], ['remote', 1])
  assert.equal(syncAccess.calls.length, 3)
  assert.ok(manager.undo() instanceof Promise, 'the asynchronous remote backend is tracked and awaited')
})

test('an old read resolving after a switch rejects as stale instead of resolving as current', async () => {
  const { manager, local, remote } = await createManager({ remote: true })
  const gate = deferred()
  local.gates.set('list', gate)

  const oldRead = manager.list()
  await tick()
  const committed = await manager.switchSource('remote')
  gate.resolve()
  await assert.rejects(oldRead, (error) => {
    assert.ok(error instanceof DataSourceError)
    assert.equal(error.code, 'STALE_DATA_SOURCE')
    return true
  })

  // 新世代的读取正常返回
  assert.deepEqual(await manager.list(), { source: 'remote', method: 'list' })
  assert.deepEqual(local.calls.map((call) => call.generation), [0])
  assert.deepEqual(remote.calls.map((call) => call.generation), [committed.generation])
})

test('a read that settles before the switch commits stays valid', async () => {
  const { manager } = await createManager({ remote: true })
  assert.deepEqual(await manager.list(), { source: 'local', method: 'list' })
  const switching = manager.switchSource('remote')
  await switching
  assert.deepEqual(await manager.list(), { source: 'remote', method: 'list' })
})

test('a remote operation failure never falls back to local', async () => {
  const { manager, local, remote } = await createManager({ remote: true })
  await manager.switchSource('remote')
  for (const method of ['list', 'create', 'remove', 'undo']) {
    remote.failures.set(method, new Error(`remote ${method} failed`))
    await assert.rejects(() => manager[method](), new RegExp(`remote ${method} failed`))
  }
  assert.equal(remote.calls.length, 4)
  assert.deepEqual(local.calls, [])
  assert.equal(manager.getState().active, 'remote')
})

test('a persistence failure keeps the previous active source, generation and undo context', async () => {
  const { manager, local, remote, persistence, events } = await createManager({ remote: true })
  const before = manager.getState()
  persistence.state.failNext = new Error('disk full')

  await assert.rejects(() => manager.switchSource('remote'), (error) => {
    assert.ok(error instanceof DataSourceError)
    assert.equal(error.code, 'DATA_SOURCE_SWITCH_FAILED')
    assert.equal(error.cause?.message, 'disk full')
    return true
  })

  assert.deepEqual(manager.getState(), before)
  assert.deepEqual(persistence.state.saves, [])
  assert.equal(persistence.state.value, null)
  assert.deepEqual(events.map((state) => [state.phase, state.active, state.generation, state.transitioning]), [
    ['checking', 'local', 0, true], ['draining', 'local', 0, true], ['committing', 'local', 0, true], ['idle', 'local', 0, false]
  ])
  assert.deepEqual(await manager.list(), { source: 'local', method: 'list' })
  assert.deepEqual(remote.calls, [])

  // 持久化恢复后可以正常切换
  const committed = await manager.switchSource('remote')
  assert.deepEqual([committed.active, committed.generation], ['remote', 1])
  assert.deepEqual(persistence.state.saves, ['remote'])
})

test('the target is persisted before the committed state is published', async () => {
  const { manager, persistence } = await createManager({ remote: true })
  const order = []
  persistence.state.gate = deferred()
  manager.subscribe((state) => {
    if (!state.transitioning) order.push(`published:${state.active}:${state.generation}`)
  })
  const originalSave = persistence.saveActive.bind(persistence)
  persistence.saveActive = async (source) => {
    await originalSave(source)
    order.push(`saved:${source}`)
  }
  const switching = manager.switchSource('remote')
  persistence.state.gate.resolve()
  await switching
  assert.deepEqual(order, ['saved:remote', 'published:remote:1'])
})

test('the production adapter persists through app_metadata without a migration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ims-data-source-test-'))
  globalThis.__imsDataSourceTest = { directory }
  try {
    const databaseModule = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
    databaseModule.initializeDatabase()
    const persistence = createAppMetadataDataSourcePersistence(databaseModule.getDatabase())
    assert.equal(persistence.loadActive(), null)

    const local = createFakeAccess('local')
    const manager = await DataSourceManager.create({ local, persistence })
    assert.equal(manager.getState().active, 'local')
    await assert.rejects(() => manager.switchSource('remote'), { code: 'REMOTE_DATA_UNAVAILABLE' })

    persistence.saveActive('remote')
    assert.equal(persistence.loadActive(), 'remote')
    const database = databaseModule.getDatabase()
    assert.equal(database.prepare('SELECT value FROM app_metadata WHERE key = ?').get('active_data_source').value, 'remote')
    assert.equal(database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version, 14)

    // 重启后没有远端后端：保持远端且不访问本地，只有显式切换才回到本地
    const restartedLocal = createFakeAccess('local')
    const restarted = await DataSourceManager.create({ local: restartedLocal, persistence })
    assert.equal(restarted.getState().active, 'remote')
    assert.throws(() => restarted.list(), { code: 'REMOTE_DATA_UNAVAILABLE' })
    assert.deepEqual(restartedLocal.calls, [])
    assert.equal(persistence.loadActive(), 'remote')

    const switched = await restarted.switchSource('local')
    assert.equal(switched.active, 'local')
    assert.equal(switched.generation, 1)
    assert.equal(persistence.loadActive(), 'local')
    assert.deepEqual(await restarted.list(), { source: 'local', method: 'list' })
    databaseModule.closeDatabase()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('data source view text always shows the current mode and explains the disabled remote option', () => {
  assert.deepEqual(describeDataSource(null), {
    currentLabel: '正在确认数据源',
    remoteLabel: '远端数据（暂未开放）',
    remoteShortLabel: '远端（暂未开放）',
    remoteAvailable: false,
    remoteDisabledReason: '远端数据访问尚未提供，暂不能切换'
  })
  const base = { generation: 3, transitioning: false, undoContextId: 'ctx' }
  assert.deepEqual(describeDataSource({ ...base, active: 'local', availableSources: { local: true, remote: false } }), {
    currentLabel: '本地数据',
    remoteLabel: '远端数据（暂未开放）',
    remoteShortLabel: '远端（暂未开放）',
    remoteAvailable: false,
    remoteDisabledReason: '远端数据访问尚未提供，暂不能切换'
  })
  assert.equal(describeDataSource({ ...base, active: null, availableSources: { local: true, remote: true } }).currentLabel, '未选择数据源')
  assert.equal(describeDataSource({ ...base, active: null, availableSources: { local: false, remote: false } }).currentLabel, '未选择数据源')
  assert.notEqual(describeDataSource(null).currentLabel, describeDataSource({ ...base, active: 'local', availableSources: { local: true, remote: true } }).currentLabel)
  assert.deepEqual(describeDataSource({ ...base, active: 'remote', availableSources: { local: true, remote: true } }), {
    currentLabel: '远端数据',
    remoteLabel: '远端数据',
    remoteShortLabel: '远端',
    remoteAvailable: true,
    remoteDisabledReason: null
  })
})

test('data source switcher renders the current mode, the local option and a disabled remote option', () => {
  const html = renderUi(createElement(DataSourceSwitcher))
  // 初始未加载完成前不显示为本地，两个选项均禁用
  assert.match(html, /正在确认数据源/)
  assert.doesNotMatch(html, /本地数据/)
  assert.match(html, /远端数据（暂未开放）/)
  assert.match(html, /远端数据访问尚未提供，暂不能切换/)
  assert.match(html, /aria-pressed="false"/)
  assert.match(html, /disabled[^>]*title="远端数据访问尚未提供，暂不能切换"/)
  assert.match(html, /aria-label="数据源"/)
})
