import { test } from 'node:test'
import assert from 'node:assert/strict'

function context(generation = 0) { return { source: 'remote', generation, undoContextId: '11111111-1111-4111-8111-111111111111' } }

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

function registerSharedContract(label, setup) {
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
}


export { registerSharedContract }
