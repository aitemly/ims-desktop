import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createTestViteServer } from './helpers/test-server.mjs'
import { createTestLocalMigrationPort } from './helpers/test-migration-port.mjs'

let vite
let computeManifestSha256
let decimalText
let sha256Hex
let buildLocalMigrationSnapshotSync
let MigrationService
let DataSourceManager

let tempRoot

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'ims-migration-test-'))
  vite = await createTestViteServer({
    root: new URL('..', import.meta.url).pathname,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom'
  })
  ;({ computeManifestSha256, decimalText, sha256Hex } = await import('@ims/local-service/migration/manifest'))
  ;({ buildLocalMigrationSnapshotSync } = await import('@ims/local-service/migration/snapshot'))
  ;({ MigrationService } = await vite.ssrLoadModule('/src/main/migration/service.ts'))
  ;({ DataSourceManager } = await vite.ssrLoadModule('/packages/adapter/src/router.ts'))
})

after(async () => {
  await vite?.close()
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
})

function localGoods() {
  return [
    {
      id: 10, articleNumber: 'LOC-1', name: '本地货品一', imageUrl: 'ims-image://local/img-a.png',
      unitPrice: 19.9, cartonSize: '10*20*30', volume: 0.006, capacity: 10, weight: 0.5, stock: 12,
      createdAt: '2026-12-20T08:00:00.000Z', updatedAt: '2026-12-21T09:30:00.000Z',
      colors: [
        { id: 100, code: 'LOC-1-B', colorName: '黑', colorNameSource: 'input', colorHex: '#000000', colorHexSource: 'input', imageUrl: 'ims-image://local/img-b.png', stock: 8, unitPrice: 19.9, weight: 0.1 },
        { id: 101, code: 'LOC-1-R', colorName: '红', colorNameSource: 'auto', colorHex: '#FF0000', colorHexSource: 'picker', imageUrl: null, stock: 4, unitPrice: 20.05, weight: 0.2 }
      ]
    },
    {
      id: 11, articleNumber: 'LOC-2', name: '本地货品二', imageUrl: 'ims-image://local/img-c.png',
      unitPrice: 5, cartonSize: '', volume: 0.0125, capacity: 0, weight: 1.2345, stock: 3,
      createdAt: '2026-12-19T07:00:00.000Z', updatedAt: '2026-12-19T07:00:00.000Z',
      colors: [
        { id: 102, code: 'LOC-2-G', colorName: '绿', colorNameSource: 'auto', colorHex: '#00AA00', colorHexSource: 'auto', imageUrl: 'ims-image://local/img-a.png', stock: 3, unitPrice: 5, weight: 1.2345 }
      ]
    }
  ]
}

function imageMap() {
  return new Map([
    ['ims-image://local/img-a.png', { bytes: Buffer.from('png-content-A-same-bytes'), contentType: 'image/png' }],
    ['ims-image://local/img-b.png', { bytes: Buffer.from('png-content-B'), contentType: 'image/png' }],
    ['ims-image://local/img-c.png', { bytes: Buffer.from('png-content-A-same-bytes'), contentType: 'image/png' }]
  ])
}

function createMetadataStore(shared) {
  return {
    load: () => shared.value ?? null,
    save: (value) => { shared.value = value }
  }
}

/** 行为贴近 Rust 服务端契约的内存迁移服务器 */
function createFakeServer(options = {}) {
  const server = {
    goods: options.existingGoods ?? 0,
    colors: options.existingColors ?? 0,
    batches: new Map(),
    createCalls: 0,
    commitCalls: 0,
    precheckCalls: 0,
    chunkPuts: [],
    imagePuts: [],
    failChunkAttempts: new Map(),
    corruptStagingLock: null,
    fault: null,
    request: null
  }
  let nextGoodsId = 5000

  const remoteBatch = (batch) => ({
    id: batch.id,
    status: batch.status,
    sourceInstanceId: batch.sourceInstanceId,
    sourceSchemaVersion: 14,
    expectedGoodsCount: batch.expectedGoodsCount,
    expectedColorCount: batch.expectedColorCount,
    expectedImageCount: batch.expectedImageCount,
    uploadedChunkCount: batch.chunks.size,
    uploadedImageCount: batch.images.size,
    errorCode: null,
    errorMessage: null,
    result: batch.result,
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:00:00Z',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    completedAt: batch.result ? '2026-12-25T00:01:00Z' : null
  })

  const ok = (value, status = 200) => ({ ok: true, value, status, requestId: 'r', etag: null })
  const bad = (status, code, message) => ({ ok: false, error: { code, message, requestId: 'r' }, status, requestId: 'r', etag: null })

  server.request = async (opts) => {
    const path = opts.path
    if (path === '/api/v1/migrations/precheck' && opts.method === 'POST') {
      server.precheckCalls += 1
      const active = [...server.batches.values()].find((b) => b.status === 'uploading' || b.status === 'ready')
      return ok({ targetEmpty: server.goods === 0 && server.colors === 0, goodsCount: server.goods, colorCount: server.colors, activeBatchId: active?.id ?? null })
    }
    if (path === '/api/v1/migrations' && opts.method === 'POST') {
      server.createCalls += 1
      if (server.goods > 0 || server.colors > 0) return bad(409, 'MIGRATION_TARGET_NOT_EMPTY', '远端非空')
      if ([...server.batches.values()].some((b) => b.status === 'uploading' || b.status === 'ready')) {
        return bad(409, 'MIGRATION_ALREADY_ACTIVE', '已有未完成批次')
      }
      const body = opts.body
      const id = crypto.randomUUID()
      const batch = {
        id,
        sourceInstanceId: body.sourceInstanceId,
        manifestSha256: body.manifestSha256,
        expectedGoodsCount: body.goodsCount,
        expectedColorCount: body.colorCount,
        expectedImageCount: body.imageCount,
        status: 'uploading',
        chunks: new Map(),
        images: new Map(),
        result: null
      }
      server.batches.set(id, batch)
      if (server.fault === 'create-unknown-after-commit') {
        server.fault = null
        throw Object.assign(new Error('create socket hang up'), { code: 'OUTCOME_UNKNOWN' })
      }
      return ok(remoteBatch(batch), 201)
    }
    if (path.startsWith('/api/v1/migrations/')) {
      const parts = path.split('/')
      const batchId = parts[4]
      const batch = server.batches.get(batchId)
      if (!batch) return bad(404, 'NOT_FOUND', '批次不存在')
      if (parts.length === 5 && opts.method === 'GET') return ok(remoteBatch(batch))
      if (parts.length === 5 && opts.method === 'DELETE') {
        if (batch.status === 'completed') return bad(409, 'MIGRATION_STATE_CONFLICT', '已完成不能取消')
        server.batches.delete(batchId)
        return { ok: true, value: undefined, status: 204, requestId: 'r', etag: null }
      }
      if (parts[5] === 'chunks' && opts.method === 'PUT') {
        const number = Number(parts[6])
        server.chunkPuts.push(number)
        const failKey = `chunk-${number}`
        const remainingFails = server.failChunkAttempts.get(failKey) ?? 0
        if (remainingFails > 0) {
          server.failChunkAttempts.set(failKey, remainingFails - 1)
          throw Object.assign(new Error('connection reset'), { code: 'OUTCOME_UNKNOWN' })
        }
        if (server.corruptStagingLock) await server.corruptStagingLock.promise
        if (batch.chunks.has(number)) return ok({
          chunkNumber: number,
          sha256: batch.chunks.get(number).sha256,
          goodsCount: batch.chunks.get(number).goodsCount,
          colorCount: batch.chunks.get(number).colorCount
        })
        if (number !== batch.chunks.size) return bad(422, 'INVALID_INPUT', 'chunk 不连续')
        if (opts.contentSha256 !== sha256Hex(Buffer.from(opts.rawBody))) return bad(422, 'INVALID_INPUT', '缺少或不匹配 X-Content-SHA256')
        const bytes = Buffer.from(opts.rawBody)
        const lines = bytes.toString('utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
        batch.chunks.set(number, {
          sha256: sha256Hex(bytes),
          goodsCount: lines.length,
          colorCount: lines.reduce((sum, item) => sum + item.colors.length, 0),
          bytes
        })
        batch.status = batch.chunks.size > 0 && batch.images.size === batch.expectedImageCount ? 'ready' : 'uploading'
        const row = batch.chunks.get(number)
        return ok({ chunkNumber: number, sha256: row.sha256, goodsCount: row.goodsCount, colorCount: row.colorCount })
      }
      if (parts[5] === 'images' && opts.method === 'PUT') {
        const imageId = parts[6]
        server.imagePuts.push(imageId)
        const raw = Buffer.from(opts.rawBody)
        if (opts.contentSha256 !== sha256Hex(raw)) return bad(422, 'INVALID_INPUT', '缺少或不匹配 X-Content-SHA256')
        if (batch.images.has(imageId)) return ok({ id: imageId, url: `/api/v1/images/${imageId}` })
        const bytes = raw
        batch.images.set(imageId, { sha256: sha256Hex(bytes), sizeBytes: bytes.length, bytes })
        batch.status = batch.chunks.size > 0 && batch.images.size === batch.expectedImageCount ? 'ready' : 'uploading'
        return ok({ id: imageId, url: `/api/v1/images/${imageId}` })
      }
      if (parts[5] === 'commit' && opts.method === 'POST') {
        server.commitCalls += 1
        if (server.fault === 'commit-unknown-no-commit') {
          server.fault = null
          throw Object.assign(new Error('commit timeout'), { code: 'OUTCOME_UNKNOWN' })
        }
        if (batch.status === 'completed') return ok(remoteBatch(batch))
        if (batch.chunks.size === 0 && batch.expectedGoodsCount > 0) return bad(409, 'MIGRATION_INCOMPLETE', '缺少分片')
        if (batch.images.size !== batch.expectedImageCount) return bad(409, 'MIGRATION_INCOMPLETE', '缺少图片')
        if (server.fault === 'commit-unknown-after-commit') {
          server.fault = null
          batch.status = 'completed'
          batch.result = { resultVersion: 1, goodsCount: batch.expectedGoodsCount, colorCount: batch.expectedColorCount, imageCount: batch.expectedImageCount, manifestSha256: batch.manifestSha256 }
          server.goods = batch.expectedGoodsCount
          server.colors = batch.expectedColorCount
          throw Object.assign(new Error('commit response lost'), { code: 'OUTCOME_UNKNOWN' })
        }
        batch.status = 'completed'
        batch.result = {
          resultVersion: 1,
          goodsCount: batch.expectedGoodsCount,
          colorCount: batch.expectedColorCount,
          imageCount: batch.expectedImageCount,
          manifestSha256: batch.manifestSha256
        }
        server.goods = batch.expectedGoodsCount
        server.colors = batch.expectedColorCount
        return ok(remoteBatch(batch))
      }
    }
    if (path === '/api/v1/goods' && (!opts.method || opts.method === 'GET')) {
      return ok({
        items: [], total: server.goods, page: 1, pageSize: 1,
        overview: { total: server.goods, stock: 0, colors: server.colors, stockVolume: null, stockCartons: null, totalValueCents: '0' }
      })
    }
    throw new Error(`Unhandled fake request: ${opts.method} ${path}`)
  }

  return server
}

function createServiceDeps(server, dir, sharedMeta, overrides = {}) {
  const images = imageMap()
  const meta = createMetadataStore(sharedMeta)
  const localPort = createTestLocalMigrationPort({
    goods: () => localGoods(),
    readImageSync: (url) => images.get(url) ?? null,
    stagingRootDir: join(dir, 'staging'),
    sourceInstanceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    pointerStore: meta
  })
  return {
    local: localPort,
    getActiveSource: () => 'local',
    getRemoteClient: async () => ({ request: (opts) => server.request(opts) }),
    getTargetKey: () => 'https://migration-test.local',
    sleep: async () => {},
    ...overrides
  }
}

test('canonical manifest hash matches the server cross-language vector and decimal formatting is exact', () => {
  const imageId = '6f0b2c7f-96b6-4bd7-a1e4-6a0c04ddaf51'
  const hash = computeManifestSha256({
    sourceSchemaVersion: 14,
    goodsCount: 1,
    colorCount: 1,
    imageCount: 1,
    chunks: [{ chunkNumber: 0, sha256: sha256Hex(Buffer.from('chunk-0')), goodsCount: 1, colorCount: 1 }],
    images: [{ imageId, sha256: sha256Hex(Buffer.from('image-a')), sizeBytes: 123 }]
  })
  assert.equal(hash, 'b8ca7136b2650e2a607d1659fcd96dba6091818a83a9deb8ec3f86046dbff3a9')
  assert.equal(decimalText(19.9, 2, '单价'), '19.9')
  assert.equal(decimalText(0, 2, '单价'), '0')
  assert.equal(decimalText(1.2345, 4, '重量'), '1.2345')
  assert.throws(() => decimalText(1.23456, 4, '重量'), /小数位数/)
})

test('snapshot builder dedupes identical image bytes and packs contiguous verifiable NDJSON chunks', async () => {
  const dir = await mkdtemp(join(tempRoot, 'snap-'))
  const source = localGoods()
  const stagingDir = join(dir, 'snap1')
  const { manifest } = buildLocalMigrationSnapshotSync({
    goods: source,
    sourceInstanceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    stagingDir,
    readImageSync: (url) => imageMap().get(url) ?? null
  })
  // img-a 与 img-c 内容完全相同 → 去重为 2 个唯一图片文件（A 内容 + B 内容）
  assert.equal(manifest.imageCount, 2)
  assert.equal(manifest.goodsCount, 2)
  assert.equal(manifest.colorCount, 3)
  assert.equal(manifest.chunks.length, 1)
  assert.match(manifest.manifestSha256, /^[0-9a-f]{64}$/)

  // 500 件上限装箱检查
  const many = Array.from({ length: 502 }, (_, index) => ({
    ...localGoods()[1],
    id: 1000 + index,
    articleNumber: `BULK-${index}`,
    imageUrl: null,
    colors: [{ ...localGoods()[1].colors[0], imageUrl: null, code: `BULK-C-${index}` }]
  }))
  const bulk = buildLocalMigrationSnapshotSync({
    goods: many,
    sourceInstanceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    stagingDir: join(dir, 'bulk'),
    readImageSync: () => null
  })
  assert.equal(bulk.manifest.chunks.length, 2)
  assert.equal(bulk.manifest.chunks[0].goodsCount, 500)
  assert.equal(bulk.manifest.chunks[1].goodsCount, 2)
  assert.deepEqual(bulk.manifest.chunks.map((chunk) => chunk.chunkNumber), [0, 1])
})

test('happy path migrates through staging, verifies catalog, and cleans local temporary state', async () => {
  const dir = await mkdtemp(join(tempRoot, 'happy-'))
  const server = createFakeServer()
  const meta = {}
  const service = new MigrationService(createServiceDeps(server, dir, meta))
  assert.equal(await service.switchBlockReason(), null)

  const pre = await service.precheck()
  assert.equal(pre.ok, true)
  assert.equal(pre.value.targetEmpty, true)
  assert.equal(pre.value.localGoodsCount, 2)
  assert.equal(pre.value.localColorCount, 3)
  assert.equal(pre.value.localImageCount, 3)

  const started = await service.start()
  assert.equal(started.ok, true, JSON.stringify(started))
  assert.equal(started.value.phase, 'completed')
  assert.equal(started.value.percent, 100)
  assert.deepEqual(started.value.result, { goodsCount: 2, colorCount: 3, imageCount: 2 })
  assert.equal(server.createCalls, 1)
  assert.equal(server.commitCalls, 1)
  assert.equal(meta.value, null, 'finished migration clears persisted batch pointer')
  assert.equal(await service.switchBlockReason(), null)
  assert.equal(readdirSync(join(dir, 'staging')).length, 0, 'snapshot staging subdirectory removed on completion')
})

test('refuses non-local active source or non-empty remote before creating any batch', async () => {
  const dir = await mkdtemp(join(tempRoot, 'guards-'))
  const server = createFakeServer({ existingGoods: 3, existingColors: 3 })
  let activeSource = 'remote'
  const service = new MigrationService(createServiceDeps(server, dir, {}, {
    getActiveSource: () => activeSource
  }))
  assert.equal((await service.precheck()).code, 'MIGRATION_SOURCE_NOT_LOCAL')
  assert.equal((await service.start()).code, 'MIGRATION_SOURCE_NOT_LOCAL')
  assert.equal(server.createCalls, 0)

  activeSource = 'local'
  const pre = await service.precheck()
  assert.equal(pre.value.targetEmpty, false)
  const started = await service.start()
  assert.equal(started.ok, false)
  assert.equal(started.code, 'MIGRATION_TARGET_NOT_EMPTY')
  assert.equal(server.createCalls, 0)
})

test('idempotent retries, restart resume from staging, and switch blocker integration', async () => {
  const dir = await mkdtemp(join(tempRoot, 'resume-'))
  const server = createFakeServer()
  const sharedMeta = {}

  // 1) 第一批服务在 chunk 0 三次尝试均失败，留下可恢复指针与暂存快照
  server.failChunkAttempts.set('chunk-0', 3)
  const service1 = new MigrationService(createServiceDeps(server, dir, sharedMeta))
  const first = await service1.start()
  assert.equal(first.ok, false)
  assert.equal((await service1.getState()).phase, 'failed')
  assert.equal((await service1.getState()).canResume, true)
  assert.ok(sharedMeta.value, 'unfinished pointer persisted in metadata')

  // 2) 模拟应用重启：新建实例共享同一 SQLite 指针与暂存目录
  server.failChunkAttempts.clear()
  const service2 = new MigrationService(createServiceDeps(server, dir, sharedMeta))
  assert.ok((await service2.getState()).batchId)
  assert.equal((await service2.getState()).canResume, true)
  assert.equal(await service2.switchBlockReason() !== null, true)

  // 接入真实 DataSourceManager 验证切换屏障被迁移阻塞
  const fakeGoods = { list: () => [] }
  const manager = await DataSourceManager.create({
    backends: { local: fakeGoods, remote: fakeGoods },
    persistence: { loadActive: () => 'local', saveActive: () => {} },
    switchBlocker: () => service2.switchBlockReason()
  })
  await assert.rejects(() => manager.switchSource('remote'), { code: 'DATA_SOURCE_BUSY' })

  // 3) 故障恢复后继续迁移：POST 建批次总共只调用 1 次，已传图片按 progress 去重
  const resumed = await service2.start()
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.value.phase, 'completed')
  assert.equal(server.createCalls, 1)
  assert.equal(server.commitCalls, 1)
  assert.equal(await service2.switchBlockReason(), null)
  await manager.switchSource('remote')
  assert.equal(manager.getState().active, 'remote')
})

test('POST create OUTCOME_UNKNOWN recovers active batch ID instead of creating a second batch', async () => {
  const dir = await mkdtemp(join(tempRoot, 'create-unknown-'))
  const server = createFakeServer()
  server.fault = 'create-unknown-after-commit'
  const service = new MigrationService(createServiceDeps(server, dir, {}))
  const result = await service.start()
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(server.createCalls, 1, 'must never POST a second batch after ambiguous create')
})

test('commit OUTCOME_UNKNOWN never blind-retries and reconciles via batch query', async () => {
  const dir = await mkdtemp(join(tempRoot, 'commit-unknown-'))
  // 情况 A：服务端实际已提交但响应丢失 → 自动通过 GET 核对完成，commit POST 只发一次
  const serverA = createFakeServer()
  serverA.fault = 'commit-unknown-after-commit'
  const serviceA = new MigrationService(createServiceDeps(serverA, dir + '/a', {}))
  const resultA = await serviceA.start()
  assert.equal(resultA.ok, true)
  assert.equal(resultA.value.phase, 'completed')
  assert.equal(serverA.commitCalls, 1)

  // 情况 B：服务端未执行 commit 且响应丢失 → 报告 OUTCOME_UNKNOWN 不报告成功；查询核对后再续传提交
  const serverB = createFakeServer()
  serverB.fault = 'commit-unknown-no-commit'
  const serviceB = new MigrationService(createServiceDeps(serverB, dir + '/b', {}))
  const resultB = await serviceB.start()
  assert.equal(resultB.ok, false)
  assert.equal(resultB.code, 'OUTCOME_UNKNOWN')
  assert.equal((await serviceB.getState()).phase, 'failed')
  assert.equal(serverB.batches.size, 1)

  const reconciled = await serviceB.reconcile()
  assert.equal(reconciled.ok, true)
  assert.equal((await serviceB.getState()).phase, 'idle')
  const resumed = await serviceB.start()
  assert.equal(resumed.ok, true)
  assert.equal(resumed.value.phase, 'completed')
  assert.equal(serverB.commitCalls, 2, 'only user-initiated follow-up after query issues second commit')
})

test('cancel cleans local staging and unlocks switching; lost staging refuses fake resume', async () => {
  const dir = await mkdtemp(join(tempRoot, 'cancel-lost-'))
  // 先制造一个失败可恢复批次
  const server = createFakeServer()
  server.failChunkAttempts.set('chunk-0', 99)
  const sharedMeta = {}
  const service = new MigrationService(createServiceDeps(server, dir, sharedMeta))
  await service.start()
  assert.equal(await service.switchBlockReason() !== null, true)

  const cancelled = await service.cancel()
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.value.phase, 'cancelled')
  assert.equal(cancelled.value.switchBlocked, false)
  assert.equal(sharedMeta.value, null)
  assert.equal(server.batches.size, 0, 'cancelled on remote via DELETE')

  // 再制造一个未完成批次并人为删除本地暂存目录 → 重启实例拒绝假装续传
  server.failChunkAttempts.set('chunk-0', 99)
  const sharedMeta2 = {}
  const firstService = new MigrationService(createServiceDeps(server, dir, sharedMeta2))
  await firstService.start()
  const pointer = JSON.parse(sharedMeta2.value)
  await rm(join(dir, 'staging', pointer.snapshotId), { recursive: true, force: true })

  server.failChunkAttempts.clear()
  const restarted = new MigrationService(createServiceDeps(server, dir, sharedMeta2))
  assert.equal((await restarted.getState()).canResume, false)
  const lostResult = await restarted.start()
  assert.equal(lostResult.ok, false)
  assert.equal(lostResult.code, 'MIGRATION_STAGING_LOST')
  assert.equal(server.batches.size, 0, 'remote orphan batch cancelled instead of fake resume')
  assert.equal(await restarted.switchBlockReason(), null)
})

test('switch waits for one async pointer read and fails closed on storage errors', async () => {
  let reads = 0
  let rejectRead
  const pending = new Promise((_, reject) => { rejectRead = reject })
  const service = new MigrationService({
    local: { loadMigrationPointer() { reads += 1; return pending } },
    getTargetKey: () => 'https://migration-test.local'
  })
  const reason = service.switchBlockReason()
  const ready = service.getState()
  assert.equal(reads, 1)
  rejectRead(new Error('unavailable'))
  await assert.rejects(ready, /unavailable/)
  assert.match(await reason, /无法读取/)
})
