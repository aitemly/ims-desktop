/**
 * Task 08 ASAR 安装包子进程验证（纯 Node 驱动，不修改生产入口代码）：
 * 1. 执行生产构建与 electron-builder --dir 打包（CSC_IDENTITY_AUTO_DISCOVERY=false）；
 * 2. 检查 app.asar 内包含子进程入口、共享 chunk 与 exceljs/node:sqlite 运行依赖；
 * 3. 直接启动打包后的 .app 二进制（--user-data-dir 指向临时目录 + 随机调试端口），
 *    通过 Chrome DevTools Protocol 驱动真实窗口完成带图 CRUD、undo 与图片协议二进制核对；
 * 4. SIGKILL 杀掉本地 utility 子进程验证崩溃重启、业务库重开与无重复写入；
 * 5. 主进程优雅退出（SIGTERM / CDP Browser.close）后验证子进程全部回收（无僵尸/孤儿）且 ims-local.db 可重新打开；
 * 6. 第二轮启动后 SIGKILL 主进程验证子进程通过 disconnect 自清理不残留孤儿进程。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { deflateSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const skipBuild = args.includes('--skip-build')
const reuseReleaseDir = (() => {
  const idx = args.indexOf('--release-dir')
  return idx >= 0 ? args[idx + 1] : null
})()

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

function findImsDbUnder(dir, name) {
  if (!fs.existsSync(dir)) return null
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isFile() && entry.name === name) return full
    if (entry.isDirectory() && !entry.name.startsWith('.')) {
      const hit = findImsDbUnder(full, name)
      if (hit) return hit
    }
  }
  return null
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false
  try { process.kill(pid, 0); return true } catch (e) { return e && e.code === 'EPERM' }
}

function psChildren(mainPid) {
  try {
    const out = execFileSync('ps', ['-Ao', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
    return out.split('\n').map((line) => {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)
      return m ? { pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] } : null
    }).filter((row) => row && row.ppid === mainPid)
  } catch { return [] }
}

function isLocalUtilityProc(row) {
  if (row.cmd.includes('local-service-child')) return true
  if (!row.cmd.includes('--type=utility')) return false
  // 排除 Chromium 内置网络/音频等内建 utility 服务（本地业务子进程无 network.mojom 等子类型）
  if (/network\.mojom|audio\.mojom|data_decoder\.mojom|media\.mojom/.test(row.cmd)) return false
  return true
}

function findLocalChildren(mainPid) {
  return psChildren(mainPid).filter(isLocalUtilityProc)
}

async function waitForChild(mainPid, excludePids = [], timeoutMs = 15000, label = 'local child process') {
  const excluded = new Set(excludePids)
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const kids = findLocalChildren(mainPid).filter((k) => !excluded.has(k.pid))
    if (kids.length >= 1) return kids
    await delay(100)
  }
  throw new Error(`Timed out waiting for ${label}; current children of ${mainPid}: ${JSON.stringify(psChildren(mainPid))}`)
}

function makePng(seed = 5) {
  const crc32 = (bytes) => {
    let c = 0xffffffff
    for (const b of bytes) { c ^= b; for (let i = 0; i < 8; i++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1 }
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const t = Buffer.from(type), l = Buffer.alloc(4), cr = Buffer.alloc(4)
    l.writeUInt32BE(data.length); cr.writeUInt32BE(crc32(Buffer.concat([t, data])))
    return Buffer.concat([l, t, data, cr])
  }
  const w = 16, h = 12, row = w * 3 + 1
  const raw = Buffer.alloc(row * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = y * row + 1 + x * 3
    raw[o] = (seed * 31 + x * 7) % 256; raw[o + 1] = (seed * 17 + y * 13) % 256; raw[o + 2] = 200
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))
  ])
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.nextId = 1
    this.pending = new Map()
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true })
      this.ws.addEventListener('error', (e) => reject(new Error('CDP WebSocket error')), { once: true })
    })
    this.ws.addEventListener('message', (event) => {
      const data = typeof event.data === 'string' ? event.data : String(event.data)
      const msg = JSON.parse(data)
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else resolve(msg.result)
      }
    })
  }
  async send(method, params = {}) {
    await this.ready
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) {
      throw new Error('Renderer evaluate exception: ' + JSON.stringify(res.exceptionDetails.exception?.description || res.exceptionDetails.text))
    }
    return res.result?.value
  }
  close() { try { this.ws.close() } catch {} }
}

async function connectPageCdp(port, timeoutMs = 40000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await res.json()
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page) {
        const client = new CdpClient(page.webSocketDebuggerUrl)
        await client.ready
        await client.send('Runtime.enable')
        return client
      }
    } catch { /* retry */ }
    await delay(200)
  }
  throw new Error(`Timed out connecting to CDP on port ${port}`)
}

function spawnPackaged(binaryPath, userDataDir, fakeHome) {
  const portPromise = freePort()
  return portPromise.then((port) => {
    const child = spawn(binaryPath, [`--user-data-dir=${userDataDir}`, `--remote-debugging-port=${port}`, '--no-first-run'], {
      cwd: rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOME: fakeHome,
        CFFIXED_USER_HOME: fakeHome,
        XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
        XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
        XDG_CACHE_HOME: path.join(fakeHome, '.cache')
      }
    })
    const logs = []
    const pushLog = (chunk) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) { logs.push(line); if (logs.length > 200) logs.shift() }
      }
    }
    child.stdout.on('data', pushLog)
    child.stderr.on('data', pushLog)
    const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
    return { child, pid: child.pid, port, logs, exitPromise }
  })
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-t08-asar-'))
  try {
    if (!skipBuild) {
      execFileSync('pnpm', ['run', 'build'], { cwd: rootDir, stdio: 'inherit' })
    }
    let releaseDir = reuseReleaseDir
    if (!releaseDir) {
      releaseDir = path.join(tempRoot, 'release')
      execFileSync('pnpm', ['exec', 'electron-builder', '--dir', '--mac', `--config.directories.output=${releaseDir}`], {
        cwd: rootDir,
        stdio: 'inherit',
        env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
        timeout: 600_000
      })
    }

    // 定位 .app 与可执行文件
    const platformDirs = fs.readdirSync(releaseDir).filter((name) => name.startsWith('mac') && fs.statSync(path.join(releaseDir, name)).isDirectory())
    assert.ok(platformDirs.length > 0, 'mac platform output directory found')
    const macDir = path.join(releaseDir, platformDirs[0])
    const appBundle = fs.readdirSync(macDir).find((name) => name.endsWith('.app'))
    assert.ok(appBundle, '.app bundle generated')
    const resourcesDir = path.join(macDir, appBundle, 'Contents/Resources')
    const macosDir = path.join(macDir, appBundle, 'Contents/MacOS')
    const executableName = fs.readdirSync(macosDir)[0]
    const binaryPath = path.join(macosDir, executableName)
    assert.ok(fs.existsSync(binaryPath), 'packaged executable exists')

    const asarPath = path.join(resourcesDir, 'app.asar')
    assert.ok(fs.existsSync(asarPath), 'app.asar exists')
    const requireAsar = createRequire(path.join(rootDir, 'package.json'))
    let asar = null
    try { asar = requireAsar('@electron/asar') } catch {
      const storeDir = path.join(rootDir, 'node_modules/.pnpm')
      const hit = fs.readdirSync(storeDir).find((d) => d.startsWith('@electron+asar@'))
      asar = require(path.join(storeDir, hit, 'node_modules/@electron/asar'))
    }
    const entries = asar.listPackage(asarPath)
    assert.ok(entries.some((e) => e.endsWith('/out/main/local-service-child.js')), 'ASAR contains child entry bundle')
    assert.ok(entries.some((e) => e.includes('/out/main/chunks/') && e.endsWith('.js')), 'ASAR contains shared chunks required by child entry')
    assert.ok(entries.some((e) => e.endsWith('node_modules/exceljs/package.json')), 'ASAR contains exceljs runtime dependency')

    const png = makePng(13)
    const pngB64 = png.toString('base64')
    const pngLen = png.length

    const realDefaultDb = path.join(os.homedir(), 'Library/Application Support/IMS Desktop/ims-local.db')
    const realDefaultMtimeBefore = fs.existsSync(realDefaultDb) ? fs.statSync(realDefaultDb).mtimeMs : null

    const fakeHome1 = fs.mkdtempSync(path.join(tempRoot, 'home1-'))
    fs.mkdirSync(path.join(fakeHome1, 'Library/Application Support'), { recursive: true })
    const userDataDir = path.join(fakeHome1, 'Library/Application Support/IMS Desktop')
    const run1 = await spawnPackaged(binaryPath, userDataDir, fakeHome1)
    let cdp1 = null
    try {
      cdp1 = await connectPageCdp(run1.port)
      // 等桥接就绪与本地工作区完成挂载
      const t0 = Date.now()
      while (Date.now() - t0 < 25000) {
        const ok = await cdp1.evaluate(`typeof window.goodsApi !== 'undefined'`).catch(() => false)
        if (ok) break
        await delay(200)
      }
      assert.equal(await cdp1.evaluate(`typeof window.goodsApi !== 'undefined'`), true, 'goodsApi bridge available in packaged app')
      const dbInFakeHome = await (async () => {
        const deadline = Date.now() + 10000
        while (Date.now() < deadline) {
          const found = findImsDbUnder(fakeHome1, 'ims-local.db')
          if (found) return found
          await delay(100)
        }
        return null
      })()
      assert.ok(dbInFakeHome && dbInFakeHome.startsWith(fakeHome1 + path.sep), `business DB must live inside isolated temp home before writes (got: ${dbInFakeHome})`)
      if (realDefaultDb && fs.existsSync(realDefaultDb)) {
        assert.equal(fs.statSync(realDefaultDb).mtimeMs, realDefaultMtimeBefore, 'real user default ims-local.db mtime untouched')
      }

      const created = await cdp1.evaluate(`(async () => {
        const raw = Uint8Array.from(atob('${pngB64}'), c => c.charCodeAt(0))
        return await window.goodsApi.create({
          articleNumber: 'ASAR-ITEM-1', name: 'ASAR包内业务货品',
          image: { kind: 'replace', extension: 'png', data: raw },
          unitPrice: 39.9, cartonSize: '60*40*30', capacity: 60, weight: 2.5,
          colors: [{ code: 'ASAR-C1', colorName: '蓝', colorHex: '#0055AA', stock: 8 }]
        })
      })()`)
      assert.equal(created.ok, true, JSON.stringify(created))
      assert.ok(created.goods.imageUrl, 'image saved by local service child inside ASAR')

      const imageResult = await cdp1.evaluate(`new Promise((resolve) => {
        const img = new Image()
        img.onload = () => resolve({ ok: true, w: img.naturalWidth, h: img.naturalHeight })
        img.onerror = () => resolve({ ok: false })
        img.src = '${created.goods.imageUrl}'
      })`)
      assert.deepEqual(imageResult, { ok: true, w: 16, h: 12 }, 'ims-image:// <img> loads and decodes exact 16x12 picture in packaged app')

      const list1 = await cdp1.evaluate(`window.goodsApi.list()`)
      assert.equal(list1.filter((g) => g.articleNumber === 'ASAR-ITEM-1').length, 1)
      const undoOk = await cdp1.evaluate(`window.goodsApi.updateStock(${created.goods.id}, [{ id: ${created.goods.colors[0].id}, stock: 20 }]).then(() => window.goodsApi.undo())`)
      assert.equal(undoOk.ok, true, 'undo over utility process child works in ASAR package')

      const children1 = await waitForChild(run1.pid, [], 10000, 'local utility child of packaged app')
      const localChild = children1.find((c) => c.cmd.includes('local-service-child')) || children1[0]
      console.log(`Packaged main pid=${run1.pid}, local utility child pid=${localChild.pid}`)

      // 杀本地子进程验证 ASAR 内自动重启 + 业务库重开 + 不重复写入
      process.kill(localChild.pid, 'SIGKILL')
      const afterCrash = await waitForChild(run1.pid, [localChild.pid], 20000, 'restarted local utility child')
      assert.equal(isPidAlive(localChild.pid), false, 'old crashed child dead, only one writer instance alive')
      const newChildPid = afterCrash[0].pid
      assert.notEqual(newChildPid, localChild.pid)

      let afterList = null
      const tRestart = Date.now()
      while (Date.now() - tRestart < 15000) {
        try {
          afterList = await cdp1.evaluate(`window.goodsApi.list().catch(() => null)`)
          if (afterList && afterList.some((g) => g.articleNumber === 'ASAR-ITEM-1')) break
        } catch { /* CDP busy */ }
        await delay(200)
      }
      assert.ok(afterList && afterList.filter((g) => g.articleNumber === 'ASAR-ITEM-1').length === 1, 'packaged app re-queries local DB after child crash without duplicate rows')

      // 优雅退出：优先 SIGTERM（Electron macOS 触发 before-quit），若 6s 未退出用 CDP Browser.close 触发标准退出
      const termStart = Date.now()
      process.kill(run1.pid, 'SIGTERM')
      const graceful = await Promise.race([run1.exitPromise, delay(6000).then(() => null)])
      let quitResult = graceful
      if (!quitResult) {
        await cdp1.send('Browser.close').catch(() => {})
        quitResult = await Promise.race([run1.exitPromise, delay(8000).then(() => null)])
      }
      cdp1.close(); cdp1 = null
      assert.ok(quitResult, `packaged main process exited gracefully within timeout (logs: ${run1.logs.slice(-8).join(' | ')})`)
      assert.ok(Date.now() - termStart < 20000)

      // 主进程退出后所有子进程全部消失（无僵尸/孤儿残留）
      const childGoneDeadline = Date.now() + 4000
      let remainingKids = []
      while (Date.now() < childGoneDeadline) {
        remainingKids = psChildren(run1.pid).filter((k) => isLocalUtilityProc(k))
        if (!isPidAlive(newChildPid) && remainingKids.length === 0) break
        await delay(100)
      }
      assert.equal(isPidAlive(newChildPid), false, 'local utility child fully reaped after main graceful quit (no zombie)')
      assert.equal(remainingKids.length, 0, 'no orphan utility child remains after packaged app quit')

      // 业务库可重新打开且数据完整
      const dbPath = findImsDbUnder(fakeHome1, 'ims-local.db')
      assert.ok(dbPath, 'isolated ims-local.db path found')
      assert.ok(fs.existsSync(dbPath), 'ims-local.db exists in test userData dir')
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
        const count = db.prepare("SELECT COUNT(*) AS c FROM goods WHERE article_number = 'ASAR-ITEM-1'").get().c
        assert.equal(count, 1)
      } finally { db.close() }
      console.log('ASAR graceful quit & DB reopen check OK')
    } finally {
      if (cdp1) cdp1.close()
      if (isPidAlive(run1.pid)) { try { process.kill(run1.pid, 'SIGKILL') } catch {} await run1.exitPromise }
    }

    if (realDefaultDb && fs.existsSync(realDefaultDb)) {
      assert.equal(fs.statSync(realDefaultDb).mtimeMs, realDefaultMtimeBefore, 'real user default ims-local.db still untouched after whole round')
    }
    // 第二轮：SIGKILL 主进程验证 utility 子进程通过 disconnect 自清理，不留孤儿
    const fakeHome2 = fs.mkdtempSync(path.join(tempRoot, 'home2-'))
    fs.mkdirSync(path.join(fakeHome2, 'Library/Application Support'), { recursive: true })
    const run2 = await spawnPackaged(binaryPath, path.join(fakeHome2, 'Library/Application Support/IMS Desktop'), fakeHome2)
    try {
      const kids2 = await waitForChild(run2.pid, [], 15000, 'local utility child of second packaged run')
      const child2 = kids2.find((c) => c.cmd.includes('local-service-child')) || kids2[0]
      process.kill(run2.pid, 'SIGKILL')
      await run2.exitPromise
      assert.equal(isPidAlive(run2.pid), false)
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && isPidAlive(child2.pid)) await delay(100)
      assert.equal(isPidAlive(child2.pid), false, 'child self-exits via parent disconnect when main process is SIGKILLed (no orphan)')
      console.log('ASAR abnormal main SIGKILL -> child disconnect cleanup check OK')
    } finally {
      if (isPidAlive(run2.pid)) { try { process.kill(run2.pid, 'SIGKILL') } catch {} await run2.exitPromise }
    }

    console.log('PASS verify-asar-local-service: ASAR entry/chunks/exceljs, CRUD, binary images, undo, child crash restart, graceful quit, no zombies/orphans, DB reopen')
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error('verify-asar-local-service FAILED:', error)
  process.exit(1)
})
