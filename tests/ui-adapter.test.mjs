import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTestViteServer } from './helpers/test-server.mjs'
import { IMPORT_FIELDS, OUTCOME_UNKNOWN_MESSAGE } from '@ims/contracts'
import { normalizeInvokeError } from '../src/preload/invoke-error.ts'
import { createMockAdapterClient, createMockService } from '@ims/mock-service'
import {
  buildGoodsInput,
  imageExtensionFromName,
  validateGoodsDraftForSubmit
} from '../apps/ui/src/model/goods-payload.ts'
import {
  extractSwitchErrorMessage,
  goodsErrorFocusSelector,
  mapImportError,
  mapSaveError
} from '../apps/ui/src/model/errors.ts'

const BASE_COLOR = { colorName: '红', colorNameSource: 'input', colorHex: '#C81020', colorHexSource: 'input', unitPrice: 12.5, weight: 0.3 }

function validInput(articleNumber, overrides = {}) {
  return {
    articleNumber,
    name: `货品 ${articleNumber}`,
    unitPrice: 12.5,
    cartonSize: '30*20*10',
    volume: 0.006,
    capacity: 10,
    weight: 0.3,
    image: { kind: 'keep' },
    colors: [{ ...BASE_COLOR, code: `${articleNumber}-A`, stock: 4 }],
    ...overrides
  }
}

test('mock service goods CRUD, pagination overview and immutable snapshots match business semantics', async () => {
  const mock = createMockService({ seedDefaultGoods: false })
  const { goods } = mock.client.business

  const dup1 = await goods.create(validInput('M-1'))
  assert.equal(dup1.ok, true)
  const dupArticle = await goods.create(validInput('M-1'))
  assert.equal(dupArticle.ok, false)
  assert.equal(dupArticle.message, '货号已存在')

  const dupColor = await goods.create(validInput('M-2', {
    colors: [
      { ...BASE_COLOR, code: 'C-DUP', stock: 2 },
      { ...BASE_COLOR, code: 'C-DUP', stock: 3 }
    ]
  }))
  assert.equal(dupColor.ok, false)
  assert.equal(dupColor.message, '颜色编码重复')

  await goods.create(validInput('M-2', {
    image: { kind: 'replace', extension: 'png', data: Uint8Array.from([137, 80, 78, 71]) },
    colors: [{ ...BASE_COLOR, code: 'M-2-A', stock: 6, unitPrice: 20 }]
  }))
  const listed = await goods.list()
  assert.equal(listed.length, 2)
  const m2 = listed.find((g) => g.articleNumber === 'M-2')
  assert.match(m2.imageUrl, /^data:image\/png;base64,/)

  // 外部修改返回对象不能污染 Mock 内部存储
  listed[0].name = 'MUTATED'
  listed[0].colors[0].stock = 9999
  const fresh = await goods.list()
  assert.notEqual(fresh[0].name, 'MUTATED')
  assert.notEqual(fresh[0].colors[0].stock, 9999)

  // 搜索过滤 page.total 变化而 overview 仍为全局口径
  const page = await goods.listPage({ page: 1, pageSize: 10, keyword: 'M-1' })
  assert.equal(page.total, 1)
  assert.equal(page.overview.total, 2)

  // updateStock + undo 与 remove + undo 完整恢复
  const stocked = await goods.updateStock(m2.id, [{ id: m2.colors[0].id, stock: 25 }])
  assert.equal(stocked.ok && stocked.goods.stock, 25)
  assert.equal((await goods.undo()).ok, true)
  assert.equal((await goods.list()).find((g) => g.id === m2.id).stock, 6)

  await goods.remove(m2.id)
  assert.equal((await goods.list()).length, 1)
  const undoResult = await goods.undo()
  assert.equal(undoResult.ok, true)
  assert.equal((await goods.list()).length, 2)
  assert.equal((await goods.list()).find((g) => g.id === m2.id).imageUrl, m2.imageUrl)
})

test('mock data source switch protocol, precheck blockers and unsubscribe cleanup', async () => {
  const mock = createMockService({ remoteAvailable: true })
  const ds = mock.client.business.dataSource
  const events = []
  const unsubscribe = ds.onChanged((state) => events.push(state))

  const switched = await ds.switch({ target: 'remote' })
  assert.equal(switched.active, 'remote')
  assert.equal(switched.generation, 1)
  assert.ok(events.some((s) => s.transitioning && s.phase === 'checking'))
  assert.equal(events.at(-1).active, 'remote')
  assert.equal(mock.controls.listenerCount('dataSource.changed'), 1)

  unsubscribe()
  assert.equal(mock.controls.listenerCount('dataSource.changed'), 0)
  await ds.switch({ target: 'local' })
  assert.equal(events.length >= 2, true)
  const before = events.length
  await ds.switch({ target: 'local' }) // 同源切换幂等不广播
  assert.equal(events.length, before)

  // 通过预检查回复阻塞切换（与桌面 SwitchGuard 协议一致）
  const offPrecheck = ds.onSwitchPrecheck((req) => {
    void ds.replySwitchPrecheck({ switchRequestId: req.switchRequestId, blockers: ['表单草稿未保存'] })
  })
  await assert.rejects(() => ds.switch({ target: 'remote' }), /表单草稿未保存/)
  assert.equal((await ds.getState()).active, 'local')
  assert.equal((await ds.getState()).transitioning, false)
  offPrecheck()

  mock.controls.setRemoteAvailable(false)
  await assert.rejects(() => ds.switch({ target: 'remote' }), /远端数据暂未开放/)
  assert.equal((await ds.getState()).active, 'local')
})

test('mock auth and settings honor ApiResult codes, event order and unsubscribe counts', async () => {
  const mock = createMockService()
  const { auth, settings } = mock.client.platform
  const order = []
  const offS = settings.onChanged(() => order.push('settings'))
  const offA = auth.onStateChanged(() => order.push('auth'))

  const short = await auth.setCredentials({ username: 'alan', password: '123', confirmPassword: '123' })
  assert.equal(short.ok, false)
  assert.equal(short.error.code, 'INVALID_INPUT')

  const created = await auth.setCredentials({ username: 'alan', password: 'Fixture-12345', confirmPassword: 'Fixture-12345', enableLogin: true })
  assert.equal(created.ok, true)
  assert.deepEqual(created.value.auth, { loginEnabled: true, username: 'alan', signedIn: true })
  assert.deepEqual(order.slice(0, 2), ['settings', 'auth'], '先推 settings:changed 再推 auth:state-changed')

  await auth.logout()
  assert.deepEqual(await auth.getState(), { loginEnabled: true, username: 'alan', signedIn: false })
  const badLogin = await auth.login({ username: 'alan', password: 'wrong-pass-99' })
  assert.equal(badLogin.ok, false)
  assert.equal(badLogin.error.code, 'INVALID_CREDENTIALS')
  const goodLogin = await auth.login({ username: 'alan', password: 'Fixture-12345' })
  assert.equal(goodLogin.ok, true)

  const blockedDisable = await settings.update({ auth: { loginEnabled: false } })
  assert.equal(blockedDisable.ok, false)
  assert.equal(blockedDisable.error.code, 'INVALID_INPUT')

  const disabled = await auth.disableLogin({ currentPassword: 'Fixture-12345' })
  assert.equal(disabled.ok, true)
  assert.equal(disabled.value.settings.auth.credentialConfigured, false)
  assert.deepEqual(await auth.getState(), { loginEnabled: false })

  offS()
  offA()
  assert.equal(mock.controls.listenerCount('settings.changed'), 0)
  assert.equal(mock.controls.listenerCount('auth.stateChanged'), 0)
})

test('mock update client never fakes installable updates and failure injection supports OUTCOME_UNKNOWN', async () => {
  const mock = createMockService()
  const { goods } = mock.client.business
  const { update } = mock.client.platform

  const state = await update.getState()
  assert.equal(state.ok && state.value.supported, false)
  for (const result of [await update.check(), await update.download(), await update.install(), await update.openReleasePage()]) {
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'UPDATE_UNAVAILABLE')
  }

  mock.controls.failNext('goods.create', { code: 'OUTCOME_UNKNOWN', message: '写入结果未确认' })
  await assert.rejects(() => goods.create(validInput('OUT-1')), (err) => mapSaveError(err).unknownOutcome === true)
  // 仅注入一次，下一次正常成功
  const retry = await goods.create(validInput('OUT-1'))
  assert.equal(retry.ok, true)
})

test('mock transfer prepares/saves exports and previews/confirms imports with token lifecycle', async () => {
  const mock = createMockService()
  const { transfer } = mock.client.business

  const exported = await transfer.prepareExport({ goodsIds: [1, 2], dimension: 'goods', format: 'xlsx', fields: ['articleNumber', 'name', 'stock'] })
  assert.equal(exported.ok, true)
  assert.match(exported.value.html, /MOCK-001/)
  const saved = await transfer.saveExport(exported.value.token)
  assert.equal(saved.ok && !saved.value.canceled, true)
  assert.equal((await transfer.saveExport(exported.value.token)).ok, false, '导出令牌保存一次后失效')
  assert.equal(mock.controls.getSavedFiles().length, 1)
  assert.match(String(mock.controls.getSavedFiles()[0].content), /货号/)

  const preview = await transfer.previewImport()
  assert.equal(preview.ok, true)
  assert.ok(preview.value.token)
  assert.equal(preview.value.issues.length, 0)
  assert.equal(preview.value.rows.length, 3)
  assert.ok(preview.value.rows.every((row) => row.values.length === IMPORT_FIELDS.length))
  assert.equal(preview.value.summary.createdGoodsCount, 2)

  const beforeCount = (await mock.client.business.goods.list()).length
  const confirmed = await transfer.confirmImport(preview.value.token)
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.value.createdGoodsCount, 2)
  assert.equal((await mock.client.business.goods.list()).length, beforeCount + 2)
  assert.equal((await transfer.confirmImport(preview.value.token)).ok, false)

  // 自定义文件选择器取消返回 value: null
  const cancelled = createMockAdapterClient({ filePlatform: { openFile: async () => null } })
  assert.deepEqual(await cancelled.business.transfer.previewImport(), { ok: true, value: null })
})

test('pure form DTO builder, draft validation and error mapping helpers work without DOM or window', async () => {
  const bytesA = Uint8Array.from([1, 2, 3])
  const bytesB = Uint8Array.from([4, 5, 6])
  const fakeFileA = { name: 'Main.PNG', arrayBuffer: async () => bytesA.buffer.slice(bytesA.byteOffset, bytesA.byteOffset + bytesA.byteLength) }
  const fakeFileB = { name: 'swatch.jpg', arrayBuffer: async () => bytesB.buffer.slice(bytesB.byteOffset, bytesB.byteOffset + bytesB.byteLength) }
  const readSpy = []

  const input = await buildGoodsInput({
    name: '测试包', articleNumber: 'T-1',
    attributes: { unitPrice: '19.90', cartonSize: '10*20*30', volume: '0.006', capacity: '5', weight: '0.25' },
    colors: [
      { code: 'T-1-A', colorName: '红', colorNameSource: 'input', colorHex: '#FF0000', colorHexSource: 'input', stock: '7', unitPrice: '19.9', weight: '0.25', newImage: fakeFileB, imageRemoved: false },
      { code: 'T-1-B', colorName: '蓝', colorNameSource: 'input', colorHex: '#0000FF', colorHexSource: 'input', stock: '0', unitPrice: '19.9', weight: '0.25', newImage: null, imageRemoved: true }
    ],
    newImage: fakeFileA,
    imageRemoved: false,
    stock: 7
  }, async (file) => {
    readSpy.push(file.name)
    return file === fakeFileA ? bytesA : bytesB
  })

  assert.deepEqual(readSpy, ['Main.PNG', 'swatch.jpg'])
  assert.equal(input.image.kind, 'replace')
  assert.equal(input.image.extension, 'png')
  assert.deepEqual(Array.from(input.image.data), [1, 2, 3])
  assert.deepEqual(Array.from(input.colors[0].image.data), [4, 5, 6])
  assert.deepEqual(input.colors[1].image, { kind: 'remove' })
  assert.equal(input.unitPrice, 19.9)
  assert.equal(input.colors[0].stock, 7)
  assert.equal(imageExtensionFromName('archive.tar.GIF'), 'gif')

  const validDraft = {
    name: 'A', articleNumber: 'A-1', attributes: { unitPrice: '0', cartonSize: '', volume: '0', capacity: '0', weight: '0' },
    colors: [{ stock: '0', unitPrice: '0', weight: '0' }], newImage: null, imageRemoved: false, stock: 0
  }
  assert.equal(validateGoodsDraftForSubmit(validDraft), null)
  assert.equal(validateGoodsDraftForSubmit({ ...validDraft, colors: [] }), '请至少添加一种颜色')
  assert.equal(validateGoodsDraftForSubmit({ ...validDraft, attributes: { ...validDraft.attributes, unitPrice: ' ' } }), '数值字段不能为空，请填写 0 或具体数值')
  assert.equal(validateGoodsDraftForSubmit({ ...validDraft, stock: Number.MAX_SAFE_INTEGER + 1 }), '货品总库存超出允许范围')

  assert.deepEqual(mapSaveError(new Error('库存不足')), { message: '保存失败，请重试', unknownOutcome: false })
  assert.deepEqual(mapSaveError({ code: 'OUTCOME_UNKNOWN' }), { message: OUTCOME_UNKNOWN_MESSAGE, unknownOutcome: true })
  assert.equal(mapImportError({ code: 'OUTCOME_UNKNOWN' }), OUTCOME_UNKNOWN_MESSAGE)
  assert.equal(goodsErrorFocusSelector('货号已存在'), 'input[aria-label="货号"]')
  assert.equal(goodsErrorFocusSelector('其他错误'), null)
  assert.equal(extractSwitchErrorMessage(normalizeInvokeError(new Error("Error invoking remote method 'dataSource:switch': Error: 存在阻塞项")), 'fallback'), '存在阻塞项')
  assert.equal(extractSwitchErrorMessage(null, 'fallback'), 'fallback')
})

test('desktop adapter factory maps all nine preload bridges without touching globals', async () => {
  const vite = await createTestViteServer({
    configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom'
  })
  const { createDesktopAdapterClient } = await vite.ssrLoadModule('/src/renderer/src/desktop-adapter.ts')
  try {
  const fake = (name) => ({ __bridge: name })
  const source = {
    runtime: fake('runtime'),
    goodsApi: fake('goodsApi'),
    goodsTransferApi: fake('goodsTransferApi'),
    authApi: fake('authApi'),
    settingsApi: fake('settingsApi'),
    dataSourceApi: fake('dataSourceApi'),
    remoteApi: fake('remoteApi'),
    migrationApi: fake('migrationApi'),
    updateApi: fake('updateApi')
  }
  const client = createDesktopAdapterClient(source)
  assert.equal(client.business.goods, source.goodsApi)
  assert.equal(client.business.transfer, source.goodsTransferApi)
  assert.equal(client.business.dataSource, source.dataSourceApi)
  assert.equal(client.business.migration, source.migrationApi)
  assert.equal(client.platform.auth, source.authApi)
  assert.equal(client.platform.settings, source.settingsApi)
  assert.equal(client.platform.remote, source.remoteApi)
  assert.equal(client.platform.update, source.updateApi)
  assert.equal(client.platform.runtime, source.runtime)
  } finally { await vite.close() }
})
