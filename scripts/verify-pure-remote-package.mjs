/**
 * Task 09 物理缺包与四入口分别编译验证：
 * - 在独立临时工作副本中物理排除 packages/local-service、src/main/local-process 与 src/main/bootstrap.ts，
 *   不复制 node_modules、out、dist 或 pnpm-lock.yaml；
 * - 使用去掉 @ims/local-service 的对应依赖清单与全新隔离 --store-dir 冷安装；
 * - 在变体依赖清单与 tsconfig.remote-only.json 下跑 typecheck（断言编译文件列表零 local-service）、独立 UI 构建、
 *   pure-remote 与 no-source electron-vite 构建与边界检查，再打 electron-builder --dir 目录包并检查 ASAR 内容/依赖清单；
 * - 另在完整仓库分别编译 standard、dual-source、pure-remote、no-source 四入口并核对 main 产物组成。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const workArgIdx = argv.indexOf('--work-dir')
const explicitWorkDir = workArgIdx >= 0 ? path.resolve(argv[workArgIdx + 1]) : null

function loadAsarLib() {
  try { return require('@electron/asar') } catch {
    const storeDir = path.join(rootDir, 'node_modules/.pnpm')
    const hit = fs.readdirSync(storeDir).find((d) => d.startsWith('@electron+asar@'))
    assert.ok(hit, '@electron/asar package found via electron-builder')
    return require(path.join(storeDir, hit, 'node_modules/@electron/asar'))
  }
}

function run(cmd, args, options = {}) {
  return execFileSync(cmd, args, {
    stdio: 'pipe',
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
    env: { ...process.env, CI: 'true', ...(options.env ?? {}) }
  })
}

function copyDirFiltered(src, dest, shouldSkip) {
  fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const rel = path.relative(src, path.join(src, entry.name))
    const fullSrc = path.join(src, entry.name)
    if (shouldSkip(fullSrc, entry)) continue
    const fullDest = path.join(dest, entry.name)
    if (entry.isDirectory()) copyDirFiltered(fullSrc, fullDest, shouldSkip)
    else if (entry.isFile()) fs.copyFileSync(fullSrc, fullDest)
  }
}

function locateAppOutputs(releaseDir, platform) {
  if (platform === 'darwin') {
    const macDir = path.join(releaseDir, fs.readdirSync(releaseDir).find((n) => n.startsWith('mac')))
    const appBundle = path.join(macDir, fs.readdirSync(macDir).find((n) => n.endsWith('.app')))
    const binary = fs.readdirSync(path.join(appBundle, 'Contents/MacOS'))[0]
    return {
      executable: path.join(appBundle, 'Contents/MacOS', binary),
      appBundle,
      asarPath: path.join(appBundle, 'Contents/Resources/app.asar')
    }
  }
  const unpacked = path.join(releaseDir, platform === 'win32' ? 'win-unpacked' : 'linux-unpacked')
  const asarPath = path.join(unpacked, 'resources/app.asar')
  const binary = platform === 'win32' ? 'ims-desktop.exe' : (fs.readdirSync(unpacked).find((n) => n === 'ims-desktop' || n.startsWith('ims-')) || fs.readdirSync(unpacked)[0])
  return { executable: path.join(unpacked, binary), appBundle: unpacked, asarPath }
}

function inspectPureRemoteAsar(asarPath, label) {
  const asar = loadAsarLib()
  assert.ok(fs.existsSync(asarPath), `${label}: app.asar exists`)
  const entries = asar.listPackage(asarPath)
  assert.ok(entries.some((e) => e.endsWith('/out/main/index.js')), `${label}: main index.js in ASAR`)
  assert.ok(!entries.some((e) => e.includes('local-service-child')), `${label}: ASAR must NOT contain local-service-child entry`)
  assert.ok(!entries.some((e) => e.includes('local-service')), `${label}: ASAR must NOT contain any local-service file path: ${entries.filter((e) => e.includes('local-service')).slice(0, 5).join(',')}`)

  const asarPkg = JSON.parse(asar.extractFile(asarPath, 'package.json').toString('utf8'))
  assert.equal(asarPkg.dependencies?.['@ims/local-service'], undefined)
  assert.equal(asarPkg.devDependencies?.['@ims/local-service'], undefined)

  const mainCode = asar.extractFile(asarPath, 'out/main/index.js').toString('utf8')
  // 注：app-storage 配置迁移兼容读取器可能保留旧库文件名字符串（只读迁移应用锁/设置），此处断言业务服务与子进程实现特征零出现
  for (const forbidden of ['local-service-child', 'createLocalRpcServer', '@ims/local-service', 'migration-staging', 'product-images', 'CREATE TABLE goods']) {
    assert.ok(!mainCode.includes(forbidden), `${label}: main bundle must not contain local-service marker ${forbidden}`)
  }
  return { entriesChecked: entries.length, asarPkgDeps: Object.keys(asarPkg.dependencies ?? {}) }
}

function main() {
  const ownTemp = !explicitWorkDir
  const workRoot = explicitWorkDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ims-t09-pure-remote-pkg-'))
  fs.mkdirSync(workRoot, { recursive: true })
  try {
    // 1. 在完整源仓库分别编译四个入口，验证入口产物组成不同（随后恢复标准产物）
    const fourBuilds = {}
    for (const [mode, expectChild] of [['standard', true], ['dual-source', true], ['remote-only', false], ['no-source', false]]) {
      run('pnpm', ['exec', 'electron-vite', 'build', '--mode', mode], { cwd: rootDir })
      const mainDir = path.join(rootDir, 'out/main')
      const hasIndex = fs.existsSync(path.join(mainDir, 'index.js'))
      const hasChild = fs.existsSync(path.join(mainDir, 'local-service-child.js'))
      assert.ok(hasIndex, `${mode}: main/index.js built`)
      assert.equal(hasChild, expectChild, `${mode}: local-service-child presence must equal ${expectChild}`)
      fourBuilds[mode] = { mainIndex: true, childEntry: hasChild }
    }
    // 恢复标准 out 产物供其它默认验证使用
    run('pnpm', ['run', 'build'], { cwd: rootDir })

    // 2. 构建物理排除本地包与本地子进程实现的临时工作副本
    const ws = path.join(workRoot, 'workspace')
    if (fs.existsSync(ws)) fs.rmSync(ws, { recursive: true, force: true })
    fs.mkdirSync(ws, { recursive: true })

    // 只复制 contracts 与 mock-service（mock-service 零本地依赖）；绝不复制 packages/local-service
    fs.mkdirSync(path.join(ws, 'packages'), { recursive: true })
    for (const pkgName of ['contracts', 'mock-service']) {
      copyDirFiltered(path.join(rootDir, 'packages', pkgName), path.join(ws, 'packages', pkgName), (_p, e) => ['node_modules', 'dist', 'out'].includes(e.name))
    }
    // src 排除本地子进程目录与本地能力组合 bootstrap.ts
    copyDirFiltered(path.join(rootDir, 'src'), path.join(ws, 'src'), (full) => {
      const rel = path.relative(rootDir, full).replaceAll(path.sep, '/')
      return rel === 'src/main/local-process' || rel === 'src/main/bootstrap.ts' || rel.startsWith('src/main/local-process/')
    })
    copyDirFiltered(path.join(rootDir, 'apps'), path.join(ws, 'apps'), (_p, e) => ['node_modules', 'dist', 'out'].includes(e.name))
    copyDirFiltered(path.join(rootDir, 'scripts'), path.join(ws, 'scripts'), (_p, e) => e.name === 'node_modules')
    for (const file of ['electron.vite.config.ts', 'electron-builder.yml', 'tsconfig.json', 'tsconfig.remote-only.json', 'pnpm-workspace.yaml']) {
      fs.copyFileSync(path.join(rootDir, file), path.join(ws, file))
    }
    // 不复制 pnpm-lock.yaml、不复制 node_modules、不复制任何 out/dist

    // 对应依赖清单：删除 @ims/local-service 依赖与指向本地包 typecheck 的脚本
    const basePkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'))
    delete basePkg.devDependencies['@ims/local-service']
    delete basePkg.dependencies?.['@ims/local-service']
    basePkg.scripts.typecheck = 'tsc --noEmit -p tsconfig.remote-only.json && tsc --noEmit -p packages/contracts/tsconfig.json && tsc --noEmit -p apps/ui/tsconfig.json'
    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify(basePkg, null, 2) + '\n')

    // 显式断言物理缺包与环境干净
    assert.equal(fs.existsSync(path.join(ws, 'packages/local-service')), false, 'physical package @ims/local-service must be absent')
    assert.equal(fs.existsSync(path.join(ws, 'src/main/local-process')), false, 'src/main/local-process physically absent')
    assert.equal(fs.existsSync(path.join(ws, 'out')), false, 'no legacy out directory copied')

    const storeDir = path.join(workRoot, 'cold-pnpm-store')
    console.log('[pure-remote] cold isolated pnpm install starting...')
    run('pnpm', ['install', '--lockfile=false', '--store-dir', storeDir], { cwd: ws, timeout: 600_000 })
    // pnpm 冷安装（--lockfile=false）在部分环境不会自动执行依赖 postinstall；显式运行隔离副本自身的 electron 安装脚本
    run('node', ['node_modules/electron/install.js'], { cwd: ws, timeout: 300_000 })
    assert.equal(fs.existsSync(path.join(ws, 'node_modules/@ims/local-service')), false, 'installed node_modules must not link @ims/local-service')

    // 变体 typecheck 与 tsc 文件清单断言（不得隐式解析被移除包）
    run('pnpm', ['run', 'typecheck'], { cwd: ws, timeout: 180_000 })
    const listOut = run(path.join(ws, 'node_modules/.bin/tsc'), ['--noEmit', '-p', 'tsconfig.remote-only.json', '--listFiles'], { cwd: ws })
    const listedFiles = listOut.split('\n').map((l) => l.trim()).filter(Boolean)
    assert.ok(listedFiles.length > 50, 'remote-only typecheck compiled real source files')
    assert.ok(!listedFiles.some((f) => f.includes('local-service') || f.includes('local-process')), `typecheck file list leaked local modules: ${listedFiles.filter((f) => f.includes('local-service'))}`)

    // 独立 UI 构建（纯远端临时工作区内独立 apps/ui/dist）
    run('pnpm', ['run', 'build:ui'], { cwd: ws, timeout: 180_000 })
    assert.ok(fs.existsSync(path.join(ws, 'apps/ui/dist/index.html')) || fs.readdirSync(path.join(ws, 'apps/ui/dist')).length > 0, 'standalone UI dist built')
    const uiDistDir = path.join(ws, 'apps/ui/dist')
    const uiJsFiles = []
    const walkJs = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walkJs(f); else if (f.endsWith('.js')) uiJsFiles.push(f) } }
    walkJs(uiDistDir)
    for (const f of uiJsFiles) {
      const txt = fs.readFileSync(f, 'utf8')
      assert.ok(!txt.includes('@ims/local-service') && !txt.includes('window.goodsApi'), 'standalone UI bundle free of local-service and direct window bridge reads')
    }

    // 边界与依赖方向检查（在缺包副本中运行）
    run('node', ['scripts/check-boundaries.mjs'], { cwd: ws })

    // pure-remote electron-vite 构建与 ASAR 打包
    run('pnpm', ['run', 'build:remote-only'], { cwd: ws, timeout: 180_000 })
    assert.equal(fs.existsSync(path.join(ws, 'out/main/local-service-child.js')), false, 'remote-only out/main must not emit local-service-child')

    const builderPlatform = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'
    const releasePure = path.join(workRoot, 'release-pure-remote')
    const localElectronDist = path.join(ws, 'node_modules/electron/dist')
    assert.ok(fs.existsSync(localElectronDist), 'isolated workspace own electron dist exists')
    const ebFlags = ['exec', 'electron-builder', '--dir', builderPlatform === 'mac' ? '--mac' : builderPlatform === 'win' ? '--win' : '--linux', '--publish=never', `--config.electronDist=${localElectronDist}`, '--config.npmRebuild=false']
    run('pnpm', [...ebFlags, `--config.directories.output=${releasePure}`], {
      cwd: ws,
      timeout: 180_000,
      env: { CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
    })
    const pureOut = locateAppOutputs(releasePure, process.platform)
    const pureInspection = inspectPureRemoteAsar(pureOut.asarPath, 'pure-remote')

    // no-source 入口同样独立构建并打包（验证两个无本地包入口各自的干净产物）
    run('pnpm', ['run', 'build:no-source'], { cwd: ws, timeout: 180_000 })
    assert.equal(fs.existsSync(path.join(ws, 'out/main/local-service-child.js')), false)
    const releaseNoSource = path.join(workRoot, 'release-no-source')
    run('pnpm', [...ebFlags, `--config.directories.output=${releaseNoSource}`], {
      cwd: ws,
      timeout: 180_000,
      env: { CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
    })
    const noSourceOut = locateAppOutputs(releaseNoSource, process.platform)
    const noSourceInspection = inspectPureRemoteAsar(noSourceOut.asarPath, 'no-source')

    const result = {
      workRoot,
      workspaceDir: ws,
      isolatedStoreDir: storeDir,
      fourBuilds,
      standaloneUiBuiltInPhysicalExclusionCopy: true,
      coldInstallStoreDir: storeDir,
      lockfileCopied: false,
      pureRemote: {
        ...pureOut,
        asarEntriesChecked: pureInspection.entriesChecked
      },
      noSource: {
        ...noSourceOut,
        asarEntriesChecked: noSourceInspection.entriesChecked
      },
      localServicePackagePhysicallyAbsent: true
    }
    fs.writeFileSync(path.join(workRoot, 'result.json'), JSON.stringify(result, null, 2) + '\n')
    console.log(`PURE_REMOTE_PACKAGE_OK ${JSON.stringify({ workRoot, pureRemoteExecutable: pureOut.executable, noSourceExecutable: noSourceOut.executable, fourBuilds })}`)
    return result
  } catch (error) {
    console.error('verify-pure-remote-package FAILED; workspace preserved at:', workRoot)
    console.error(error)
    process.exitCode = 1
    throw error
  } finally {
    if (ownTemp && !process.exitCode) fs.rmSync(workRoot, { recursive: true, force: true })
  }
}

const result = main()
export { result }
