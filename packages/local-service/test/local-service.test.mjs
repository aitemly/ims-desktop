import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { createLocalService } from '../src/index.ts'
import { hashPasswordSync } from '../src/password.ts'

const dirs = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), `ims-ls-${prefix}-`))
  dirs.push(dir)
  return dir
}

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
  len.writeUInt32BE(data.length)
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])))
  return Buffer.concat([len, t, data, crc])
}

function makePng(seed) {
  const w = 5, h = 4, rowLength = w * 3 + 1
  const raw = Buffer.alloc(rowLength * h, 0)
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const o = y * rowLength + 1 + x * 3
      raw[o] = (seed * 37 + x * 19) % 256
      raw[o + 1] = (seed * 53 + y * 31) % 256
      raw[o + 2] = 120
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))
  ])
}

function inputFor(article, seed = 1, overrides = {}) {
  return {
    articleNumber: article, name: `服务测试 ${article}`,
    unitPrice: 23.45, cartonSize: '25*15*10', volume: 0.00375, capacity: 12, weight: 0.45,
    image: { kind: 'replace', extension: 'png', data: makePng(seed) },
    colors: [
      { code: `${article}-A`, colorName: '正红', colorHex: '#AA1122', stock: 5, unitPrice: 23.45, weight: 0.45 },
      { code: `${article}-B`, colorName: '深蓝', colorHex: '#1122AA', stock: 7, unitPrice: 23.45, weight: 0.45 }
    ],
    ...overrides
  }
}

function pngSha(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

test('constructor has no filesystem side effects and lifecycle initialize/ready/close are deterministic', async () => {
  const base = await tempDir('lifecycle')
  const dataDir = join(base, 'nested', 'service-data')
  const service = createLocalService({ dataDir })
  assert.equal(existsSync(dataDir), false, 'constructor must not create directories')
  assert.equal(service.status, 'new')
  assert.equal(service.isOpen, false)
  assert.throws(() => service.ready(), /not ready|initialize/)
  assert.throws(() => service.database, /not ready|initialize/)
  assert.throws(() => service.listGoods(), /not ready|initialize/)

  const info1 = service.initialize()
  assert.equal(info1.schemaVersion, 14)
  assert.equal(info1.filePath, join(dataDir, 'ims-local.db'))
  assert.equal(service.status, 'ready')
  assert.equal(service.ready(), service)

  const ctx = { source: 'local', generation: 0, undoContextId: 'life' }
  const created = await service.goods.create(ctx, inputFor('LC-1'))
  assert.equal(created.ok, true)
  await service.goods.remove(ctx, created.goods.id)

  // 重复 initialize 幂等：连接不变、撤销栈保留
  const dbRef = service.database
  const info2 = service.initialize()
  assert.deepEqual(info2, info1)
  assert.equal(service.database, dbRef)
  const undoKept = await service.goods.undo(ctx)
  assert.equal(undoKept.ok, true, 'idempotent initialize keeps in-memory undo stack')

  // close 幂等且清理撤销栈；close 后操作显式报错；再 initialize 从磁盘重开
  service.close()
  service.close()
  assert.equal(service.isOpen, false)
  assert.equal(service.status, 'closed')
  assert.throws(() => service.ready())
  assert.throws(() => service.goods.list(ctx))

  service.initialize()
  assert.equal(service.isOpen, true)
  assert.equal((await service.goods.undo(ctx)).ok, false, 'undo stack starts fresh after reopen')
  assert.equal(service.listGoods().length, 1)
  service.close()
})

test('separate service instances own separate DB connections, undo stacks and image stores', async () => {
  const dirA = await tempDir('inst-a')
  const dirB = await tempDir('inst-b')
  const serviceA = createLocalService({ dataDir: dirA })
  const serviceB = createLocalService({ dataDir: dirB })
  serviceA.initialize()
  serviceB.initialize()
  try {
    assert.notEqual(serviceA.database, serviceB.database)
    const ctx = { source: 'local', generation: 0, undoContextId: 'sep' }
    await serviceA.goods.create(ctx, inputFor('ONLY-A', 1))
    assert.equal(serviceA.listGoods().length, 1)
    assert.equal(serviceB.listGoods().length, 0, 'instance B never sees instance A rows')

    // 删除 B 中不存在的数据不影响 B 撤销栈；A 的撤销只在 A 生效
    await serviceB.goods.remove(ctx, 99999)
    assert.equal((await serviceB.goods.undo(ctx)).ok, false, 'B has independent empty undo history')
    assert.equal(serviceA.listGoods().length, 1)
  } finally {
    serviceA.close()
    serviceB.close()
  }
})

test('image staging compensation cleans orphans on failed write, and delete/undo restores exact image bytes', async () => {
  const dir = await tempDir('comp')
  const service = createLocalService({ dataDir: dir })
  service.initialize()
  try {
    const ctx = { source: 'local', generation: 0, undoContextId: 'comp' }
    const first = await service.goods.create(ctx, inputFor('COMP-1', 11))
    assert.equal(first.ok, true)
    const filesBefore = readdirSync(service.images.directory).sort()
    assert.equal(filesBefore.length, 1)

    // 构造一个在暂存图片后才因数据库唯一约束失败的新增（货号冲突、携带一张不同的新图）
    const beforeCreateHashes = filesBefore.map((f) => pngSha(service.images.readSync(f).bytes))
    const failedCreate = await service.goods.create(ctx, inputFor('COMP-1', 77))
    assert.equal(failedCreate.ok, false)
    assert.deepEqual(readdirSync(service.images.directory).sort(), filesBefore, 'staged orphan image removed after failed create')
    const afterCreateHashes = filesBefore.map((f) => pngSha(service.images.readSync(f).bytes))
    assert.deepEqual(afterCreateHashes, beforeCreateHashes)

    // 更新到另一个已被占用的颜色编码触发事务失败 → 暂存新图被回收
    await service.goods.create(ctx, inputFor('COMP-2', 12))
    const filesAfterTwo = readdirSync(service.images.directory).sort()
    const comp1 = (await service.goods.list(ctx)).find((g) => g.articleNumber === 'COMP-1')
    const badUpdate = await service.goods.update(ctx, comp1.id, {
      ...inputFor('COMP-1', 88, { image: { kind: 'replace' } }),
      colors: [
        { id: comp1.colors[0].id, code: 'COMP-2-A', colorName: '冲突', colorHex: '#111111', stock: 1, unitPrice: 1, weight: 0.1 },
        { id: comp1.colors[1].id, code: comp1.colors[1].code, colorName: '原', colorHex: '#222222', stock: 1, unitPrice: 1, weight: 0.1 }
      ]
    })
    assert.equal(badUpdate.ok, false)
    assert.deepEqual(readdirSync(service.images.directory).sort(), filesAfterTwo, 'no orphan image files after failed update')

    // 删除进回收站 → 撤销完整恢复图片文件与哈希
    const mainFile = service.images.fileNameFromUrl(comp1.imageUrl)
    const hashBefore = pngSha(service.images.readSync(mainFile).bytes)
    await service.goods.remove(ctx, comp1.id)
    assert.equal(existsSync(join(service.images.directory, mainFile)), false, 'deleted image moved out of live folder')
    const undone = await service.goods.undo(ctx)
    assert.equal(undone.ok, true)
    assert.equal(pngSha(service.images.readSync(mainFile).bytes), hashBefore, 'restored image bytes match original sha256')

    // 本地服务启动时清空上次会话残留回收区
    await writeFile(join(service.images.trashDirectory, 'stale-old.png'), Buffer.from('stale'))
    service.close()
    service.initialize()
    assert.equal(existsSync(join(service.images.trashDirectory, 'stale-old.png')), false, 'stale trash cleaned at local service startup')
    service.close()
  } finally {
    service.close()
  }
})

test('migrates legacy v11 and v13 databases without treating historical auth rows as authority, and migrates legacy images on startup', async () => {
  for (const targetVersion of [11, 13]) {
    const dir = await tempDir(`legacy-v${targetVersion}`)
    const dbPath = join(dir, 'ims-local.db')
    const db = new DatabaseSync(dbPath)
    const files = [
      '001-create-app-metadata', '002-create-products', '003-add-product-attributes', '004-rename-goods',
      '005-rename-colors', '006-add-color-images', '007-add-color-hex-source', '008-add-color-name-source',
      '009-round-measurements', '010-add-carton-sizes', '011-goods-packaging', '012-create-auth-user', '013-create-app-settings'
    ]
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)')
    for (let i = 0; i < targetVersion; i += 1) {
      const mod = await import(`../src/migrations/${files[i]}.ts`)
      mod.up(db)
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(i + 1, files[i], '2026-01-01T00:00:00.000Z')
    }

    const imgName = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png'
    const legacyBytes = makePng(99)
    db.prepare(`INSERT INTO goods (id, name, article_number, image_file, unit_price_cents, carton_size, volume, capacity, weight, created_at, updated_at)
      VALUES (1, '历史货品', 'HIST-1', ?, 3456, '30*20*10', 0.006, 8, 1.2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run(imgName)
    db.prepare(`INSERT INTO goods_colors (id, goods_id, code, color_name, color_name_source, color_hex, color_hex_source, stock, unit_price_cents, weight, sort_order)
      VALUES (5, 1, 'HIST-1-A', '红', 'input', '#FF0000', 'input', 14, 3456, 1.2, 0)`).run()
    if (targetVersion === 13) {
      db.prepare('UPDATE auth_user SET username = ?, password_hash = ?, must_change_password = 0, password_version = 4 WHERE id = 1')
        .run('admin', hashPasswordSync('LegacyPass-1234'))
    }
    db.close()

    // 预置旧图片目录和垃圾回收目录
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(dir, 'product-images'), { recursive: true })
    await writeFile(join(dir, 'product-images', imgName), legacyBytes)

    const service = createLocalService({ dataDir: dir })
    // 尚未 initialize 时不读取或迁移旧库
    assert.equal(existsSync(join(dir, 'goods-images')), false)
    service.initialize()
    try {
      assert.equal(service.database.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v, 14)
      assert.equal(existsSync(join(dir, 'product-images')), false, 'legacy product-images renamed at startup')
      assert.equal(existsSync(join(dir, 'goods-images', imgName)), true)
      assert.equal(pngSha(service.images.readSync(imgName).bytes), pngSha(legacyBytes), 'migrated image bytes identical')

      const summary = service.listGoodsPage({ page: 1, pageSize: 20 })
      assert.equal(summary.total, 1)
      assert.equal(summary.overview.stock, 14)
      assert.equal(summary.overview.totalValueCents, String(14 * 3456))
      assert.equal(summary.items[0].imageUrl, `ims-image://local/${imgName}`)

      // 服务不读取本地库内历史 auth_user 作为应用锁（即便历史表有登录凭据，本地业务照常工作且无认证 API）
      assert.equal('auth' in service, false)
      assert.equal(typeof service.login, 'undefined')
      const goods = await service.goods.list({ source: 'local', generation: 0, undoContextId: 'hist' })
      assert.equal(goods.length, 1)
      assert.equal(goods[0].stock, 14)
    } finally {
      service.close()
    }
  }
})

test('batch import preview, baseline conflict detection and import write work in pure local service', async () => {
  const dir = await tempDir('batch')
  const service = createLocalService({ dataDir: dir })
  service.initialize()
  try {
    const batch = [
      { ...inputFor('BAT-1', 5, { image: { kind: 'keep' } }) },
      { ...inputFor('BAT-2', 6, { image: { kind: 'keep' } }) }
    ]
    // 去掉导入不允许的 color.image 中 replace 图片或 color id 冲突，使用空白图片
    for (const row of batch) {
      row.colors = row.colors.map((c) => ({ ...c, image: { kind: 'keep' } }))
    }
    const preview = service.previewGoodsBatch(batch)
    assert.equal(preview.summary.createdGoodsCount, 2)
      const result = await service.importGoodsBatch(batch, preview.baseline)
    assert.equal(result.createdGoodsCount, 2)
    assert.equal(service.listGoods().length, 2)

    // 基线变化后拒绝写入旧预览
    await assert.rejects(() => service.importGoodsBatch(batch, 'stale-baseline-hash'), /重新选择文件|预览/)
  } finally {
    service.close()
  }
})
