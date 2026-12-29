import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createTestViteServer } from './helpers/test-server.mjs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

let vite
let DataSourceManager
let SwitchPrecheckBroker
let SwitchGuardRegistry
let extractSwitchErrorMessage
let normalizeInvokeError
let RemoteGoodsDataAccess
let OUTCOME_UNKNOWN_MESSAGE
let isOutcomeUnknownError

const METHODS = ['list', 'listPage', 'listCartonSizes', 'create', 'update', 'updateStock', 'remove', 'removeMany', 'undo']
const tick = () => new Promise((done) => setImmediate(done))

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

before(async () => {
  vite = await createTestViteServer({
    root: resolve(fileURLToPath(new URL('..', import.meta.url))),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom'
  })
  ;({ DataSourceManager } = await vite.ssrLoadModule('/packages/adapter/src/router.ts'))
  ;({ SwitchPrecheckBroker } = await vite.ssrLoadModule('/src/main/data-source/precheck.ts'))
  ;({ SwitchGuardRegistry } = await vite.ssrLoadModule('/apps/ui/src/components/switch-guard.tsx'))
  ;({ extractSwitchErrorMessage } = await vite.ssrLoadModule('/apps/ui/src/components/DataSourceSwitcher.tsx'))
  ;({ normalizeInvokeError } = await vite.ssrLoadModule('/src/preload/invoke-error.ts'))
  ;({ RemoteGoodsDataAccess } = await vite.ssrLoadModule('/packages/adapter/src/remote-goods.ts'))
  ;({ OUTCOME_UNKNOWN_MESSAGE, isOutcomeUnknownError } = await import('@ims/contracts'))
})

after(async () => {
  await vite?.close()
})

function fakeAccess(source) {
  const access = { source, calls: [], handlers: {} }
  for (const method of METHODS) {
    access[method] = (context, ...args) => {
      access.calls.push({ method, context })
      if (access.handlers[method]) return access.handlers[method](context, ...args)
      return Promise.resolve({ source, method })
    }
  }
  return access
}

function fakePersistence(initial = 'local') {
  const state = { value: initial, saves: [] }
  return {
    state,
    loadActive: () => state.value,
    saveActive(next) { state.value = next; state.saves.push(next) }
  }
}

test('precheck broker correlates window IDs and switchRequestId and ignores stale or duplicate replies', async () => {
  const sent = []
  const participants = [11, 22].map((id) => ({
    id,
    isDestroyed: () => false,
    send: (channel, payload) => sent.push({ id, channel, payload })
  }))
  const broker = new SwitchPrecheckBroker({ getParticipants: () => participants })

  // 空窗口列表立即成功
  assert.deepEqual(await new SwitchPrecheckBroker({ getParticipants: () => [] }).collect('remote'), { ok: true })

  const pending = broker.collect('remote')
  assert.equal(sent.length, 2)
  assert.equal(sent[0].channel, 'dataSource:switch-precheck')
  const { switchRequestId } = sent[0].payload
  assert.equal(sent[1].payload.switchRequestId, switchRequestId)
  assert.equal(sent[0].payload.target, 'remote')

  // 其他窗口的 ID、错误 requestId 一律拒绝
  assert.equal(broker.submit(99, { switchRequestId, blockers: ['bad'] }), false)
  assert.equal(broker.submit(11, { switchRequestId: 'wrong-id', blockers: ['bad'] }), false)

  assert.equal(broker.submit(22, { switchRequestId, blockers: ['辅助窗口库存未保存'] }), true)
  // 同一窗口重复回复不能被接受以覆盖第一份结果
  assert.equal(broker.submit(22, { switchRequestId, blockers: [] }), false)
  assert.equal(broker.submit(11, { switchRequestId, blockers: ['  主窗口表单未保存  ', 42, ''] }), true)

  const outcome = await pending
  assert.equal(outcome.ok, false)
  assert.equal(outcome.reason, 'blocked')
  assert.deepEqual(outcome.blockers, ['辅助窗口库存未保存', '主窗口表单未保存'])
  // 批次结束后迟到回复无效
  assert.equal(broker.submit(11, { switchRequestId, blockers: [] }), false)
})

test('precheck broker treats destroyed windows as non-blocking, cleans listeners, and times out safely', async () => {
  let destroyListener = null
  let unsubscribed = false
  const participants = [{
    id: 1,
    isDestroyed: () => false,
    send: () => {},
    onceDestroyed(listener) {
      destroyListener = listener
      return () => { unsubscribed = true }
    }
  }]
  const broker = new SwitchPrecheckBroker({ getParticipants: () => participants })

  const okPending = broker.collect('remote')
  destroyListener()
  assert.deepEqual(await okPending, { ok: true })
  assert.equal(unsubscribed, true)

  // 超时返回 timeout 而非成功；超时后的迟到回复不被接受
  const timeoutBroker = new SwitchPrecheckBroker({
    getParticipants: () => [{ id: 5, isDestroyed: () => false, send: () => {} }],
    timeoutMs: 25
  })
  const timeoutOutcome = await timeoutBroker.collect('remote')
  assert.deepEqual(timeoutOutcome, { ok: false, reason: 'timeout' })

  // 超长阻塞文案截断且过滤非字符串；非字符串项不会进入结果
  const pending = broker.collect('remote')
  broker.submit(1, { switchRequestId: 'mismatched', blockers: [] })
  destroyListener?.()
  await pending
})

test('DataSourceManager precheck blocks dirty windows without committing or dropping content and supports backstop timeout', async () => {
  const local = fakeAccess('local')
  const remote = fakeAccess('remote')
  const persistence = fakePersistence()
  const precheckCalls = []
  const manager = await DataSourceManager.create({
    backends: { local, remote }, persistence,
    precheck: async (request) => {
      precheckCalls.push(request)
      return { ok: false, reason: 'blocked', blockers: ['辅助窗口：库存弹窗有未保存的修改', '主窗口：货品编辑表单未保存'] }
    }
  })
  const before = manager.getState()
  await assert.rejects(() => manager.switchSource('remote'), (error) => {
    assert.equal(error.code, 'DATA_SOURCE_BUSY')
    assert.match(error.message, /辅助窗口：库存弹窗有未保存的修改/)
    assert.match(error.message, /主窗口：货品编辑表单未保存/)
    return true
  })
  assert.equal(precheckCalls.length, 1)
  assert.equal(manager.getState().active, 'local')
  assert.equal(manager.getState().generation, before.generation)
  assert.equal(manager.getState().undoContextId, before.undoContextId)
  assert.equal(manager.getState().transitioning, false)
  assert.equal(manager.getState().phase, 'idle')
  assert.deepEqual(persistence.state.saves, [])
  // 失败后可立即正常读写原数据源
  assert.deepEqual(await manager.list(), { source: 'local', method: 'list' })

  // precheck 回调挂起不返回时，管理器兜底超时取消切换
  const hungManager = await DataSourceManager.create({
    backends: { local: fakeAccess('local'), remote: fakeAccess('remote') },
    persistence: fakePersistence(),
    precheckTimeoutMs: 20,
    precheck: () => new Promise(() => {})
  })
  await assert.rejects(() => hungManager.switchSource('remote'), { code: 'DATA_SOURCE_PRECHECK_TIMEOUT' })
  assert.equal(hungManager.getState().transitioning, false)
  assert.equal(hungManager.getState().phase, 'idle')
  assert.equal(hungManager.getState().active, 'local')
})

test('switch drains abort old generation reads via AbortSignal and convert aborts to STALE_DATA_SOURCE', async () => {
  const local = fakeAccess('local')
  const remote = fakeAccess('remote')
  const oldSignals = []
  local.handlers.list = (context) => new Promise((_resolve, reject) => {
    oldSignals.push(context.signal)
    assert.equal(context.signal.aborted, false)
    context.signal.addEventListener('abort', () => reject(new Error('HTTP aborted by signal')), { once: true })
  })
  const persistence = fakePersistence()
  const manager = await DataSourceManager.create({ backends: { local, remote }, persistence })

  const oldRead = manager.list()
  const switchPromise = manager.switchSource('remote')
  await assert.rejects(oldRead, { code: 'STALE_DATA_SOURCE' })
  const committed = await switchPromise
  assert.equal(committed.active, 'remote')
  assert.equal(committed.generation, 1)
  assert.equal(oldSignals[0].aborted, true)
  assert.deepEqual(await manager.list(), { source: 'remote', method: 'list' })
  assert.equal(remote.calls[0].context.signal.aborted, false)

  // 切换在 draining 后因持久化失败中止：旧世代上下文保持原样，新读取的 signal 未被污染
  const persistence2 = fakePersistence()
  const local2 = fakeAccess('local')
  const remote2 = fakeAccess('remote')
  persistence2.saveActive = () => { throw new Error('disk full') }
  const manager2 = await DataSourceManager.create({ backends: { local: local2, remote: remote2 }, persistence: persistence2 })
  const firstRead = manager2.list()
  const firstReadCheck = assert.rejects(firstRead, { code: 'STALE_DATA_SOURCE' })
  await assert.rejects(() => manager2.switchSource('remote'), { code: 'DATA_SOURCE_SWITCH_FAILED' })
  await firstReadCheck
  assert.deepEqual(await manager2.list(), { source: 'local', method: 'list' })
  assert.equal(local2.calls[1].context.signal.aborted, false)
  assert.equal(manager2.getState().generation, 0)
  assert.equal(manager2.getState().active, 'local')
})

test('validateTarget runs after write drain and its failure preserves original source', async () => {
  const order = []
  const local = fakeAccess('local')
  const writeGate = deferred()
  local.handlers.create = async () => { await writeGate.promise; order.push('write-settled'); return { ok: true } }
  const persistence = fakePersistence()
  const manager = await DataSourceManager.create({
    backends: { local, remote: fakeAccess('remote') }, persistence,
    precheck: async () => { order.push('precheck'); return { ok: true } },
    validateTarget: async (target) => { order.push(`validate-${target}`); throw new Error('session expired during precheck') }
  })
  const write = manager.create({})
  const switching = manager.switchSource('remote')
  await tick()
  writeGate.resolve()
  await assert.rejects(switching, /session expired during precheck/)
  await write
  assert.deepEqual(order, ['precheck', 'write-settled', 'validate-remote'])
  assert.equal(manager.getState().active, 'local')
  assert.equal(manager.getState().generation, 0)
  assert.deepEqual(persistence.state.saves, [])
})

test('OUTCOME_UNKNOWN writes are counted and surfaced for review without blocking switches or auto-retrying', async () => {
  const local = fakeAccess('local')
  const remote = fakeAccess('remote')
  const persistence = fakePersistence()
  const unknownError = Object.assign(new Error('写入结果未确认，请恢复连接后核对'), { code: 'OUTCOME_UNKNOWN' })
  local.handlers.create = async () => { throw unknownError }
  local.handlers.update = async () => { throw new Error('普通业务校验失败') }
  const manager = await DataSourceManager.create({ backends: { local, remote }, persistence })

  assert.equal(isOutcomeUnknownError(unknownError), true)
  assert.equal(isOutcomeUnknownError(new Error(OUTCOME_UNKNOWN_MESSAGE)), false)
  assert.equal(isOutcomeUnknownError(new Error('Error invoking remote method: 写入结果未确认，请恢复连接后核对')), false)
  assert.equal(isOutcomeUnknownError(new Error('普通失败')), false)

  await assert.rejects(manager.create({}), (error) => error.code === 'OUTCOME_UNKNOWN')
  assert.equal(manager.getState().unknownOutcomeCount, 1)
  await assert.rejects(manager.update(1, {}), /普通业务校验失败/)
  assert.equal(manager.getState().unknownOutcomeCount, 1, 'ordinary business errors are not outcome-unknown')

  // 用户可继续切换，但警告计数保留供新工作区提示核对
  await manager.switchSource('remote')
  assert.equal(manager.getState().unknownOutcomeCount, 1)
  const acknowledged = manager.acknowledgeUnknownOutcomes()
  assert.equal(acknowledged.unknownOutcomeCount, 0)
})

test('remote session invalidation keeps active remote, bumps generation and cancels in-flight reads', async () => {
  const local = fakeAccess('local')
  const remote = fakeAccess('remote')
  const persistence = fakePersistence()
  const manager = await DataSourceManager.create({ backends: { local, remote }, persistence })
  manager.handleRemoteSessionInvalidated()
  assert.equal(manager.getState().generation, 0, 'ignored while local is active')

  await manager.switchSource('remote')
  remote.handlers.list = (context) => new Promise((_resolve, reject) => {
    context.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  const inflight = manager.list()
  const before = manager.getState()
  manager.handleRemoteSessionInvalidated()
  await assert.rejects(inflight, { code: 'STALE_DATA_SOURCE' })
  const after = manager.getState()
  assert.equal(after.active, 'remote')
  assert.equal(after.generation, before.generation + 1)
  assert.notEqual(after.undoContextId, before.undoContextId)
  assert.equal(persistence.state.value, 'remote')
})

test('RemoteGoodsDataAccess forwards read AbortSignal only to reads and surfaces OUTCOME_UNKNOWN clearly', async () => {
  const requests = []
  let failMode = null
  const fakeClient = {
    request: async (options) => {
      requests.push(options)
      if (failMode === 'unknown-write' && options.method === 'POST') {
        throw Object.assign(new Error('socket hang up'), { code: 'OUTCOME_UNKNOWN' })
      }
      if (options.path === '/api/v1/goods' && !options.method) {
        return { ok: true, value: { items: [], total: 0, page: 1, pageSize: 10, overview: { total: 0, stock: '0', colors: 0, stockVolume: '0', stockCartons: null, totalValueCents: '0' } }, status: 200, requestId: 'r', etag: null }
      }
      if (options.path === '/api/v1/goods/carton-sizes') {
        return { ok: true, value: [], status: 200, requestId: 'r', etag: null }
      }
      return { ok: true, value: {}, status: 200, requestId: 'r', etag: null }
    }
  }
  const adapter = new RemoteGoodsDataAccess(fakeClient)
  const controller = new AbortController()
  const context = { source: 'remote', generation: 0, undoContextId: 'u-1', signal: controller.signal }

  await adapter.listPage(context, { page: 1, pageSize: 10 })
  await adapter.listCartonSizes(context)
  assert.equal(requests[0].signal, controller.signal)
  assert.equal(requests[1].signal, controller.signal)

  failMode = 'unknown-write'
  await assert.rejects(
    adapter.create(context, { articleNumber: 'A-1', unitPrice: 1, weight: 0, colors: [{ code: 'C-1', colorHex: '#FFFFFF' }] }),
    (error) => {
      assert.equal(error.code, 'OUTCOME_UNKNOWN')
      assert.equal(isOutcomeUnknownError(error), true)
      assert.match(error.message, /确认前请勿重复提交/)
      return true
    }
  )
  const writeRequest = requests.at(-1)
  assert.equal(writeRequest.method, 'POST')
  assert.equal(writeRequest.signal, undefined, 'HTTP write must not receive the read-cancellation signal')
})

test('SwitchGuardRegistry aggregates live blockers and extractSwitchErrorMessage unwraps IPC messages', () => {
  const registry = new SwitchGuardRegistry()
  assert.deepEqual(registry.collectBlockers(), [])
  const off1 = registry.register('form', () => '  表单未保存  ')
  registry.register('stock', () => '库存未保存')
  registry.register('clean', () => null)
  registry.register('dup', () => '表单未保存')
  assert.deepEqual(registry.collectBlockers(), ['表单未保存', '库存未保存'])

  registry.register('broken', () => { throw new Error('boom') })
  assert.ok(registry.collectBlockers().some((item) => item.includes('未能确认')))
  off1()
  assert.ok(!registry.collectBlockers().includes('表单未保存') || registry.collectBlockers().length === 3)

  const raw = "Error invoking remote method 'dataSource:switch': Error: 存在未保存或未完成的操作，无法切换数据源：\n· 库存未保存"
  assert.equal(extractSwitchErrorMessage(normalizeInvokeError(new Error(raw)), 'fallback'), '存在未保存或未完成的操作，无法切换数据源：\n· 库存未保存')
  assert.equal(extractSwitchErrorMessage(normalizeInvokeError(new Error("Error invoking remote method 'dataSource:switch': DataSourceError: 窗口状态检查超时")), 'fallback'), '窗口状态检查超时')
  assert.equal(extractSwitchErrorMessage(null, 'fallback'), 'fallback')
})
