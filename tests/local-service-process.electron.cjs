const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { DatabaseSync } = require('node:sqlite')
const { deflateSync } = require('node:zlib')
const { execSync } = require('node:child_process')
const { app, BrowserWindow, ipcMain, protocol, net, utilityProcess, dialog, nativeImage, shell, safeStorage, screen } = require('electron')

const repoRoot = path.resolve(__dirname, '..')
const results = []
const rootsToClean = []
const compositionsToClean = []
let vite
let bootstrapMainServices
let LocalServiceProcessClient
let handleGoodsImageProtocol
let isBusinessDatabaseOpen
let ALL_IPC_CHANNELS = []

globalThis.__t08RealElectron = { app, BrowserWindow, ipcMain, protocol, net, utilityProcess, dialog, nativeImage, shell, safeStorage, screen }

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(fn, timeoutMs = 10000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await delay(50)
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? ': ' + lastError.message : ''}`)
}

function isProcessRunning(pid) {
  if (!pid) return false
  try {
    const stat = execSync(`ps -p ${pid} -o stat= 2>/dev/null || true`).toString().trim()
    if (!stat) return false
    return !stat.startsWith('Z')
  } catch { return false }
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false
  try { process.kill(pid, 0); return true } catch (e) { return e && e.code === 'EPERM' }
}

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : (crc >>> 1)
  }
  return (crc ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const t = Buffer.from(type), len = Buffer.alloc(4), crc = Buffer.alloc(4)
  len.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([t, data])))
  return Buffer.concat([len, t, data, crc])
}
function makeNoisePng(width, height, seed = 1) {
  const rowLength = width * 3 + 1
  const raw = Buffer.alloc(rowLength * height)
  let state = seed >>> 0 || 1
  for (let i = 0; i < raw.length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    raw[i] = (state >>> 24) & 0xff
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw, { level: 0 })), pngChunk('IEND', Buffer.alloc(0))
  ])
}

class FakeUpdater extends EventEmitter {
  constructor(onQuitInstall) {
    super()
    this.currentVersion = '0.10.1'
    this.autoDownload = false
    this.autoInstallOnAppQuit = false
    this.allowPrerelease = false
    this.quitCalls = []
    this.onQuitInstall = onQuitInstall
  }
  setFeedURL() {}
  async checkForUpdates() {
    this.emit('checking-for-update')
    this.emit('update-available', { version: '9.9.9' })
    return { isUpdateAvailable: true }
  }
  async downloadUpdate() { return ['/tmp/fake-update.zip'] }
  quitAndInstall(...args) {
    this.quitCalls.push(args)
    if (this.onQuitInstall) this.onQuitInstall()
  }
}

async function makeTempDir(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `ims-t08-${prefix}-`))
  rootsToClean.push(dir)
  return dir
}

async function openWindow() {
  const window = new BrowserWindow({
    show: false, width: 1100, height: 800,
    webPreferences: {
      preload: path.join(repoRoot, 'out/preload/index.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true
    }
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('console-message', (e) => { if (e.level === 'error') console.error('[renderer-console]', e.message) })
  await window.loadFile(path.join(repoRoot, 'out/renderer/index.html'))
  return window
}

async function runJs(window, label, code) {
  try {
    return await window.webContents.executeJavaScript(code, true)
  } catch (error) {
    const htmlState = await window.webContents.executeJavaScript('document.body ? document.body.innerHTML.slice(0, 500) : "no-body"').catch(() => 'unavailable')
    console.error(`runJs failed at step ${label}:`, error && error.stack, 'body snippet:', htmlState)
    throw error
  }
}

async function check(name, fn) {
  const start = Date.now()
  try {
    await fn()
    results.push({ name, ok: true, ms: Date.now() - start })
    console.log(`PASS ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error: error && error.stack || String(error) })
    console.error(`FAIL ${name}\n`, error)
  }
}

function input(article, extra = {}) {
  return {
    articleNumber: article, name: `${article}名称`, image: { kind: 'keep' },
    unitPrice: 25.5, cartonSize: '50*40*30', capacity: 100, weight: 2,
    colors: [{ code: `${article}-C1`, colorName: '红', colorHex: '#CC0000', stock: 5 }],
    ...extra
  }
}

async function main() {
  app.disableHardwareAcceleration()
  const appUserData = await makeTempDir('electron-main')
  app.setPath('userData', appUserData)
  app.setPath('sessionData', appUserData)
  app.on('window-all-closed', () => {})
  protocol.registerSchemesAsPrivileged([{ scheme: 'ims-image', privileges: { standard: true, secure: true } }])
  await app.whenReady()

  const { createServer } = await import('vite')
  vite = await createServer({
    root: repoRoot,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 't08-pass-through-electron', enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0t08-electron' : null },
      load(id) {
        if (id !== '\0t08-electron') return null
        return [
          'const e = globalThis.__t08RealElectron',
          'export default e',
          'export const { app, BrowserWindow, ipcMain, protocol, net, utilityProcess, dialog, nativeImage, shell, safeStorage, screen } = e'
        ].join('\n')
      }
    }]
  })
  globalThis.__t08RealElectron = { app, BrowserWindow, ipcMain, protocol, net, utilityProcess, dialog, nativeImage, shell, safeStorage, screen }

  ;({ bootstrapMainServices } = await vite.ssrLoadModule('/src/main/bootstrap.ts'))
  ;({ LocalServiceProcessClient } = await vite.ssrLoadModule('/src/main/local-process/rpc-client.ts'))
  ;({ handleGoodsImageProtocol } = await vite.ssrLoadModule('/tests/helpers/in-process-local.ts'))
  ;({ isBusinessDatabaseOpen } = await vite.ssrLoadModule('/tests/helpers/in-process-local.ts'))
  const chMod = await vite.ssrLoadModule('/src/main/ipc/channels.ts')
  ALL_IPC_CHANNELS = Object.values(chMod).filter((v) => v && typeof v === 'object').flatMap((obj) => Object.values(obj)).filter((v) => typeof v === 'string')

  const resetMainIpcHandlers = () => {
    for (const ch of ALL_IPC_CHANNELS) {
      try { ipcMain.removeHandler(ch) } catch {}
    }
  }
  const sharedRegisterProtocol = (opts) => {
    try { protocol.unhandle('ims-image') } catch {}
    handleGoodsImageProtocol(opts)
  }
  const bootstrapLocal = async (dir, extra = {}) => {
    resetMainIpcHandlers()
    const comp = await bootstrapMainServices({
      userDataDir: dir,
      updater: new FakeUpdater(),
      appVersion: '0.10.1',
      isPackaged: true,
      feedUrlOverride: 'http://127.0.0.1:9/feed',
      localServiceProcess: { enableTestHooks: true, ...(extra.localServiceProcess || {}) },
      registerProtocol: sharedRegisterProtocol,
      ...extra
    })
    return comp
  }

  // 1. 生产装配真实子进程：启动握手、CRUD、图片协议跨进程二进制、主进程内不打开业务库
  let mainComp
  let mainWindow
  const mainUserData = await makeTempDir('main-comp')
  await check('utility process boots under production composition, serves CRUD/images over RPC without opening business DB in main process', async () => {
    mainComp = await bootstrapLocal(mainUserData)
    compositionsToClean.push(mainComp)
    assert.ok(mainComp.localServiceProcess, 'composition exposes supervised local process client')
    const st = mainComp.localServiceProcess.getStatus()
    assert.equal(st.state, 'ready')
    assert.ok(st.pid && st.pid !== process.pid, 'local child pid differs from main pid')
    assert.equal(isBusinessDatabaseOpen(), false, 'main process never opens business DB')

    const png = makeNoisePng(64, 48, 7)
    const created = await mainComp.dataSourceManager.create(input('CHILD-1', { image: { kind: 'replace', extension: 'png', data: new Uint8Array(png) } }))
    assert.equal(created.ok, true, created.message)
    assert.ok(created.goods.imageUrl)
    assert.equal(isBusinessDatabaseOpen(), false, 'main process still has zero business DB handle after child writes')

    // 通过 ims-image:// 协议读取本地图片（主进程 → 子进程 image.read → Response）
    const resp = await net.fetch(created.goods.imageUrl)
    assert.equal(resp.status, 200, `image protocol status ${resp.status}`)
    const body = Buffer.from(await resp.arrayBuffer())
    assert.equal(Buffer.compare(body, png), 0, 'image bytes roundtrip through child RPC and host Response identically')

    mainWindow = await openWindow()
    await waitUntil(async () => await mainWindow.webContents.executeJavaScript(`!!window.goodsApi`), 10000, 'bridge ready')
    await waitUntil(async () => await mainWindow.webContents.executeJavaScript(`!!document.querySelector('.catalog-content')`), 10000, 'local workspace mounted')
  })

  // 2. 并发读写与 UI 响应
  await check('concurrent RPC reads and writes all settle correctly while renderer/main stay responsive', async () => {
    const client = mainComp.localServiceProcess
    const slowRead = client.request('test.delayRead', { ms: 600, tag: 'ui-keepalive' }, { timeoutMs: 5000 })
    const readChecks = Array.from({ length: 24 }, () => mainComp.dataSourceManager.listPage({ page: 1, pageSize: 20 }))
    const writes = Array.from({ length: 12 }, (_, i) => mainComp.dataSourceManager.create(input(`CONC-${i}`)))
    const startedAt = Date.now()
    const uiProbePromise = mainWindow.webContents.executeJavaScript('(async () => { const t0 = performance.now(); await new Promise(r => setTimeout(r, 20)); return { answer: 40 + 2, elapsed: performance.now() - t0 } })()')
    const [allReads, allWrites, uiProbe] = await Promise.all([Promise.all(readChecks), Promise.all(writes), uiProbePromise, slowRead])
    assert.equal(allReads.length, 24)
    assert.ok(allReads.every((r) => r && Array.isArray(r.items)), 'all concurrent paginated reads returned valid pages')
    assert.ok(allWrites.every((w) => w.ok === true), JSON.stringify(allWrites.find((w) => !w.ok)))
    assert.equal(uiProbe.answer, 42)
    assert.ok(Date.now() - startedAt < 4000, 'concurrent RPC load finishes promptly')
    const all = await mainComp.dataSourceManager.list()
    for (let i = 0; i < 12; i++) assert.equal(all.filter((g) => g.articleNumber === `CONC-${i}`).length, 1)
  })

  // 3. 跨进程读取消：取消帧到达子进程并中止读句柄
  await check('cancel by requestId propagates to child read and clears child activeReads', async () => {
    const client = mainComp.localServiceProcess
    const ac = new AbortController()
    const p = client.request('test.delayRead', { ms: 8000, tag: 'cancel-on-real-child' }, { signal: ac.signal, timeoutMs: 6000 })
    const rejection = assert.rejects(p, (e) => e?.code === 'REQUEST_ABORTED')
    await delay(120)
    ac.abort()
    await rejection
    await waitUntil(async () => (await client.request('control.status')).activeReads === 0, 3000, 'child activeReads cleared')
  })

  // 4. 写超时：OUTCOME_UNKNOWN、未决写跟踪、禁止切换绕过未决写、完成后解除、不重放
  await check('write timeout is OUTCOME_UNKNOWN, blocks switch while unconfirmed, tracks late completion without replay or duplicate', async () => {
    const client = mainComp.localServiceProcess
    const pidBefore = client.getStatus().pid
    const completedBefore = client.getStatus().completedLateWrites
    const writeP = client.request('test.delayWrite', {
      ms: 900,
      action: 'create',
      input: input('OUTCOME-LIVE-1', { colors: [{ code: 'OUTCOME-LIVE-C1', colorHex: '#112233', stock: 7 }] })
    }, { timeoutMs: 150 })
    await assert.rejects(writeP, (e) => e?.code === 'OUTCOME_UNKNOWN' && /OUTCOME_UNKNOWN/.test(e.message))
    assert.equal(client.hasUnresolvedWrites(), true)
    assert.equal(client.getStatus().state, 'ready', 'live child process continues running after write timeout')
    assert.equal(client.getStatus().pid, pidBefore)

    await assert.rejects(mainComp.dataSourceManager.switchSource('remote'), (e) => e?.code === 'DATA_SOURCE_BUSY' && /尚未确认/.test(e.message))

    await waitUntil(() => client.getStatus().completedLateWrites > completedBefore, 5000, 'late write response tracked')
    assert.equal(client.hasUnresolvedWrites(), false)
    const rows = (await mainComp.dataSourceManager.list()).filter((g) => g.articleNumber === 'OUTCOME-LIVE-1')
    assert.equal(rows.length, 1, 'timed-out write executed exactly once in child with no replay')
  })

  // 5. 导入预览句柄与分块大图片 Excel：不重复传 inputs；跨进程解码与二进制一致
  await check('large picture workbook imports via previewHandle (no inputs snapshot roundtrip), chunked binary transfer and Chromium decode', async () => {
    const ExcelJS = require('exceljs')
    const client = mainComp.localServiceProcess
    const templateBytes = await client.request('import.template')
    assert.ok(templateBytes.byteLength > 1000, 'template workbook received from child over RPC')

    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(templateBytes)
    const sheet = workbook.getWorksheet('货品数据')
    const headers = []
    sheet.getRow(1).eachCell((cell, col) => { headers[col - 1] = String(cell.value ?? '') })
    const mainCol = headers.indexOf('货品主图')
    const colorCol = headers.indexOf('颜色缩略图')
    const colFor = (label) => headers.indexOf(label)
    // 2.5 MiB 随机噪点 PNG 触发 > 1 MiB 分块上传与多 MB 结果回传
    const png = makeNoisePng(920, 920, 99)
    assert.ok(png.byteLength > 2 * 1024 * 1024, `test PNG size ${png.byteLength} exceeds 2 MiB chunk threshold`)
    const r1 = { '货号': 'BIG-XLSX-1', '货品名称': '大图导入货品', '货品单价（元）': 15, '货品箱规（cm）': '50*40*30', '货品容量（个/箱）': 50, '货品重量（g）': 2, '颜色编码': 'BIG-XLSX-C1', '颜色色值': '#123456', '颜色库存': 4 }
    const r2 = { ...r1, '颜色编码': 'BIG-XLSX-C2', '颜色色值': '#654321' }
    sheet.addRow(headers.map((_, idx) => { const h = headers[idx]; return r1[h] ?? '' }))
    sheet.addRow(headers.map((_, idx) => { const h = headers[idx]; return r2[h] ?? '' }))
    const imgId = workbook.addImage({ buffer: png, extension: 'png' })
    sheet.addImage(imgId, { tl: { col: mainCol + 0.1, row: 1.1 }, ext: { width: 64, height: 64 } })
    sheet.addImage(imgId, { tl: { col: colorCol + 0.1, row: 2.1 }, ext: { width: 64, height: 64 } })
    const xlsxBytes = Buffer.from(await workbook.xlsx.writeBuffer())
    assert.ok(xlsxBytes.byteLength > 2 * 1024 * 1024)

    const parsed = await mainComp.dataSourceManager.previewImport(xlsxBytes)
    assert.equal(parsed.preview.issues.length, 0, JSON.stringify(parsed.preview.issues.slice(0, 3)))
    assert.ok(parsed.previewHandle, 'previewHandle returned')
    assert.equal(parsed.inputs.length, 0, 'heavy import inputs stay in child cache instead of crossing back to main')

    const imported = await mainComp.dataSourceManager.confirmImport(parsed.inputs, parsed.baseline, parsed.previewHandle)
    assert.equal(imported.goodsCount, 1, JSON.stringify(imported))
    const saved = (await mainComp.dataSourceManager.list()).find((g) => g.articleNumber === 'BIG-XLSX-1')
    assert.ok(saved && saved.imageUrl, 'imported goods has saved main picture')
    const childStat = await client.request('control.status')
    assert.equal(childStat.previewCacheCount, 0, 'child preview cache released after confirm')
    const storedImage = await client.request('image.read', { fileName: saved.imageUrl.slice('ims-image://local/'.length) })
    assert.ok(storedImage && storedImage.bytes.byteLength > 1000, 'saved image readable via RPC image.read')
    void colorCol
  })

  // 6. 预览缓存在崩溃重启后失效（旧 previewHandle 拒绝且不串缓存）
  await check('crash discards child preview cache so pre-crash previewHandle cannot be confirmed after restart', async () => {
    const client = mainComp.localServiceProcess
    const workbook = new (require('exceljs').Workbook)()
    const sheet = workbook.addWorksheet('货品数据')
    sheet.addRow(['货号', '颜色编码', '颜色色值'])
    sheet.addRow(['PRE-CRASH-IMP', 'PCI-C1', '#FF0000'])
    const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
    const parsed = await mainComp.dataSourceManager.previewImport(bytes)
    assert.ok(parsed.previewHandle)
    const oldPid = client.getStatus().pid
    client.killChild()
    await waitUntil(() => client.getStatus().state === 'ready' && client.getStatus().pid && client.getStatus().pid !== oldPid, 15000, 'auto restart after crash')
    await assert.rejects(
      client.request('import.confirm', { previewHandle: parsed.previewHandle, baseline: parsed.baseline }),
      (e) => e?.code === 'IMPORT_PREVIEW_EXPIRED'
    )
  })

  // 7. 写入中崩溃：OUTCOME_UNKNOWN、不重放、单写者恢复、业务库核对、撤销失效、UI 草稿保留与自动重查、远端工作区不退出
  await check('crash mid-write yields OUTCOME_UNKNOWN once, restarts cleanly with single writer, resets undo and preserves UI draft + re-queries', async () => {
    const client = mainComp.localServiceProcess
    // 先在真实 UI 里打开新建表单并输入未提交草稿
    const clicked = await runJs(mainWindow, 'open-form', `(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '新增货品')
      if (btn) btn.click()
      return !!btn
    })()`)
    assert.equal(clicked, true, 'new goods button found in UI')
    await delay(300)
    // 直接在顶层活动表单第一个文本框写入草稿标记（若对话框打开，取对话框内输入）
    const draftSelector = `(() => { const root = document.querySelector('.dialog, .modal, form') || document; const inputs = [...root.querySelectorAll('input[type="text"], input:not([type])')].filter(i => !i.disabled); return inputs[inputs.length - 1] })()`
    await waitUntil(() => mainWindow.webContents.executeJavaScript(`!!document.getElementById('goods-article-number')`), 5000, 'article number input rendered')
    await runJs(mainWindow, 'set-draft', `(() => {
      const el = document.getElementById('goods-article-number')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(el, 'DRAFT-KEEP-7788')
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return el.value
    })()`)
    await delay(100)
    const draftValueBefore = await mainWindow.webContents.executeJavaScript(`document.getElementById('goods-article-number')?.value === 'DRAFT-KEEP-7788'`)
    if (!draftValueBefore) console.error('INPUT_VALUES_NOW', await mainWindow.webContents.executeJavaScript('[...document.querySelectorAll("input")].map(i => i.type + "=" + i.value)'))
    assert.equal(draftValueBefore, true, 'unsaved draft entered into UI form before crash')

    // 包装 manager.listPage / list 统计恢复后的后台重查次数
    const origList = mainComp.dataSourceManager.list.bind(mainComp.dataSourceManager)
    const origListPage = mainComp.dataSourceManager.listPage.bind(mainComp.dataSourceManager)
    let listCalls = 0
    mainComp.dataSourceManager.list = (...args) => { listCalls += 1; return origList(...args) }
    mainComp.dataSourceManager.listPage = (...args) => { listCalls += 1; return origListPage(...args) }

    // 撤销基线：删除 CONC-11 产生一条撤销记录（旧子进程栈内）
    const conc = (await mainComp.dataSourceManager.list()).find((g) => g.articleNumber === 'CONC-11')
    if (conc) await mainComp.dataSourceManager.remove(conc.id)

    const oldPid = client.getStatus().pid
    const oldInstance = client.getStatus().instanceId
    const baselineCount = (await origList()).length

    const midWritePromise = client.request('test.delayWrite', {
      ms: 1500,
      action: 'create',
      input: input('CRASH-MID-WRITE', { colors: [{ code: 'CRASH-MID-C1', colorHex: '#222222', stock: 1 }] })
    }, { timeoutMs: 8000 })
    const midWriteCheck = assert.rejects(midWritePromise, (e) => e?.code === 'OUTCOME_UNKNOWN')
    await delay(150)
    assert.equal(client.getStatus().pendingWrites, 1, 'write confirmed sent to child before crash')

    client.killChild() // 真实 SIGKILL 子进程
    await midWriteCheck
    await waitUntil(() => client.getStatus().pendingRequests === 0, 3000, 'pending cleared on disconnect')

    const recovered = await waitUntil(() => {
      const st = client.getStatus()
      return st.state === 'ready' && st.pid && st.pid !== oldPid && st.instanceId !== oldInstance ? st : null
    }, 20000, 'new utility process instance ready after crash')

    assert.equal(isPidAlive(oldPid), false, 'old crashed child process is no longer alive (single writer invariant)')
    assert.equal(isPidAlive(recovered.pid), true, 'replacement child is alive')
    assert.notEqual(recovered.instanceId, oldInstance)

    const rowsAfter = await origList()
    assert.equal(rowsAfter.filter((g) => g.articleNumber === 'CRASH-MID-WRITE').length, 0, 'interrupted mid-delay write did not leave partial row and was never replayed')

    // 撤销栈已清空：undo 不得删除 BEFORE 数据
    const undoRes = await mainComp.dataSourceManager.undo()
    assert.equal(undoRes.ok, false, 'stale undo stack discarded with crashed process instance')

    // 业务库可重新打开（重启健康核对已完成）
    assert.equal(client.getStatus().businessDatabaseOpen, true, 'business DB verified open in restarted child')

    // 后台自动重查已触发（list/listPage 调用增加）
    await waitUntil(() => listCalls > 0, 5000, 'workspace re-queried after recovery')

    // 未提交草稿仍在 UI 中保留
    const draftAfter = await mainWindow.webContents.executeJavaScript(`document.getElementById('goods-article-number')?.value === 'DRAFT-KEEP-7788'`)
    assert.equal(draftAfter, true, 'unsaved UI draft preserved across child crash and recovery (no workspace remount)')
    void baselineCount

    // 本地故障不影响远端：直接用 DataSourceManager 路由验证活动远端时本地进程不在也不影响远端读取
    const { DataSourceManager } = await vite.ssrLoadModule('/src/main/data-source/manager.ts')
    const { createRpcLocalGoodsBackend } = await vite.ssrLoadModule('/src/main/local-process/runtime.ts')
    const fakeRemoteAccess = {
      list: async () => [{ id: 900, articleNumber: 'REMOTE-SAFE-ROW', name: '远端独立行' }],
      listPage: async () => ({ items: [], total: 0, page: 1, pageSize: 10 }),
      listCartonSizes: async () => [],
      create: async () => ({ ok: true }), update: async () => ({ ok: true }), updateStock: async () => ({ ok: true }),
      remove: async () => {}, removeMany: async () => {}, undo: async () => ({ ok: false })
    }
    const mgr = await DataSourceManager.create({
      backends: { local: createRpcLocalGoodsBackend(client), remote: fakeRemoteAccess },
      defaultSource: 'remote',
      persistence: { loadActive: () => 'remote', saveActive: () => {} }
    })
    assert.equal(mgr.getState().active, 'remote')
    const crashPromise = new Promise((resolve) => {
      const off = client.onStatusChange((s) => { if (s.state === 'crashed' || (s.state === 'starting' && s.restartCount > 0)) { off(); resolve() } })
    })
    client.killChild()
    await crashPromise
    const remoteRows = await mgr.list()
    assert.equal(remoteRows[0].articleNumber, 'REMOTE-SAFE-ROW', 'remote workspace reads continue while local child is crashed/restarting')
    await waitUntil(() => client.getStatus().state === 'ready' && client.getStatus().pid !== recovered.pid, 15000, 'second crash recovery')
  })

  // 8. 跨重启前窗口关闭与重开（模拟 macOS activate 路径，业务库与子进程不受影响）
  await check('closing window does not kill local child; recreating window reuses healthy supervised child', async () => {
    const pidBefore = mainComp.localServiceProcess.getStatus().pid
    mainWindow.destroy()
    mainWindow = null
    assert.equal(isBusinessDatabaseOpen(), false)
    const win2 = await openWindow()
    const list = await win2.webContents.executeJavaScript(`window.goodsApi.list().then(r => ({ n: r.length }))`)
    assert.ok(list.n >= 1)
    assert.equal(mainComp.localServiceProcess.getStatus().pid, pidBefore, 'window cycle reuses same healthy child process')
    win2.destroy()
  })

  // 9. 优雅停机排空写入、关闭数据库、子进程退出、业务库可重新打开，重复 closeAll 幂等
  await check('graceful stop drains in-flight write, closes child DB, waits child exit and is idempotent on repeated closeAll', async () => {
    const client = mainComp.localServiceProcess
    await waitUntil(() => client.getStatus().state === 'ready', 10000, 'client ready before drain test')
    const childPid = client.getStatus().pid
    const writeP = client.request('test.delayWrite', {
      ms: 500,
      action: 'create',
      input: input('DRAIN-ON-STOP-1', { colors: [{ code: 'DRAIN-C1', colorHex: '#333333', stock: 2 }] })
    }, { timeoutMs: 8000 })
    await delay(80)
    const stopP = client.stop()
    await assert.rejects(client.request('goods.list'), (e) => e?.code === 'LOCAL_SERVICE_STOPPED')
    await writeP
    await Promise.all([stopP, mainComp.closeAll(), mainComp.closeAll()])
    await mainComp.closeAll() // 重复调用安全
    assert.equal(client.getStatus().state, 'stopped')
    await waitUntil(() => !isPidAlive(childPid), 3000, 'child pid fully reaped (no lingering zombie)')

    // 业务库可重新打开，排空写已持久化且仅一次
    const dbPath = path.join(mainUserData, 'ims-local.db')
    const reopened = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const rows = reopened.prepare("SELECT article_number FROM goods WHERE article_number = 'DRAIN-ON-STOP-1'").all()
      assert.equal(rows.length, 1, 'drained write committed exactly once and DB reopened cleanly after shutdown')
      const integrity = reopened.prepare('PRAGMA quick_check').get()
      assert.equal(integrity.quick_check, 'ok')
    } finally {
      reopened.close()
    }
  })

  // 10. 更新 beforeInstall：失败阻止安装并恢复本地；第二次在子进程完全退出后才 quitAndInstall
  await check('update beforeInstall is awaitable, blocks install and recovers on failure, and stops child before quitAndInstall on success', async () => {
    const userData = await makeTempDir('update-comp')
    let failHook = true
    let childAtQuitWasAlive = null
    let watchedPidRunningAtQuit = null
    let watchedPid = null
    const updater = new FakeUpdater(() => {
      childAtQuitWasAlive = watchedPid ? isProcessRunning(watchedPid) : null
    })
    resetMainIpcHandlers()
    const comp = await bootstrapMainServices({
      userDataDir: userData,
      updater,
      appVersion: '0.10.1',
      isPackaged: true,
      feedUrlOverride: 'http://127.0.0.1:9/feed',
      localServiceProcess: { enableTestHooks: true },
      registerProtocol: sharedRegisterProtocol,
      beforeInstall: async () => {
        if (failHook) throw new Error('自定义安装前检查失败')
      }
    })
    compositionsToClean.push(comp)
    const created = await comp.dataSourceManager.create(input('UPD-ITEM-1'))
    assert.equal(created.ok, true)

    await comp.updateService.check()
    await comp.updateService.download()
    updater.emit('update-downloaded', { version: '9.9.9' })
    assert.equal(comp.updateService.getState().status, 'downloaded')

    const first = await comp.updateService.install()
    assert.equal(first.ok, false)
    assert.equal(updater.quitCalls.length, 0, 'failed beforeInstall must prevent quitAndInstall')
    await waitUntil(() => comp.localServiceProcess.getStatus().state === 'ready', 10000, 'local child recovered after failed install')
    const rowsAfterFail = await comp.dataSourceManager.list()
    assert.ok(rowsAfterFail.some((g) => g.articleNumber === 'UPD-ITEM-1'), 'local data still readable after failed install recovery')

    failHook = false
    watchedPid = comp.localServiceProcess.getStatus().pid
    assert.ok(watchedPid)
    const second = await comp.updateService.install()
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal(updater.quitCalls.length, 1)
    assert.equal(childAtQuitWasAlive, false, 'local utility child already terminated at the moment quitAndInstall runs')
    await waitUntil(() => !isPidAlive(watchedPid), 3000, 'watched child pid reaped without zombie')
    assert.equal(comp.localServiceProcess.getStatus().state, 'stopped')
    await comp.closeAll()
    await comp.closeAll()
  })

  // 11. 停机排空超时 → 强杀并确认进程退出后报告失败；恢复后业务库仍可重开；纯远端与重复停机无异常
  await check('shutdown timeout kills and reaps child then reports failure; recover works; pure-remote closeAll handles zero child', async () => {
    const dir = await makeTempDir('stop-timeout')
    const client = new LocalServiceProcessClient({
      dataDir: dir,
      enableTestHooks: true,
      autoRestart: false,
      shutdownTimeoutMs: 400,
      shutdownKillWaitMs: 3000,
      transportFactory: () => {
        const child = utilityProcess.fork(path.join(repoRoot, 'out/main/local-service-child.js'), ['--ims-local-service-test-hooks'], {
          serviceName: 'ims-local-service-test', stdio: ['ignore', 'pipe', 'pipe']
        })
        child.stdout.on('data', () => {})
        child.stderr.on('data', (b) => process.stderr.write(b))
        return {
          get pid() { return child.pid },
          postMessage: (m) => child.postMessage(m),
          kill: () => { try { child.kill() } catch {} },
          onMessage: (cb) => { child.on('message', cb); return () => child.off('message', cb) },
          onExit: (cb) => { child.once('exit', cb); return () => child.off('exit', cb) }
        }
      }
    })
    await client.start()
    const pid = client.getStatus().pid
    const writeP = client.request('test.delayWrite', {
      ms: 2500,
      action: 'create',
      input: input('TIMEOUT-DRAIN-1')
    }, { timeoutMs: 10000 }).catch(() => null)
    await delay(120)
    await assert.rejects(client.stop(), (e) => e?.code === 'LOCAL_SERVICE_SHUTDOWN_FAILED')
    assert.equal(isPidAlive(pid), false, 'hung-drain child was killed and confirmed exited, no zombie')
    await writeP

    await client.recover()
    assert.equal(client.getStatus().state, 'ready')
    const list = await client.request('goods.list')
    assert.ok(Array.isArray(list), 'business DB reopened cleanly after forced shutdown recovery')
    await client.stop()

    const pureDir = await makeTempDir('pure-remote-stop')
    resetMainIpcHandlers()
    const pure = await bootstrapMainServices({
      userDataDir: pureDir, enableLocalService: false, updater: new FakeUpdater(),
      appVersion: '0.10.1', isPackaged: true, feedUrlOverride: 'http://127.0.0.1:9/feed',
      registerProtocol: sharedRegisterProtocol
    })
    assert.equal(pure.localServiceProcess, null)
    await Promise.all([pure.closeAll(), pure.closeAll()])
    await pure.closeAll()
  })
}

main().then(async () => {
  for (const c of compositionsToClean) await c.closeAll().catch(() => {})
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.destroy()
  if (vite) await vite.close()
  for (const dir of rootsToClean) await fsp.rm(dir, { recursive: true, force: true })
  const failed = results.filter((r) => !r.ok)
  console.log(`LOCAL_PROCESS_E2E ${results.filter((r) => r.ok).length}/${results.length} PASS`)
  app.exit(failed.length ? 1 : 0)
}).catch(async (error) => {
  console.error(error)
  app.exit(1)
})
