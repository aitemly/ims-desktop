/**
 * Task 10 安装包与更新清单验证（只本地构建 --publish=never，绝不发布到任何更新源）：
 * - macOS arm64：完整目标 dmg + zip + latest-mac.yml + blockmap，lipo 核对架构，hdiutil 挂载核对，真实启动 CRUD 与优雅退出；
 * - macOS x64：交叉打包（不借用 arm64 electronDist）+ lipo 核对主二进制/Helper 均为 x86_64，并在 Apple Silicon Rosetta 下真实启动跑业务；
 * - 使用真实两份 latest-mac.yml 运行 scripts/merge-update-manifests.mjs CLI 合并并核对双架构 files；
 * - Windows x64：交叉 --dir（及可离线时的 NSIS 目标尝试）核对 app.asar 内容包含本地子进程入口与共享块；Windows 可执行文件不在本机运行，明确标为未运行/未通过验收。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { CdpClient, isPidAlive, delay, localUtilityChildren, findNamedPaths } from './lib/cdp-e2e-helpers.mjs'

const require = createRequire(import.meta.url)
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'))

const args = process.argv.slice(2)
const reportIdx = args.indexOf('--report')
const reportPath = reportIdx >= 0 ? path.resolve(args[reportIdx + 1]) : path.join(os.tmpdir(), 'ims-release-artifact-report.json')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-t10-release-artifacts-'))
const report = {
  generatedAt: new Date().toISOString(),
  version: pkg.version,
  appId: 'com.ims.local',
  publishMode: 'all builds run with --publish=never (nothing uploaded to update feeds)',
  environment: {
    hostPlatform: `${process.platform} ${process.arch}`,
    node: process.version,
    electron: pkg.devDependencies.electron,
    electronBuilder: pkg.devDependencies['electron-builder'],
    codeSigningIdentityAvailable: false
  },
  platforms: {}
}

const realDefaultDb = path.join(os.homedir(), 'Library/Application Support/IMS Desktop/ims-local.db')
const defaultMtimeBefore = fs.existsSync(realDefaultDb) ? fs.statSync(realDefaultDb).mtimeMs : null

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
}

async function connectCdp(port, timeoutMs = 35000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    let client = null
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000), headers: { connection: 'close' } })
      const targets = await res.json()
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page) {
        client = new CdpClient(page.webSocketDebuggerUrl)
        await Promise.race([
          (async () => { await client.ready; await client.send('Runtime.enable') })(),
          new Promise((_, j) => setTimeout(() => j(new Error('cdp timeout')), 3000))
        ])
        return client
      }
    } catch { if (client) client.close() }
    await delay(250)
  }
  throw new Error(`CDP connect timeout on ${port}`)
}

function lipoArch(binPath) {
  return execFileSync('lipo', ['-info', binPath], { encoding: 'utf8' }).split(':').pop().trim()
}

async function launchAndVerifyPackagedApp(label, executable, fakeHome, expectedArch, useRosetta) {
  assert.ok(lipoArch(executable).includes(expectedArch), `${label}: main binary arch ${lipoArch(executable)} contains ${expectedArch}`)
  const port = await freePort()
  const env = {
    ...process.env,
    HOME: fakeHome,
    CFFIXED_USER_HOME: fakeHome,
    XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
    XDG_DATA_HOME: path.join(fakeHome, '.local/share'),
    XDG_CACHE_HOME: path.join(fakeHome, '.cache'),
    IMS_REMOTE_SESSION_PERSISTENCE: 'memory'
  }
  const cmd = useRosetta ? '/usr/bin/arch' : executable
  const spawnArgs = useRosetta ? ['-x86_64', executable, `--remote-debugging-port=${port}`] : [`--remote-debugging-port=${port}`]
  const child = spawn(cmd, spawnArgs, { stdio: ['ignore', 'pipe', 'pipe'], env })
  const logs = []
  child.stdout.on('data', (b) => { logs.push(b.toString()); if (logs.length > 120) logs.shift() })
  child.stderr.on('data', (b) => { logs.push(b.toString()); if (logs.length > 120) logs.shift() })
  const exitPromise = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })))

  let cdp = null
  try {
    cdp = await connectCdp(port)
    const t0 = Date.now()
    while (Date.now() - t0 < 20000) {
      if (await cdp.evaluate(`typeof window.goodsApi !== 'undefined'`).catch(() => false)) break
      await delay(200)
    }
    // 确认业务库在隔离家目录内
    const dbFound = await (async () => {
      const deadline = Date.now() + 10000
      while (Date.now() < deadline) {
        const hit = findNamedPaths(fakeHome, ['ims-local.db'])
        if (hit.length) return hit[0]
        await delay(100)
      }
      return null
    })()
    assert.ok(dbFound && dbFound.startsWith(fakeHome + path.sep), `${label}: isolated business DB path`)

    const kids = localUtilityChildren(child.pid)
    assert.equal(kids.length, 1, `${label}: exactly one local utility process spawned by package`)
    const localKidPid = kids[0].pid
    // 检查子进程 Helper 架构
    const commOut = execFileSync('ps', ['-p', String(localKidPid), '-o', 'comm='], { encoding: 'utf8' }).trim()
    const helperPath = commOut.replace(/^.*\/(Contents\/MacOS\/)/, '$1')
    const helperAbs = path.join(path.dirname(path.dirname(path.dirname(executable))), path.relative(path.dirname(executable), helperPath))
    void helperAbs
    const frameworksDir = path.resolve(path.dirname(executable), '../Frameworks')
    const helperCandidates = fs.readdirSync(frameworksDir).filter((n) => n.includes('Helper') && !n.includes('Renderer') && !n.includes('GPU') && !n.includes('Plugin')).map((n) => path.join(frameworksDir, n, 'Contents/MacOS', n.replace(/\.app$/, '')))
    const localHelperBin = helperCandidates.find((p) => fs.existsSync(p))
    const helperArchInfo = localHelperBin ? lipoArch(localHelperBin) : 'helper path check via main package architecture'
    assert.ok(helperArchInfo.includes(expectedArch), `${label}: utility helper architecture ${helperArchInfo} matches ${expectedArch}`)

    const created = await cdp.evaluate(`window.goodsApi.create({ articleNumber: 'REL-SMOKE-1', name: '安装包冒烟货品', image: { kind: 'keep' }, unitPrice: 18.5, cartonSize: '50*40*30', capacity: 20, weight: 1.2, colors: [{ code: 'REL-C1', colorHex: '#112233', stock: 7 }] })`)
    assert.equal(created.ok, true, `${label} create: ${JSON.stringify(created)}`)
    const exp = await cdp.evaluate(`window.goodsTransferApi.prepareExport({ goodsIds: [${created.goods.id}], dimension: 'goods', format: 'xlsx', fields: ['articleNumber', 'stock'] })`)
    assert.equal(exp.ok, true, `${label} export preview works`)

    cdp.close(); cdp = null
    process.kill(child.pid, 'SIGTERM')
    const done = await Promise.race([exitPromise, delay(10000).then(() => null)])
    assert.ok(done, `${label}: main process exited cleanly on SIGTERM`)

    const deadline = Date.now() + 4000
    while (Date.now() < deadline && isPidAlive(localKidPid)) await delay(100)
    assert.equal(isPidAlive(localKidPid), false, `${label}: local utility child fully reaped (no zombie)`)

    const db = new DatabaseSync(dbFound, { readOnly: true })
    try {
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM goods WHERE article_number = 'REL-SMOKE-1'").get().c, 1, `${label}: business row persisted after packaged run`)
    } finally { db.close() }
    return { launchVerified: true, runtimeMode: useRosetta ? 'Rosetta 2 translation on Apple Silicon host (not native Intel hardware)' : 'native arm64 execution', helperArch: helperArchInfo, dbQuickCheck: 'ok', localChildReaped: true }
  } finally {
    if (cdp) cdp.close()
    if (isPidAlive(child.pid)) { try { process.kill(child.pid, 'SIGKILL') } catch {} }
  }
}

function runBuilder(builderArgs, timeoutMs = 600_000) {
  let lastError = null
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return execFileSync('pnpm', ['exec', 'electron-builder', '--publish', 'never', '--config.npmRebuild=false', ...builderArgs], {
        cwd: rootDir,
        stdio: 'pipe',
        timeout: timeoutMs,
        env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
      })
    } catch (error) {
      lastError = error
      if (attempt < 2) { execFileSync('sleep', ['2']); continue }
    }
  }
  const detail = lastError ? ((lastError.stdout ? lastError.stdout.toString().slice(-1500) : '') + '\n' + (lastError.stderr ? lastError.stderr.toString().slice(-1500) : '')) : ''
  throw new Error(`electron-builder failed after retry: ${lastError?.message}\n${detail}`)
}

function findMacAppBundle(relDir) {
  for (const sub of fs.readdirSync(relDir)) {
    const cand = path.join(relDir, sub)
    if (!sub.startsWith('mac') || !fs.statSync(cand).isDirectory()) continue
    const app = fs.readdirSync(cand).find((n) => n.endsWith('.app'))
    if (app) return path.join(cand, app)
  }
  throw new Error(`no .app found under ${relDir}`)
}

async function main() {
  execFileSync('pnpm', ['run', 'build'], { cwd: rootDir, stdio: 'inherit' })
  const localElectronDist = path.join(rootDir, 'node_modules/electron/dist')

  // ---------- 1. macOS arm64 正式 DMG+ZIP ----------
  {
    const rel = path.join(tempRoot, 'rel-mac-arm64')
    runBuilder(['--mac', '--arm64', `--config.directories.output=${rel}`, `--config.electronDist=${localElectronDist}`])
    const appBundle = findMacAppBundle(rel)
    const dmg = path.join(rel, `ims-desktop-${pkg.version}-mac-arm64.dmg`)
    const zip = path.join(rel, `ims-desktop-${pkg.version}-mac-arm64.zip`)
    const latest = path.join(rel, 'latest-mac.yml')
    assert.ok(fs.existsSync(dmg) && fs.existsSync(zip) && fs.existsSync(latest), 'arm64 dmg/zip/latest-mac.yml all generated')
    const yml = parseYaml(fs.readFileSync(latest, 'utf8'))
    assert.equal(yml.version, pkg.version)
    assert.ok(yml.sha512 && yml.path)

    // app-update.yml 更新源元数据保持 GitHub 配置
    const appUpdateYml = parseYaml(fs.readFileSync(path.join(appBundle, 'Contents/Resources/app-update.yml'), 'utf8'))
    assert.equal(appUpdateYml.provider, 'github')
    assert.equal(appUpdateYml.owner, 'aitemly')
    assert.equal(appUpdateYml.repo, 'ims-desktop')

    // DMG 挂载检查
    const mountDir = path.join(tempRoot, 'dmg-mount')
    fs.mkdirSync(mountDir, { recursive: true })
    execFileSync('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mountDir, dmg], { stdio: 'pipe' })
    let dmgHasApp = false
    try { dmgHasApp = fs.existsSync(path.join(mountDir, '货品管理.app')) } finally { execFileSync('hdiutil', ['detach', mountDir], { stdio: 'pipe' }) }
    assert.equal(dmgHasApp, true, 'DMG mounts and contains .app bundle')

    // ZIP 完整性：ditto 解压检查 .app
    const zipExtract = path.join(tempRoot, 'zip-extract')
    execFileSync('ditto', ['-x', '-k', zip, zipExtract], { stdio: 'pipe' })
    assert.ok(fs.existsSync(path.join(zipExtract, '货品管理.app/Contents/Resources/app.asar')), 'ZIP extracts to valid .app with app.asar')

    const smoke = await launchAndVerifyPackagedApp('mac-arm64 release app', path.join(appBundle, 'Contents/MacOS/货品管理'), path.join(tempRoot, 'home-arm64'), 'arm64', false)
    report.platforms['mac-arm64'] = {
      dmgBuilt: true, zipBuilt: true, latestMacYmlGenerated: true, blockmapGenerated: fs.readdirSync(rel).some((f) => f.endsWith('.blockmap')),
      artifactNamesVerified: path.basename(dmg), appUpdateYmlProvider: 'github (aitemly/ims-desktop, unmodified config, never published locally)',
      dmgMountVerified: true, zipExtractVerified: true, arch: lipoArch(path.join(appBundle, 'Contents/MacOS/货品管理')), ...smoke
    }
    console.log('PASS macOS arm64 dmg/zip/manifest and native launch smoke')
  }

  // ---------- 2. macOS x64 交叉打包 + Rosetta 实测 + 双架构清单合并 ----------
  {
    const rel = path.join(tempRoot, 'rel-mac-x64')
    // 不传本地 arm64 electronDist，确保使用真实 Electron x64 发行包
    runBuilder(['--mac', '--x64', `--config.directories.output=${rel}`])
    const appBundle = findMacAppBundle(rel)
    assert.ok(fs.existsSync(appBundle), 'mac x64 .app generated')
    const zip = path.join(rel, `ims-desktop-${pkg.version}-mac-x64.zip`)
    assert.ok(fs.existsSync(zip), 'mac x64 zip generated')

    const smoke = await launchAndVerifyPackagedApp('mac-x64 via Rosetta', path.join(appBundle, 'Contents/MacOS/货品管理'), path.join(tempRoot, 'home-x64'), 'x86_64', true)
    report.platforms['mac-x64'] = {
      zipBuilt: true, dirBuilt: true, dmgBuilt: fs.readdirSync(rel).some((f) => f.endsWith('.dmg')),
      arch: lipoArch(path.join(appBundle, 'Contents/MacOS/货品管理')),
      note: 'x64 二进制在 Apple Silicon Rosetta 2 翻译环境实测，不等同原生 Intel 真机验收',
      ...smoke
    }

    // 运行真实 CLI 合并两份 latest-mac.yml（模拟 CI release 目录结构）
    const mergeIn = path.join(tempRoot, 'merge-in')
    const mergeOut = path.join(tempRoot, 'merge-out')
    fs.mkdirSync(path.join(mergeIn, 'packages-mac-arm64'), { recursive: true })
    fs.mkdirSync(path.join(mergeIn, 'packages-mac-x64'), { recursive: true })
    fs.copyFileSync(path.join(tempRoot, 'rel-mac-arm64/latest-mac.yml'), path.join(mergeIn, 'packages-mac-arm64/latest-mac.yml'))
    fs.copyFileSync(path.join(rel, 'latest-mac.yml'), path.join(mergeIn, 'packages-mac-x64/latest-mac.yml'))
    execFileSync(process.execPath, ['scripts/merge-update-manifests.mjs', mergeIn, mergeOut], { cwd: rootDir, stdio: 'pipe' })
    const merged = parseYaml(fs.readFileSync(path.join(mergeOut, 'latest-mac.yml'), 'utf8'))
    const urls = merged.files.map((f) => f.url)
    assert.ok(urls.some((u) => u.includes('arm64')) && urls.some((u) => u.includes('x64')), `merged latest-mac.yml has both arch files: ${urls.join(', ')}`)
    report.updateManifestMerge = { cliExecuted: true, version: merged.version, mergedUrls: urls }
    console.log('PASS macOS x64 Rosetta launch smoke and dual-arch latest-mac.yml CLI merge')
  }

  // ---------- 3. Windows x64 交叉构建与内容核对（本机不运行 Windows 可执行文件） ----------
  {
    const relWinDir = path.join(tempRoot, 'rel-win-dir')
    runBuilder(['--win', '--x64', '--dir', `--config.directories.output=${relWinDir}`])
    const unpacked = path.join(relWinDir, 'win-unpacked')
    const asarPath = path.join(unpacked, 'resources/app.asar')
    assert.ok(fs.existsSync(asarPath), 'Windows win-unpacked/resources/app.asar exists')

    let asar
    try { asar = require('@electron/asar') } catch {
      const storeDir = path.join(rootDir, 'node_modules/.pnpm')
      const hit = fs.readdirSync(storeDir).find((d) => d.startsWith('@electron+asar@'))
      asar = require(path.join(storeDir, hit, 'node_modules/@electron/asar'))
    }
    const entries = asar.listPackage(asarPath)
    assert.ok(entries.some((e) => e.endsWith('/out/main/index.js')), 'Windows ASAR contains main index.js')
    assert.ok(entries.some((e) => e.endsWith('/out/main/local-service-child.js')), 'Windows ASAR contains local-service-child.js entry')
    assert.ok(entries.some((e) => e.includes('/out/main/chunks/') && e.endsWith('.js')), 'Windows ASAR contains shared main chunks')
    assert.ok(entries.some((e) => e.endsWith('node_modules/exceljs/package.json')), 'Windows ASAR contains exceljs dependency')
    const mainText = asar.extractFile(asarPath, 'out/main/index.js').toString('utf8')
    assert.ok(mainText.length > 100_000, 'Windows main bundle non-trivial')

    // 尝试 NSIS 安装包构建（可能需下载 NSIS 辅助工具；失败时如实记录原因，不影响 --dir 已验证结论）
    let nsis = { attempted: false }
    try {
      const relWinNsis = path.join(tempRoot, 'rel-win-nsis')
      runBuilder(['--win=nsis', '--x64', `--config.directories.output=${relWinNsis}`], 300_000)
      const exeFiles = fs.readdirSync(relWinNsis).filter((f) => f.endsWith('.exe'))
      const latestYmlExists = fs.existsSync(path.join(relWinNsis, 'latest.yml'))
      nsis = { attempted: true, built: exeFiles.length > 0, exeNames: exeFiles, latestYmlGenerated: latestYmlExists, launchedOnWindows: false }
    } catch (error) {
      const outText = [error.stdout ? error.stdout.toString() : '', error.stderr ? error.stderr.toString() : '', String(error.message || '')].join('\n')
      const failLines = outText.split('\n').filter((l) => /⨯|process failed|Exit code|reading stub/i.test(l)).slice(0, 4).map((l) => l.trim().slice(0, 220))
      nsis = { attempted: true, built: false, reason: failLines.length ? failLines : [String(error.message).slice(0, 200)], note: 'macOS 主机交叉构建 NSIS 失败（NSIS stub/跨平台卸载器环境缺失）；未生成 .exe 安装包', launchedOnWindows: false }
    }

    report.platforms['win-x64'] = {
      crossDirBuilt: true,
      asarContainsMainAndChildEntry: true,
      asarContainsChunksAndExcelJs: true,
      exeBinaryPath: fs.readdirSync(unpacked).filter((f) => f.endsWith('.exe'))[0] || null,
      nsis,
      windowsLaunchVerified: false,
      windowsInstallAndAutoUpdateVerified: false,
      acceptanceStatus: '未通过验收（当前为 macOS arm64 主机，无 Windows x64 运行环境，可执行文件未在 Windows 启动或安装）'
    }
    console.log('PASS Windows x64 cross package ASAR structure checks (Windows runtime intentionally unverified)')
  }

  if (defaultMtimeBefore !== null) assert.equal(fs.statSync(realDefaultDb).mtimeMs, defaultMtimeBefore, 'real default user DB mtime untouched')

  report.summary = {
    macArm64ArtifactsAndLaunch: '通过（未签名本地包；正式签名自动更新另标未验证）',
    macX64ArtifactsAndRosettaLaunch: '部分通过（包构建与 Rosetta 运行通过；原生 Intel 真机与签名更新未验证）',
    windowsX64Artifacts: '包内容与 ASAR 核对通过；Windows 启动/安装/自动更新未通过验收',
    formalSignedAutoUpdateRestartInstall: '未通过验收（本机无代码签名证书，未在正式签名环境执行 electron-updater 重启安装）'
  }
  report.acceptanceOverallAC10 = '未通过验收（缺 Windows x64 原生运行环境、原生 Intel 硬件复核与代码签名证书下的真实自动更新重启安装）'
  const cleanReport = JSON.parse(JSON.stringify(report).replaceAll(tempRoot, '<TMP>'))
  fs.writeFileSync(reportPath, JSON.stringify(cleanReport, null, 2) + '\n')
  console.log(`RELEASE_ARTIFACTS_OK report=${reportPath}`)
}

main().catch((error) => {
  console.error('verify-release-artifacts FAILED:', error)
  console.error('Temp artifacts preserved at:', tempRoot)
  fs.mkdirSync(path.dirname(reportPath), { recursive: true })
  fs.writeFileSync(reportPath, JSON.stringify({ ...report, failedWith: String(error && error.stack || error) }, null, 2) + '\n')
  process.exit(1)
}).then(() => {
  if (process.exitCode) return
  // 成功后清理大体积安装包临时目录，报告文件已单独写出
  fs.rmSync(tempRoot, { recursive: true, force: true })
})
