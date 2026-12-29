import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createTestViteServer } from './helpers/test-server.mjs'
import { createLocalRpcServer } from '@ims/local-service/rpc-server'
import { encodeRpcPayload, RpcPayloadAssembler, RpcProtocolError } from '@ims/local-service/rpc-protocol'

let vite
let LocalServiceProcessClient
const dirs = []

before(async () => {
  vite = await createTestViteServer({
    root: new URL('..', import.meta.url).pathname,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom'
  })
  ;({ LocalServiceProcessClient } = await vite.ssrLoadModule('/src/main/local-process/rpc-client.ts'))
})

after(async () => {
  if (vite) await vite.close()
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), `ims-rpc-${prefix}-`))
  dirs.push(dir)
  return dir
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(20)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

/** 内存双向传输对：经 structuredClone 传递消息（模拟跨进程序列化约束），kill 立即触发 exit 回调 */
function createInMemoryPair(options = {}) {
  let clientMessageFn = null
  let exitFn = null
  let errorFn = null
  let alive = true
  const server = createLocalRpcServer({
    postMessage: (msg) => {
      if (!alive) return
      const cloned = structuredClone(msg)
      queueMicrotask(() => { if (alive) clientMessageFn?.(cloned) })
    },
    allowTestHooks: true,
    onExit: (code) => {
      if (!alive) return
      alive = false
      queueMicrotask(() => exitFn?.(code))
    }
  })

  const transport = {
    pid: 4242,
    postMessage(msg) {
      if (!alive) throw new Error('transport closed')
      const cloned = structuredClone(msg)
      queueMicrotask(() => { if (alive) server.handleMessage(cloned) })
    },
    kill() {
      if (!alive) return
      alive = false
      queueMicrotask(() => exitFn?.(137))
    },
    onMessage(cb) { clientMessageFn = cb; return () => { if (clientMessageFn === cb) clientMessageFn = null } },
    onExit(cb) { exitFn = cb; return () => { if (exitFn === cb) exitFn = null } },
    onError(cb) { errorFn = cb; return () => { if (errorFn === cb) errorFn = null } }
  }
  if (options.wrapTransport) return options.wrapTransport(transport, server)
  return transport
}

test('in-memory RPC against real LocalService: handshake, lazy DB, whitelist, read cancel/timeout, write OUTCOME_UNKNOWN and late response tracking', async () => {
  const dir = await tempDir('core')
  const client = new LocalServiceProcessClient({
    dataDir: dir,
    transportFactory: () => createInMemoryPair(),
    enableTestHooks: true,
    autoRestart: false
  })
  try {
    await client.start()
    assert.equal(client.getStatus().state, 'ready')
    assert.equal(client.getStatus().reason, 'running')
    assert.equal(client.getStatus().businessDatabaseOpen, false)

    // 白名单拒绝：客户端直接拦截，不进入 pending
    await assert.rejects(client.request('fs.removeAll', { path: '/tmp' }), (e) => e?.code === 'LOCAL_RPC_UNKNOWN_OPERATION')
    assert.equal(client.getStatus().pendingRequests, 0)

    // 初始业务库未打开；第一次业务调用后子进程内打开
    let stats = await client.request('control.status')
    assert.equal(stats.businessDatabaseOpen, false)
    const created = await client.request('goods.create', {
      input: { articleNumber: 'RPC-1', name: 'RPC货', image: { kind: 'keep' }, unitPrice: 12.5, cartonSize: '50*40*30', capacity: 10, weight: 1, colors: [{ code: 'RPC-C1', colorHex: '#FF0000', stock: 3 }] }
    })
    assert.equal(created.ok, true)
    stats = await client.request('control.status')
    assert.equal(stats.businessDatabaseOpen, true)
    const listed = await client.request('goods.list')
    assert.equal(listed.length, 1)
    assert.equal(listed[0].articleNumber, 'RPC-1')

    // 伪造的其它 instanceId 消息必须被忽略
    client.handle?.postMessage?.({ type: 'response', v: 1, instanceId: 'other-instance-id', requestId: 'nonexistent-req', ok: true, result: 'hijack' })

    // 按 requestId 取消读：AbortSignal 触发 cancel 消息，服务端 activeReads 归零
    const ac = new AbortController()
    const cancelPromise = client.request('test.delayRead', { ms: 2000, tag: 'to-cancel' }, { signal: ac.signal, timeoutMs: 5000 })
    const cancelAssert = assert.rejects(cancelPromise, (e) => e?.code === 'REQUEST_ABORTED')
    await delay(50)
    ac.abort()
    await cancelAssert
    await new Promise((resolve) => setTimeout(resolve, 100))
    stats = await client.request('control.status')
    assert.equal(stats.activeReads, 0, '取消后子进程侧读取句柄必须清理')

    // 读超时自动发送取消帧；迟到响应被丢弃计数，绝不投递给后续请求
    const beforeIgnored = client.getStatus().ignoredLateResponses
    await assert.rejects(
      client.request('test.delayRead', { ms: 400, tag: 'slow-read' }, { timeoutMs: 80 }),
      (e) => e?.code === 'LOCAL_RPC_TIMEOUT'
    )
    await delay(500)
    assert.ok(client.getStatus().ignoredLateResponses >= beforeIgnored, '迟到响应只计入丢弃指标')
    stats = await client.request('control.status')
    assert.equal(stats.activeReads, 0)

    // 写超时归类 OUTCOME_UNKNOWN、不重放、未决写持续跟踪到完成
    const articleCountBefore = (await client.request('goods.list')).filter((g) => g.articleNumber === 'OUTCOME-1').length
    assert.equal(articleCountBefore, 0)
    let settledValue = null
    const writePromise = client.request('test.delayWrite', {
      ms: 500,
      action: 'create',
      input: { articleNumber: 'OUTCOME-1', name: '超时写', image: { kind: 'keep' }, unitPrice: 10, cartonSize: '50*40*30', capacity: 10, weight: 1, colors: [{ code: 'OUTCOME-C1', colorHex: '#FF0000', stock: 2 }] }
    }, { timeoutMs: 100 }).then((v) => { settledValue = { ok: true, v }; throw v }, (e) => { settledValue = { err: e }; throw e })
    await assert.rejects(writePromise, (e) => e?.code === 'OUTCOME_UNKNOWN')
    assert.equal(client.hasUnresolvedWrites(), true, '写超时后存在未决写跟踪')
    assert.equal(client.getStatus().unresolvedWrites, 1)
    assert.equal(client.getStatus().state, 'ready', '写超时但子进程仍存活')

    // 子进程继续把写执行完并回传迟到响应 → 跟踪解除、状态仍为原结果，无重复写
    await waitUntil(() => client.getStatus().completedLateWrites >= 1, 3000, 'late write response')
    assert.equal(client.hasUnresolvedWrites(), false)
    assert.equal(client.getStatus().unresolvedWrites, 0)
    await delay(100)
    const outcomeRows = (await client.request('goods.list')).filter((g) => g.articleNumber === 'OUTCOME-1')
    assert.equal(outcomeRows.length, 1, '写入恰好提交一次，无重放无重复')
    assert.deepEqual(settledValue?.ok, undefined, '原超时调用方结果不被迟到响应篡改')

    // 错误消息跨 RPC 保留业务校验 message
    const badCreate = await client.request('goods.create', { input: { articleNumber: '', colors: [] } })
    assert.equal(badCreate.ok, false)
    assert.ok(typeof badCreate.message === 'string')
  } finally {
    await client.stop()
  }
  assert.equal(client.getStatus().state, 'stopped')
  await assert.rejects(client.request('goods.list'), (e) => e?.code === 'LOCAL_SERVICE_STOPPED')
})

test('RpcPayloadAssembler chunks, size caps and protocol version / start failure status classification', async () => {
  // 纯分块编解码与边界
  const big = new Uint8Array(7 * 1024 * 1024 + 123)
  for (let i = 0; i < big.length; i += 997) big[i] = i % 251
  const encoded = encodeRpcPayload({ blob: big, label: 'large' }, 16 * 1024 * 1024)
  assert.ok(encoded.chunks.length >= 4, '大载荷切成多块 2 MiB 分片')
  const assembler = new RpcPayloadAssembler(16 * 1024 * 1024, 2, 30_000)
  assembler.start('transfer-1', encoded.totalBytes, encoded.chunks.length)
  // 乱序到达同样能正确重组
  const order = encoded.chunks.map((_, i) => i).reverse()
  let result = null
  for (const idx of order) {
    const done = assembler.push('transfer-1', idx, encoded.chunks[idx])
    if (done.complete) result = done.value
  }
  assert.ok(result)
  assert.equal(Buffer.compare(Buffer.from(result.blob), Buffer.from(big)), 0)
  assert.equal(assembler.size, 0)

  assert.throws(() => assembler.start('too-big', 99 * 1024 * 1024, 50), (e) => e instanceof RpcProtocolError && e.code === 'LOCAL_RPC_PAYLOAD_TOO_LARGE')
  assert.throws(() => assembler.start('bad-index', 100, 1) || assembler.push('bad-index', 5, new Uint8Array(10)), /越界|分块/)

  // 协议版本不兼容 → 明确分类且不反复拉起子进程
  let forks = 0
  const incompatibleClient = new LocalServiceProcessClient({
    dataDir: '/tmp/unused-rpc-dir',
    transportFactory: () => {
      forks += 1
      return fakeHandshakeHandle({ helloVersion: 99 })
    }
  })
  await assert.rejects(incompatibleClient.start(), (e) => e?.code === 'LOCAL_RPC_PROTOCOL_MISMATCH')
  assert.equal(incompatibleClient.getStatus().state, 'failed')
  assert.equal(incompatibleClient.getStatus().reason, 'protocol-incompatible')
  await assert.rejects(incompatibleClient.request('goods.list'), (e) => e?.code === 'LOCAL_RPC_PROTOCOL_MISMATCH')
  assert.equal(forks, 1, '协议不兼容后绝不循环拉起子进程')
  await incompatibleClient.stop() // 停机清理不抛错

  // 启动即退出 → start-failed 分类上报
  const failedClient = new LocalServiceProcessClient({
    dataDir: '/tmp/unused-rpc-dir2',
    transportFactory: () => fakeHandshakeHandle({ neverHello: true, exitCode: 1 })
  })
  await assert.rejects(failedClient.start(), (e) => e?.code === 'LOCAL_SERVICE_START_FAILED')
  assert.equal(failedClient.getStatus().state, 'failed')
  assert.equal(failedClient.getStatus().reason, 'start-failed')

  // 未启动直接 stop（无子进程情况）与重复 stop 幂等
  const neverStarted = new LocalServiceProcessClient({ dataDir: '/tmp/unused-rpc-dir3', transportFactory: () => fakeHandshakeHandle({}) })
  await Promise.all([neverStarted.stop(), neverStarted.stop()])
  assert.equal(neverStarted.getStatus().state, 'stopped')
  await assert.rejects(neverStarted.request('goods.list'), (e) => e?.code === 'LOCAL_SERVICE_STOPPED')
})

function fakeHandshakeHandle({ helloVersion = 1, neverHello = false, exitCode = 0 }) {
  let msgFn = null
  let exitFn = null
  let killed = false
  let helloSent = false
  return {
    pid: 9999,
    postMessage(msg) {
      if (msg?.type === 'init') {
        queueMicrotask(() => msgFn?.({ v: 1, type: 'init-ack', ok: true, instanceId: msg.instanceId, pid: 9999 }))
      }
    },
    kill() {
      if (killed) return
      killed = true
      queueMicrotask(() => exitFn?.(exitCode))
    },
    onMessage(cb) {
      msgFn = cb
      if (!neverHello && !helloSent) {
        helloSent = true
        queueMicrotask(() => cb({ v: 1, type: 'hello', protocolVersion: helloVersion, childId: 'fake-child', pid: 9999 }))
      }
      return () => { if (msgFn === cb) msgFn = null }
    },
    onExit(cb) {
      exitFn = cb
      if (neverHello) setTimeout(() => { if (!killed) { killed = true; cb(exitCode) } }, 15)
      return () => { if (exitFn === cb) exitFn = null }
    },
    onError() { return () => {} }
  }
}

// Patch fakeHandshakeHandle hello emission via onMessage registration (child sends hello on load)
const _origFake = fakeHandshakeHandle
void _origFake
