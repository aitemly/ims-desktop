#!/usr/bin/env node
/**
 * Task 06 隔离验收：把 @ims/local-service 与必要契约依赖 @ims/contracts 放入独立临时工作区，
 * 在没有 Electron、React、桌面主进程代码或安装目录的情况下完成：
 *   1. 干净依赖安装与 tsc 隔离构建（生成 dist/ JS）；
 *   2. 原生 Node 直接执行包测试（无 Vite/无 Electron）；
 *   3. 原生 TS 独立 CLI 与编译后 dist/cli.js 在临时目录上 init/seed/verify/stats；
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
  copyClean('packages/excel-import')
  copyClean('packages/contracts')

  console.log(`Isolated workspace: ${tempRoot}`)
  process.stdout.write(run('pnpm', ['install', '--prefer-offline']))

  // 断言无 Electron、无 React 安装或链接
  for (const pkg of ['electron', 'electron-updater', 'react', 'react-dom']) {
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

  console.log('PASS isolated local-service verification: zero Electron/React/desktop src, isolated build + native tests + native/compiled CLI passed (all processes exited without HTTP listener).')
} finally {
  if (!keep) rmSync(tempRoot, { recursive: true, force: true })
  else console.log(`Kept isolated workspace at ${tempRoot}`)
}
