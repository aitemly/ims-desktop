#!/usr/bin/env node
/**
 * 验收证明：仅安装 @ims/ui、@ims/contracts、@ims/mock-service 三个包及其必要依赖，
 * 在没有 Electron、exceljs、electron-vite 或桌面 src/ 代码的隔离工作区中独立构建 UI。
 *
 * 用法（在 repos/ims-desktop）：
 *   node scripts/verify-isolated-ui-build.mjs
 * 可选环境变量：IMS_KEEP_ISOLATED_UI=1 保留临时工作区用于检查。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tempRoot = mkdtempSync(join(tmpdir(), 'ims-isolated-ui-'))
const keep = process.env.IMS_KEEP_ISOLATED_UI === '1'

function filterCopy(source, target) {
  cpSync(source, target, {
    recursive: true,
    filter: (src) => !src.includes('node_modules') && !src.split(/[\\/]/).includes('dist')
  })
}

try {
  writeFileSync(join(tempRoot, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n  - 'apps/*'\nsaveExact: true\n")
  writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({
    name: 'ims-ui-isolated-verification',
    private: true,
    packageManager: 'pnpm@12.14.0'
  }, null, 2) + '\n')

  for (const rel of ['packages/contracts', 'packages/mock-service', 'apps/ui']) {
    filterCopy(join(repoRoot, rel), join(tempRoot, rel))
  }

  console.log(`Isolated workspace: ${tempRoot}`)
  const installOut = execFileSync('pnpm', ['install', '--prefer-offline'], {
    cwd: tempRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  })
  process.stdout.write(installOut)

  // 证明 Electron 与桌面重型依赖没有被安装
  for (const forbidden of ['electron', 'electron-builder', 'electron-vite', 'electron-updater', 'exceljs']) {
    assert.equal(existsSync(join(tempRoot, 'node_modules', forbidden)), false, `${forbidden} must not be installed in isolated UI workspace`)
    assert.equal(existsSync(join(tempRoot, 'apps/ui/node_modules', forbidden)), false, `${forbidden} must not be linked under apps/ui`)
  }
  assert.equal(existsSync(join(tempRoot, 'src')), false, 'no desktop src/ directory present in isolated workspace')

  const buildOut = execFileSync('pnpm', ['--filter', '@ims/ui', 'build'], {
    cwd: tempRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  })
  process.stdout.write(buildOut)

  const builtHtml = join(tempRoot, 'apps/ui/dist/index.html')
  assert.ok(existsSync(builtHtml), 'standalone browser index.html emitted')
  const htmlText = execFileSync('node', ['-e', `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(builtHtml)}, 'utf8'))`], { encoding: 'utf8' })
  assert.match(htmlText, /id="root"/)
  assert.match(htmlText, /assets\/.*\.js/)

  console.log('PASS isolated UI install & build: only contracts + mock-service + ui packages, Electron absent, @ims/ui built and browser entry emitted.')
} finally {
  if (!keep) rmSync(tempRoot, { recursive: true, force: true })
  else console.log(`Kept isolated workspace at ${tempRoot}`)
}
