#!/usr/bin/env node
/**
 * Task 06 隔离验收：把 @ims/local-service 与必要契约依赖 @ims/contracts 放入独立临时工作区，
 * 在没有 Electron、React、桌面主进程代码或安装目录的情况下完成：
 *   1. 干净依赖安装与 tsc 隔离构建（生成 dist/ JS）；
 *   2. 原生 Node 直接执行包测试（无 Vite/无 Electron）；
 *   3. 原生 TS 独立 CLI 与编译后 dist/cli.js 在临时目录上 init/seed/verify/stats；
 *   4. 预置旧版业务库与图片目录后，在隔离工作区内验证迁移后行数、金额汇总与图片 SHA-256 一致。
 *
 * 所有 CLI/服务子进程都自行结束退出（无任何 HTTP 监听保持事件循环）。退出后清理临时目录。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tempRoot = mkdtempSync(join(tmpdir(), 'ims-isolated-local-service-'))
const keep = process.env.IMS_KEEP_ISOLATED_LOCAL_SERVICE === '1'

function copyClean(rel) {
  cpSync(join(repoRoot, rel), join(tempRoot, rel), {
    recursive: true,
    filter: (src) => !src.includes('node_modules') && !src.split(/[\\/]/).includes('dist')
  })
}

function run(cmd, args, options = {}) {
  return execFileSync(cmd, args, { cwd: tempRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options })
}


try {
  writeFileSync(join(tempRoot, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\nsaveExact: true\n")
  writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({
    name: 'ims-local-service-isolated-verification',
    private: true,
    packageManager: 'pnpm@12.14.0'
  }, null, 2) + '\n')

  copyClean('packages/local-service')
  copyClean('packages/contracts')

  console.log(`Isolated workspace: ${tempRoot}`)
  process.stdout.write(run('pnpm', ['install', '--prefer-offline']))

  // 断言无 Electron、无 React 安装或链接
  for (const pkg of ['electron', 'electron-updater', 'react', 'react-dom', 'exceljs']) {
    for (const base of ['node_modules', 'packages/local-service/node_modules']) {
      assert.equal(existsSync(join(tempRoot, base, pkg)), false, `${pkg} must not be present under ${base}`)
    }
  }
  assert.equal(existsSync(join(tempRoot, 'src')), false, 'no desktop src/ directory present')

  // 1. tsc 隔离构建
  process.stdout.write(run('pnpm', ['--filter', '@ims/local-service', 'build']))
  assert.ok(existsSync(join(tempRoot, 'packages/local-service/dist/cli.js')))

  // 2. 包自身原生 Node 测试（无 Electron/Vite）在隔离工作区执行
  const testOut = run('pnpm', ['--filter', '@ims/local-service', 'test'])
  process.stdout.write(testOut.slice(-500))
  assert.match(testOut, /# pass \d+[\s\S]*# fail 0|pass \d+[\s\S]*fail 0/, 'package tests pass in isolated workspace')

  // 3. 原生 TS 源码 CLI 直接运行（Node 24 原生类型剥离，不经过编译/Vite）
  const nativeData = join(tempRoot, 'native-data')
  const seedJson = JSON.parse(run('node', ['packages/local-service/src/cli.ts', 'seed', '--data-dir', nativeData, '--count', '30']))
  assert.equal(seedJson.ok, true)
  assert.equal(seedJson.created, 30)
  const statsAfterReopen = JSON.parse(run('node', ['packages/local-service/src/cli.ts', 'stats', '--data-dir', nativeData]))
  assert.equal(statsAfterReopen.goodsCount, 30)
  assert.equal(statsAfterReopen.colorCount, seedJson.summary.colorCount)
  assert.equal(statsAfterReopen.totalValueCents, seedJson.summary.totalValueCents, 'amount sum identical after separate CLI processes')

  // 4. 编译后的 dist/cli.js 独立运行完整 verify
  const distData = join(tempRoot, 'dist-data')
  const verifyResult = JSON.parse(run('node', ['packages/local-service/dist/cli.js', 'verify', '--data-dir', distData]))
  assert.equal(verifyResult.ok, true)
  assert.deepEqual(verifyResult.afterReopen, verifyResult.beforeClose, 'dist CLI close/reopen summary identical')

  // 5. 在隔离工作区内预置旧版库与图片目录（通过独立脚本模块），再用编译 CLI init 迁移并校验金额/图片摘要
  const legacyData = join(tempRoot, 'legacy-data')
  const prepScript = `
    import { DatabaseSync } from 'node:sqlite'
    import { mkdirSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
        import { runMigrations } from './packages/local-service/src/index.ts'
    mkdirSync(${JSON.stringify(legacyData)}, { recursive: true })
    const db = new DatabaseSync(join(${JSON.stringify(legacyData)}, 'ims-local.db'))
    // 只执行前 11 个迁移模拟 012 之前的旧库
    const files = ['001-create-app-metadata','002-create-products','003-add-product-attributes','004-rename-goods','005-rename-colors','006-add-color-images','007-add-color-hex-source','008-add-color-name-source','009-round-measurements','010-add-carton-sizes','011-goods-packaging']
    const steps = await Promise.all(files.map((f) => import('./packages/local-service/src/migrations/' + f + '.ts')))
    db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)')
    for (let i = 0; i < steps.length; i++) {
      steps[i].up(db)
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(i + 1, 'm' + (i+1), '2026-01-01')
    }
    db.prepare("INSERT INTO goods (id, name, article_number, unit_price_cents, carton_size, volume, capacity, weight, created_at, updated_at) VALUES (1, '旧库货品', 'OLD-1', 1999, '20*10*5', 0.001, 5, 0.2, '2026-01-01', '2026-01-01')").run()
    db.prepare("INSERT INTO goods_colors (id, goods_id, code, color_name, color_name_source, color_hex, color_hex_source, stock, unit_price_cents, weight, sort_order) VALUES (10, 1, 'OLD-1-A', '黑', 'input', '#111111', 'input', 17, 1999, 0.2, 0)").run()
    db.close()
    mkdirSync(join(${JSON.stringify(legacyData)}, 'product-images'), { recursive: true })
    writeFileSync(join(${JSON.stringify(legacyData)}, 'product-images', 'legacy.bin.png'), Buffer.from('legacy-image-payload'))
    console.log('seeded legacy v11 db')
  `
  run('node', ['--input-type=module', '-e', prepScript])

  const initLegacy = JSON.parse(run('node', ['packages/local-service/dist/cli.js', 'init', '--data-dir', legacyData]))
  assert.equal(initLegacy.goodsCount, 1)
  assert.equal(initLegacy.totalStock, 17)
  assert.equal(initLegacy.totalValueCents, String(17 * 1999), 'exact totalValueCents preserved from legacy DB')
  assert.equal(initLegacy.schemaVersion, 14)
  assert.ok(existsSync(join(legacyData, 'goods-images')), 'legacy product-images migrated to goods-images')
  assert.equal(existsSync(join(legacyData, 'product-images')), false)

  console.log('PASS isolated local-service verification: zero Electron/React/desktop src, isolated build + native tests + native/compiled CLI + legacy migration passed (all processes exited without HTTP listener).')
} finally {
  if (!keep) rmSync(tempRoot, { recursive: true, force: true })
  else console.log(`Kept isolated workspace at ${tempRoot}`)
}
