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
import { OUTCOME_UNKNOWN_MESSAGE, isOutcomeUnknownError } from '@ims/contracts'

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
    assert.equal(busy.message, '正在切换数据源')
    assert.ok(isOutcomeUnknownError(normalizeInvokeError(new Error("Error invoking remote method 'goods:create': Error: OUTCOME_UNKNOWN: 连接中断"))))
    const unauth = normalizeInvokeError(new Error('UNAUTHENTICATED: 登录状态已失效，请重新登录'))
    assert.equal(unauth.code, 'UNAUTHENTICATED')
    assert.equal(unauth.message, '登录状态已失效，请重新登录')
  } finally {
    await vite.close()
  }
})

test('unknown outcome remains recognizable across IPC for either backend', () => {
  assert.equal(isOutcomeUnknownError({ code: 'OUTCOME_UNKNOWN' }), true)
  assert.equal(isOutcomeUnknownError(new Error(OUTCOME_UNKNOWN_MESSAGE)), false)
  assert.equal(isOutcomeUnknownError(new Error('validation failed')), false)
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
    if (!c.isOutcomeUnknownError({ code: 'OUTCOME_UNKNOWN' })) throw new Error('unknown outcome')
    console.log('ISOLATED_CONTRACTS_RUNTIME_OK')
  `
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: isolated, encoding: 'utf8' })
  assert.match(output, /ISOLATED_CONTRACTS_RUNTIME_OK/)
})
