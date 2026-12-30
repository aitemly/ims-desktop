import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'


function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : (crc >>> 1)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])))
  return Buffer.concat([length, typeBytes, data, crc])
}

function makeValidPng(seed) {
  const width = 3, height = 2, rowLength = width * 3 + 1
  const raw = Buffer.alloc(rowLength * height, 0)
  for (let r = 0; r < height; r += 1) {
    for (let c = 0; c < width; c += 1) {
      const o = r * rowLength + 1 + c * 3
      raw[o] = (seed * 50 + c) % 256
      raw[o + 1] = (seed * 80 + r * 40) % 256
      raw[o + 2] = 200
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Uint8Array.from(Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]))
}

function localInput(articleNumber, overrides = {}) {
  return {
    articleNumber,
    name: `Name ${articleNumber}`,
    image: { kind: 'remove' },
    unitPrice: 10.5,
    cartonSize: '10*20*30',
    volume: 0.006,
    capacity: 10,
    weight: 0.25,
    colors: [
      { code: `${articleNumber}-A`, colorName: 'Black', colorHex: '#111111', stock: 3, unitPrice: 10.5, weight: 0.25 },
      { code: `${articleNumber}-B`, colorName: 'White', colorHex: '#eeeeee', stock: 2, unitPrice: 12, weight: 0.5 }
    ],
    ...overrides
  }
}

/**
 * 共享货品契约测试：本地与远端实现跑同一组用例，但按实现传入真实来源上下文。
 * @param {string} label
 * @param {() => Promise<object>|object} setup 每次测试返回干净的后端 GoodsDataAccess
 * @param {{ source?: 'local'|'remote', supportsUndo?: boolean, verifyImageCompensation?: (beforeFiles: string[]|null) => Promise<void> | void, listImageFiles?: () => Promise<string[]>|string[] }} [options]
 */
function registerSharedContract(label, setup, options = {}) {
  const source = options.source ?? 'remote'
  function context(generation = 0) {
    return { source, generation, undoContextId: '11111111-1111-4111-8111-111111111111' }
  }

  test(`${label}: create, aggregate update, stock and single delete`, async () => {
    const access = await setup()
    const created = await access.create(context(), localInput('CON-1'))
    assert.equal(created.ok, true)
    assert.equal(created.goods.articleNumber, 'CON-1')
    assert.equal(created.goods.colors.length, 2)
    assert.equal(created.goods.stock, 5)

    const updatedInput = localInput('CON-1', {
      name: 'Renamed',
      unitPrice: 11,
      colors: [
        { id: created.goods.colors[0].id, code: 'CON-1-A', colorName: 'Black', colorHex: '#111111', stock: 8, unitPrice: 11, weight: 0.25 },
        { code: 'CON-1-C', colorName: 'Blue', colorHex: '#123456', stock: 4, unitPrice: 11, weight: 0.25 }
      ]
    })
    const updated = await access.update(context(), created.goods.id, updatedInput)
    assert.equal(updated.ok, true)
    assert.equal(updated.goods.name, 'Renamed')
    assert.equal(updated.goods.colors.length, 2)
    assert.equal(updated.goods.colors[1].code, 'CON-1-C')
    assert.equal(updated.goods.stock, 12)

    const stocked = await access.updateStock(context(), created.goods.id, [
      { id: updated.goods.colors[0].id, stock: 10 },
      { id: updated.goods.colors[1].id, stock: 6 }
    ])
    assert.equal(stocked.ok, true)
    assert.equal(stocked.goods.stock, 16)

    await access.remove(context(), created.goods.id)
    assert.deepEqual(await access.list(context()), [])
  })

  test(`${label}: search, sort, page clamp and carton sizes`, async () => {
    const access = await setup()
    await access.create(context(), localInput('ALPHA-10', { cartonSize: '20*10*2' }))
    await access.create(context(), localInput('ALPHA-2', { cartonSize: '10*10*2' }))
    await access.create(context(), localInput('OTHER', { cartonSize: '20*10*2' }))

    const page = await access.listPage(context(), { page: 1, pageSize: 2, keyword: 'ALPHA', sort: { field: 'articleNumber', order: 'asc' } })
    assert.equal(page.total, 2)
    assert.deepEqual(page.items.map((item) => item.articleNumber), ['ALPHA-10', 'ALPHA-2'])
    assert.equal(page.overview.total, 3)
    assert.equal(page.overview.stock, 15)
    assert.equal(page.overview.totalValueCents, '16650')

    const last = await access.listPage(context(), { page: 99, pageSize: 2 })
    assert.equal(last.page, 2)
    assert.deepEqual(await access.listCartonSizes(context()), ['10*10*2', '20*10*2'])
  })

  test(`${label}: batch delete removes only requested records`, async () => {
    const access = await setup()
    const first = await access.create(context(), localInput('DEL-A'))
    const second = await access.create(context(), localInput('DEL-B'))
    await access.create(context(), localInput('DEL-C'))
    await access.removeMany(context(), [first.goods.id, first.goods.id, second.goods.id])
    assert.deepEqual((await access.list(context())).map((item) => item.articleNumber), ['DEL-C'])
  })

  test(`${label}: decimal precision, overview valuation and immutable identifiers`, async () => {
    const access = await setup()
    const tag = `P${Math.random().toString(36).slice(2, 7).toUpperCase()}`
    const article = `${tag}-PREC`
    const baselineOverview = await access.listPage(context(), { page: 1, pageSize: 1 })
    const baseStock = baselineOverview.overview.stock
    const baseCents = BigInt(baselineOverview.overview.totalValueCents)

    const created = await access.create(context(), localInput(article, {
      unitPrice: 19.99,
      weight: 0.1234,
      cartonSize: '11*22*33',
      capacity: 7,
      colors: [
        { code: `${article}-A`, colorName: 'A', colorHex: '#112233', stock: 7, unitPrice: 19.99, weight: 0.1234 },
        { code: `${article}-B`, colorName: 'B', colorHex: '#445566', stock: 5, unitPrice: 19.99, weight: 0.1234 }
      ]
    }))
    assert.equal(created.ok, true, created.ok ? '' : created.message)
    const page = await access.listPage(context(), { page: 1, pageSize: 10, keyword: article })
    assert.equal(page.total, 1)
    assert.equal(page.overview.stock - baseStock, 12, 'stock overview reflects exact color sum delta')
    assert.equal(BigInt(page.overview.totalValueCents) - baseCents, 12n * 1999n, 'totalValueCents string stays exact integer cents')

    const changedId = await access.update(context(), created.goods.id, localInput(`${article}-X`, {
      image: { kind: 'keep' },
      colors: created.goods.colors.map((c) => ({ id: c.id, code: c.code, colorName: c.colorName, colorHex: c.colorHex, stock: c.stock, unitPrice: c.unitPrice, weight: c.weight }))
    }))
    assert.equal(changedId.ok, false, 'articleNumber must be immutable on update')

    const dupArticle = await access.create(context(), localInput(article))
    assert.equal(dupArticle.ok, false)
    const dupCode = await access.create(context(), localInput(`${article}-DUP`, {
      colors: [
        { code: `${article}-C`, colorName: 'A', colorHex: '#111111', stock: 1, unitPrice: 5, weight: 0.1 },
        { code: `${article}-C`, colorName: 'B', colorHex: '#222222', stock: 2, unitPrice: 5, weight: 0.1 }
      ]
    }))
    assert.equal(dupCode.ok, false)

    const untouched = (await access.list(context())).find((g) => g.articleNumber === article)
    assert.ok(untouched, 'original goods still present after conflicts')
    assert.equal(untouched.name, created.goods.name)
  })

  test(`${label}: image replace and failed write leave no orphan local files`, async () => {
    const access = await setup()
    const article = `IMG${Math.random().toString(36).slice(2, 8).toUpperCase()}`
    const filesBefore = options.listImageFiles ? await options.listImageFiles() : null
    const pngA = makeValidPng(1)
    const pngB = makeValidPng(2)

    const first = await access.create(context(), localInput(article, {
      image: { kind: 'replace', extension: 'png', data: pngA }
    }))
    assert.equal(first.ok, true, first.ok ? '' : first.message)
    if (source === 'remote') assert.match(first.goods.imageUrl, /^ims-image:\/\/remote\//)
    else assert.match(first.goods.imageUrl, /^ims-image:\/\/local\//)

    const failed = await access.create(context(), localInput(article, {
      image: { kind: 'replace', extension: 'png', data: pngB }
    }))
    assert.equal(failed.ok, false)
    const unchanged = (await access.list(context())).find((g) => g.articleNumber === article)
    assert.equal(unchanged.imageUrl, first.goods.imageUrl, 'original imageUrl unchanged after failed write')

    if (options.listImageFiles) {
      const filesAfter = await options.listImageFiles()
      const beforeSet = new Set(filesBefore ?? [])
      const afterSet = new Set(filesAfter)
      assert.ok(afterSet.size - beforeSet.size <= 1, `expected at most 1 new image file, got delta ${afterSet.size - beforeSet.size}`)
      if (options.verifyImageCompensation) await options.verifyImageCompensation(filesBefore)
    }
  })

  test(`${label}: undo isolation and behavior by capability`, async () => {
    const access = await setup()
    const article = `UND${Math.random().toString(36).slice(2, 7).toUpperCase()}`
    const first = await access.create(context(), localInput(article, {
      colors: [{ code: `${article}-A`, colorName: 'A', colorHex: '#123456', stock: 4, unitPrice: 10, weight: 0.2 }]
    }))
    assert.equal(first.ok, true)
    const colorId = first.goods.colors[0].id
    const stocked = await access.updateStock(context(), first.goods.id, [{ id: colorId, stock: 20 }])
    assert.equal(stocked.ok, true)

    const undoResult = await access.undo(context())
    if (options.supportsUndo) {
      assert.equal(undoResult.ok, true, 'undo supported on this source')
      const restored = (await access.list(context())).find((g) => g.id === first.goods.id)
      assert.equal(restored.stock, 4, 'undo restored previous stock')

      await access.remove(context(), first.goods.id)
      assert.equal((await access.list(context())).some((g) => g.id === first.goods.id), false)
      const undoDelete = await access.undo(context())
      assert.equal(undoDelete.ok, true)
      assert.equal((await access.list(context())).some((g) => g.id === first.goods.id), true, 'undo restored deleted record')
    } else {
      assert.equal(undoResult.ok, false, 'unsupported undo returns ok:false without applying changes')
      assert.equal((await access.list(context())).find((g) => g.id === first.goods.id).stock, 20)
    }
  })
}

export { registerSharedContract }
