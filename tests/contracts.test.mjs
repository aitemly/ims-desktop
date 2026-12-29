import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { createTestViteServer } from './helpers/test-server.mjs'
import * as contracts from '@ims/contracts'
import {
  OUTCOME_UNKNOWN_MESSAGE,
  fromApiResult,
  fromGoodsMutationResult,
  fromGoodsUndoResult,
  fromMigrationResult,
  fromRemoteResult,
  fromTransferResult,
  isOutcomeUnknownError,
  runAsContractResult,
  toApiFailure,
  toContractError
} from '@ims/contracts'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tempRoots = []

after(async () => {
  for (const dir of tempRoots) await rm(dir, { recursive: true, force: true })
})

async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

test('Electron preload boundary strips nested invoke prefixes and extracts structured error codes before contracts/UI', async () => {
  const vite = await createTestViteServer({
    root: repoRoot, configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom'
  })
  try {
    const { stripElectronInvokePrefix, normalizeInvokeError } = await vite.ssrLoadModule('/src/preload/invoke-error.ts')
    assert.equal(stripElectronInvokePrefix("Error invoking remote method 'goods:update': Error: UNAUTHENTICATED: 登录状态已失效，请重新登录"),
      'UNAUTHENTICATED: 登录状态已失效，请重新登录')
    assert.equal(stripElectronInvokePrefix("Error invoking remote method 'a': Error: DataSourceError: Error invoking remote method 'b': Error: 正在切换数据源，请稍后重试"),
      '正在切换数据源，请稍后重试')
    assert.equal(stripElectronInvokePrefix('库存不足，请调整库存'), '库存不足，请调整库存')
    assert.equal(stripElectronInvokePrefix('UNAUTHENTICATED 标记说明文案不被误删冒号'), 'UNAUTHENTICATED 标记说明文案不被误删冒号')

    const busy = normalizeInvokeError(new Error("Error invoking remote method 'goods:list-page': Error: DATA_SOURCE_BUSY: 正在切换数据源"))
    assert.equal(busy.code, 'DATA_SOURCE_BUSY')
    assert.equal(toContractError(busy).code, 'DATA_SOURCE_BUSY')
    const unauth = toContractError(normalizeInvokeError(new Error("Error invoking remote method 'goods:list': Error: UNAUTHENTICATED: 登录状态已失效，请重新登录")))
    assert.equal(unauth.code, 'UNAUTHENTICATED')
    assert.equal(unauth.message, '登录状态已失效，请重新登录')
    assert.equal(toContractError(normalizeInvokeError(new Error("Error invoking remote method 'x': Error: 正在切换数据源，请稍后重试")), { code: 'DATA_SOURCE_BUSY' }).message, '正在切换数据源，请稍后重试')
  } finally {
    await vite.close()
  }
})

test('toContractError normalizes structured codes, errors and objects without IPC string parsing', () => {
  const localError = toContractError(new Error('数量不能为负'), { code: 'INVALID_INPUT' })
  assert.equal(localError.code, 'INVALID_INPUT')
  assert.equal(localError.message, '数量不能为负')
  assert.equal(localError.outcomeKnown, true)

  const stale = toContractError({ code: 'STALE_DATA_SOURCE', message: '数据源已切换，请重新加载' })
  assert.equal(stale.code, 'STALE_DATA_SOURCE')
  assert.equal(stale.outcomeKnown, true)

  // 契约层不再解析 Electron IPC 包装文案或猜测消息中的错误码，只按结构化 code 或 fallback 归类
  const wrappedOnly = toContractError(new Error("Error invoking remote method 'goods:list-page': Error: STALE_DATA_SOURCE: 数据源已切换"))
  assert.equal(wrappedOnly.code, 'OPERATION_FAILED')
  assert.equal(wrappedOnly.message, "Error invoking remote method 'goods:list-page': Error: STALE_DATA_SOURCE: 数据源已切换")

  const unauth = toContractError({ code: 'UNAUTHENTICATED', message: 'UNAUTHENTICATED: 登录状态已失效，请重新登录' })
  assert.equal(unauth.code, 'UNAUTHENTICATED')
  assert.equal(unauth.message, '登录状态已失效，请重新登录')

  const unknownWrite = toContractError({ code: 'OUTCOME_UNKNOWN', message: OUTCOME_UNKNOWN_MESSAGE })
  assert.equal(unknownWrite.code, 'OUTCOME_UNKNOWN')
  assert.equal(unknownWrite.outcomeKnown, false)

  const unknownString = toContractError(Object.assign(new Error(OUTCOME_UNKNOWN_MESSAGE), { code: 'OUTCOME_UNKNOWN' }))
  assert.equal(unknownString.code, 'OUTCOME_UNKNOWN')
  assert.equal(unknownString.outcomeKnown, false)
  assert.equal(isOutcomeUnknownError(`Error invoking remote method 'x': Error: ${OUTCOME_UNKNOWN_MESSAGE}`), true)

  const timeoutDs = toContractError({ code: 'DATA_SOURCE_PRECHECK_TIMEOUT', message: '窗口状态检查超时，已取消切换，请重试' })
  assert.equal(timeoutDs.code, 'DATA_SOURCE_PRECHECK_TIMEOUT')
  assert.equal(timeoutDs.outcomeKnown, true)
})

test('legacy result converters preserve codes, paths, requestIds, values and input immutability', () => {
  const apiFailure = deepFreeze({ ok: false, error: { code: 'INVALID_CREDENTIALS', message: '当前密码错误', path: 'currentPassword' } })
  const fromApi = fromApiResult(apiFailure)
  assert.deepEqual(fromApi, {
    ok: false,
    error: { code: 'INVALID_CREDENTIALS', message: '当前密码错误', path: 'currentPassword', outcomeKnown: true }
  })
  assert.deepEqual(fromApiResult({ ok: true, value: 42 }), { ok: true, value: 42 })

  const remoteFailure = deepFreeze({ ok: false, error: { code: 'REMOTE_NETWORK', message: '连接超时', requestId: 'req-1' } })
  assert.deepEqual(fromRemoteResult(remoteFailure), {
    ok: false,
    error: { code: 'REMOTE_NETWORK', message: '连接超时', requestId: 'req-1', outcomeKnown: true }
  })

  const transferFailure = deepFreeze({ ok: false, message: 'Excel 文件不能超过 20 MB' })
  assert.deepEqual(fromTransferResult(transferFailure), {
    ok: false,
    error: { code: 'TRANSFER_FAILED', message: 'Excel 文件不能超过 20 MB', outcomeKnown: true }
  })
  assert.deepEqual(fromTransferResult({ ok: true, value: { canceled: false, filePath: '/tmp/a.xlsx' } }, 'CUSTOM_FALLBACK'), {
    ok: true, value: { canceled: false, filePath: '/tmp/a.xlsx' }
  })

  const goods = deepFreeze({
    id: 1, name: '测试', articleNumber: 'A-1', version: '9007199254740993123',
    imageUrl: null, unitPrice: 12.34, cartonSize: '', volume: 0, capacity: 0, weight: 0.5,
    stock: 3, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    colors: []
  })
  const goodsResult = fromGoodsMutationResult({ ok: true, goods })
  assert.equal(goodsResult.ok, true)
  assert.equal(goodsResult.value.version, '9007199254740993123', '远端高精度版本字符串不得被数值化截断')
  assert.equal(fromGoodsMutationResult({ ok: false, message: '货号已存在' }).error.message, '货号已存在')
  assert.equal(fromGoodsUndoResult({ ok: true, summary: '已撤销删除' }).value, '已撤销删除')
  assert.equal(fromGoodsUndoResult({ ok: false, message: '没有可撤销的操作' }).ok, false)

  const migrationFailure = deepFreeze({ ok: false, code: 'MIGRATION_TARGET_NOT_EMPTY', message: '远端已有数据' })
  assert.deepEqual(fromMigrationResult(migrationFailure), {
    ok: false,
    error: { code: 'MIGRATION_TARGET_NOT_EMPTY', message: '远端已有数据', outcomeKnown: true }
  })

  const apiFailConverted = toApiFailure(toContractError({ code: 'HTTP_502', message: '网关错误' }))
  assert.equal(apiFailConverted.error.code, 'INVALID_INPUT', '非 ApiErrorCode 枚举映射到回退码而非强行伪装')
  const apiFailKnown = toApiFailure(toContractError({ code: 'UNAUTHENTICATED', message: '登录失效' }))
  assert.equal(apiFailKnown.error.code, 'UNAUTHENTICATED')
  assert.equal(apiFailKnown.error.message, '登录失效')
})

test('runAsContractResult converts resolved values and thrown errors into ContractResult', async () => {
  assert.deepEqual(await runAsContractResult(async () => 'ok-value'), { ok: true, value: 'ok-value' })
  const failed = await runAsContractResult(async () => { throw new Error('Error invoking remote method \'x\': Error: 远端写入结果未确认，请勿重试') })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.outcomeKnown, false)
  assert.equal(failed.error.code, 'OUTCOME_UNKNOWN')
})

test('subscriptions and unsubscribe cleanup are supported and idempotent, failures isolated', () => {
  const group = contracts.createSubscriptionGroup()
  const calls = []
  const offA = group.add(() => { calls.push('a') })
  group.add(() => { throw new Error('cleanup failed') })
  group.add(() => { calls.push('c') })
  assert.equal(group.size, 3)

  offA()
  offA() // 重复取消只执行一次底层清理
  assert.deepEqual(calls, ['a'])
  assert.equal(group.size, 2)

  group.dispose()
  group.dispose() // 幂等 dispose
  assert.deepEqual(calls, ['a', 'c'], '某个取消回调抛错不影响其余订阅清理')
  assert.equal(group.size, 0)
})

test('pure domain capabilities, carton and PDF helpers remain identical and environment-independent', () => {
  const caps = contracts.createServiceCapabilities({ goods: true, images: true })
  assert.equal(caps.undo, false)
  assert.equal(contracts.supportsCapability(caps, 'goods'), true)
  assert.equal(contracts.supportsCapability(undefined, 'goods'), false)

  assert.equal(contracts.normalizeCartonSize(' 20×10*5 '), '20*10*5')
  assert.equal(contracts.volumeFromCartonSize('20*10*5'), 0.001)
  assert.equal(contracts.cartonsForStock(25, 10), 3)
  assert.equal(contracts.cartonsForStock(20, 10), 2)
  assert.match(contracts.releaseTagUrl('0.10.1'), /tag\/v0\.10\.1$/)
  assert.throws(() => contracts.normalizePdfOptions({ companyName: '', watermarkEnabled: true, watermarkText: 'x' }), /公司名称/)
  const html = contracts.decoratePdfHtml('<!--pdf-company-start-->old<!--pdf-company-end-->', { companyName: '<A>', watermarkEnabled: false, watermarkText: '' }, '2026/12/29')
  assert.match(html, /&lt;A&gt;/)
})

test('src/shared legacy forwarders are removed and canonical contracts/channels modules provide the exact symbols', async () => {
  assert.equal(existsSync(join(repoRoot, 'src/shared')), false, 'src/shared legacy forwarder directory must not exist')
  const vite = await createTestViteServer({
    root: repoRoot,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom'
  })
  try {
    const channelsModule = await vite.ssrLoadModule('/src/main/ipc/channels.ts')
    const contractsVite = await vite.ssrLoadModule('/packages/contracts/src/index.ts')
    const goodsMod = await vite.ssrLoadModule('/packages/contracts/src/goods.ts')
    const transferMod = await vite.ssrLoadModule('/packages/contracts/src/goods-transfer.ts')
    const pdfMod = await vite.ssrLoadModule('/packages/contracts/src/pdf-export.ts')
    const dataSourceMod = await vite.ssrLoadModule('/packages/contracts/src/data-source.ts')

    assert.ok(channelsModule.GOODS_CHANNELS && channelsModule.DATA_SOURCE_CHANNELS && channelsModule.TRANSFER_CHANNELS)
    assert.deepEqual(channelsModule.GOODS_CHANNELS, (await vite.ssrLoadModule('/src/main/ipc/channels.ts')).GOODS_CHANNELS)
    assert.equal(contractsVite.cartonsForStock, goodsMod.cartonsForStock)
    const apiMod = await vite.ssrLoadModule('/packages/contracts/src/api.ts')
    assert.equal(contractsVite.isOutcomeUnknownError, apiMod.isOutcomeUnknownError)
    assert.equal(contractsVite.normalizeCartonSize, goodsMod.normalizeCartonSize)
    assert.equal(contractsVite.formatPrecheckBlockers, dataSourceMod.formatPrecheckBlockers)
    assert.equal(contractsVite.isDataSourceTransitionReadError, dataSourceMod.isDataSourceTransitionReadError)
    assert.deepEqual(contractsVite.EXPORT_FIELDS, transferMod.EXPORT_FIELDS)
    assert.equal(contractsVite.exportValue, transferMod.exportValue)
    assert.equal(contractsVite.normalizePdfOptions, pdfMod.normalizePdfOptions)
  } finally {
    await vite.close()
  }
})

test('isolated contracts build and compilation with zero Node types produce pure executable JS', async () => {
  // 1. 严格浏览器目标（甚至仅 ES2022 lib、无 DOM、无 Node types/typeRoots）编译
  const outDir = await tempDir('ims-contracts-build-')
  const tscPath = join(repoRoot, 'node_modules/typescript/lib/tsc.js')
  execFileSync(process.execPath, [tscPath, '--noEmit', '-p', join(repoRoot, 'packages/contracts/tsconfig.json'), '--lib', 'ES2022'], {
    cwd: repoRoot, stdio: 'pipe'
  })

  // 2. 隔离 emit 构建（.ts 相对导入自动重写为 .js）
  execFileSync(process.execPath, [tscPath, '-p', join(repoRoot, 'packages/contracts/tsconfig.build.json'), '--outDir', outDir], {
    cwd: repoRoot, stdio: 'pipe'
  })
  const emitted = await readdir(outDir)
  const jsFiles = emitted.filter((name) => name.endsWith('.js'))
  assert.ok(jsFiles.length >= 15, 'expected all contract modules emitted')
  for (const name of jsFiles) {
    const source = await readFile(join(outDir, name), 'utf8')
    assert.doesNotMatch(source, /node:|require\(|from ['"]electron['"]|\bprocess\.|\bBuffer\./, `${name} must not reference Node/Electron runtime globals`)
  }

  // 3. 将纯 .js 产物放入无 node_modules、无 package.json 依赖的隔离目录，作为纯 ESM 运行
  const isolated = await tempDir('ims-contracts-isolated-')
  for (const name of jsFiles) {
    await cp(join(outDir, name), join(isolated, name))
  }
  await writeFile(join(isolated, 'package.json'), JSON.stringify({ type: 'module' }))
  const script = `
    import * as c from './index.js'
    if (c.cartonsForStock(25, 10) !== 3) throw new Error('cartons failed')
    if (c.toContractError({ code: 'STALE_DATA_SOURCE', message: 'ok' }).code !== 'STALE_DATA_SOURCE') throw new Error('contract error failed')
    if (c.fromMigrationResult({ ok: false, code: 'E_TEST', message: 'x' }).error.code !== 'E_TEST') throw new Error('migration converter failed')
    console.log('ISOLATED_CONTRACTS_RUNTIME_OK')
  `
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: isolated, encoding: 'utf8' })
  assert.match(output, /ISOLATED_CONTRACTS_RUNTIME_OK/)
})
