// Run with `pnpm run build && electron scripts/benchmark-local-process.cjs`.
// Measures Task 08 production Utility Process local service path against Task 01 baseline dataset/methods.
const { app, BrowserWindow, ipcMain, net, protocol, nativeImage, dialog, shell } = require('electron')
const assert = require('node:assert/strict')
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const zlib = require('node:zlib')
const { execFileSync } = require('node:child_process')
const { EventEmitter } = require('node:events')

globalThis.__imsBenchLpElectron = { app, BrowserWindow, ipcMain, net, protocol, nativeImage, dialog, shell, utilityProcess: require('electron').utilityProcess }

const config = {
  seedGoods: Number(process.env.IMS_BENCH_GOODS || 300),
  importGoods: Number(process.env.IMS_BENCH_IMPORT_GOODS || 100),
  exportGoods: Number(process.env.IMS_BENCH_EXPORT_GOODS || 100),
  pdfGoods: Number(process.env.IMS_BENCH_PDF_GOODS || 50),
  samples: Number(process.env.IMS_BENCH_SAMPLES || 25),
  keepDir: process.env.IMS_BENCH_KEEP === '1'
}

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-lp-perf-'))
app.setPath('userData', directory)
app.setPath('sessionData', directory)
app.setPath('logs', directory)
app.setPath('crashDumps', directory)
app.on('window-all-closed', () => {})

protocol.registerSchemesAsPrivileged([{ scheme: 'ims-image', privileges: { standard: true, secure: true } }])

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
  len.writeUInt32BE(data.length)
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])))
  return Buffer.concat([len, t, data, crc])
}
function makePng(width, height, seed) {
  const rowLength = width * 3 + 1
  const raw = Buffer.alloc(rowLength * height, 0)
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const o = row * rowLength + 1 + col * 3
      raw[o] = (seed * 17 + row * 3) % 256
      raw[o + 1] = (seed * 31 + col * 5) % 256
      raw[o + 2] = (seed * 13 + 80) % 256
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))
  ])
}
function uuidFor(index) {
  const hex = (index + 1).toString(16).padStart(12, '0')
  return `44444444-4444-4444-8444-${hex}`
}
function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return Number(sorted[Math.max(0, idx)].toFixed(2))
}

const peaksMb = {}
const rssSamples = { idle: [] }
let currentPhase = 'startup'
let watchedChildPid = null

function sampleTotalRssMiB() {
  const pids = [...new Set([
    process.pid,
    ...app.getAppMetrics().map((m) => m.pid).filter((p) => p && p !== process.pid),
    ...(watchedChildPid ? [watchedChildPid] : [])
  ])]
  try {
    const out = execFileSync('ps', ['-o', 'rss=', '-p', pids.join(',')], { encoding: 'utf8' })
    const kb = out.split('\n').map((line) => Number(line.trim())).filter((n) => Number.isFinite(n)).reduce((a, b) => a + b, 0)
    if (kb > 0) return kb / 1024
  } catch { /* fallback */ }
  return process.memoryUsage().rss / (1024 * 1024)
}
function recordPeak() {
  const rss = sampleTotalRssMiB()
  peaksMb[currentPhase] = Math.max(peaksMb[currentPhase] ?? 0, rss)
  if (rssSamples[currentPhase]) rssSamples[currentPhase].push(rss)
}
function beginPhase(name) { currentPhase = name; recordPeak() }

async function main() {
  await app.whenReady()

  // 种子阶段用 LocalService 包实例快速落盘（完成后关闭，生产子进程启动前无并发写连接）
  const { createLocalService } = await import('@ims/local-service')
  const seedService = createLocalService({ dataDir: directory })
  seedService.initialize()
  const db = seedService.database
  const imageDir = path.join(directory, 'goods-images')
  fs.mkdirSync(imageDir, { recursive: true })
  const distinctCount = 20
  const pngFiles = Array.from({ length: distinctCount }, (_, i) => {
    const name = `${uuidFor(i)}.png`
    fs.writeFileSync(path.join(imageDir, name), makePng(48, 36, i + 1))
    return name
  })
  const insertGoods = db.prepare(`
    INSERT INTO goods (name, article_number, image_file, unit_price_cents, carton_size, volume, capacity, weight, created_at, updated_at)
    VALUES (?, ?, ?, ?, '20*10*5', 0.001, 10, 250, '2026-12-01T08:00:00.000Z', '2026-12-01T08:00:00.000Z')
  `)
  const insertColor = db.prepare(`
    INSERT INTO goods_colors (goods_id, code, color_name, color_name_source, color_hex, color_hex_source, image_file, sort_order, stock, unit_price_cents, weight)
    VALUES (?, ?, '红', 'auto', '#AA3322', 'auto', NULL, ?, 10, 1000, 250)
  `)
  db.exec('BEGIN')
  for (let i = 0; i < config.seedGoods; i += 1) {
    const file = i % 2 === 0 ? pngFiles[i % pngFiles.length] : null
    const r = insertGoods.run(`基准货品 ${i}`, `BENCH-${String(i + 1).padStart(4, '0')}`, file, 1000 + (i % 50) * 10)
    const id = Number(r.lastInsertRowid)
    for (let c = 0; c < 3; c += 1) insertColor.run(id, `B-${i}-${c}`, c)
  }
  db.exec('COMMIT')
  seedService.close()

  // 启动生产装配（含真实 Utility Process 本地子进程与真实 IPC 通道）

  const { createServer } = await import('vite')
  globalThis.__imsBenchLpElectron = { app, BrowserWindow, ipcMain, net, protocol, nativeImage, dialog, shell, utilityProcess: require('electron').utilityProcess }
  const server = await createServer({
    root: path.resolve(__dirname, '..'),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'bench-lp-electron', enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0bench-lp-electron' : null },
      load(id) {
        if (id !== '\0bench-lp-electron') return null
        return 'const e = globalThis.__imsBenchLpElectron\nexport default e\nexport const { app, BrowserWindow, ipcMain, net, protocol, nativeImage, dialog, shell, utilityProcess } = e'
      }
    }]
  })
  const { bootstrapMainServices: bootstrap } = await server.ssrLoadModule('/src/main/bootstrap.ts')
  const transferModule = (Object.assign({}, await server.ssrLoadModule('/src/main/goods-transfer.ts'), await server.ssrLoadModule('/tests/helpers/in-process-local.ts')))
  const { importTemplateWorkbook } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const { documentWorkbook } = await server.ssrLoadModule('/src/main/goods-transfer-document.ts')
  const { decoratePdfHtml, DEFAULT_PDF_OPTIONS, pdfExportTime } = await import('@ims/contracts')

  class NoopUpdater extends EventEmitter {
    setFeedURL() {}
    async checkForUpdates() { return { isUpdateAvailable: false } }
    async downloadUpdate() { return [] }
    quitAndInstall() {}
  }

  const sampler = setInterval(recordPeak, 100)
  sampler.unref?.()

  const comp = await bootstrap({
    userDataDir: directory,
    updater: new NoopUpdater(),
    appVersion: '0.10.1',
    isPackaged: false,
    enableLocalService: true
  })
  const localClient = comp.localServiceProcess
  watchedChildPid = localClient.getStatus().pid

  const windowStart = performance.now()
  const window = new BrowserWindow({
    title: '货品管理', width: 1000, height: 700, show: false, autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../out/preload/index.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true
    }
  })
  let loadFinishedAt = windowStart
  const loaded = new Promise((resolve) => window.webContents.once('did-finish-load', () => { loadFinishedAt = performance.now(); resolve() }))
  await window.loadFile(path.join(__dirname, '../out/renderer/index.html'))
  await loaded

  let readyFound = false
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    readyFound = await window.webContents.executeJavaScript(
      "Boolean(document.querySelector('.catalog-content') && document.body.textContent.includes('BENCH-'))"
    )
    if (readyFound) break
    await new Promise((r) => setTimeout(r, 25))
  }
  const windowInteractiveMs = performance.now() - windowStart
  assert.ok(readyFound, 'workspace interactive within timeout')
  const navTiming = await window.webContents.executeJavaScript(`(() => {
    const entry = performance.getEntriesByType('navigation')[0]
    return entry ? { domContentLoadedMs: Number(entry.domContentLoadedEventEnd.toFixed(1)), loadEventEndMs: Number(entry.loadEventEnd.toFixed(1)) } : null
  })()`)

  beginPhase('idle')
  await new Promise((r) => setTimeout(r, 1000))
  const idleRssMb = rssSamples.idle.length
    ? rssSamples.idle.reduce((a, b) => a + b, 0) / rssSamples.idle.length
    : sampleTotalRssMiB()

  beginPhase('list')
  const listStats = await window.webContents.executeJavaScript(`(async () => {
    const samples = []
    for (let i = 0; i < ${config.samples + 5}; i += 1) {
      const t0 = performance.now()
      await window.goodsApi.listPage({ page: 1, pageSize: 50, sort: { field: 'updatedAt', order: 'desc' } })
      const dt = performance.now() - t0
      if (i >= 5) samples.push(dt)
    }
    return samples
  })()`)
  listStats.sort((a, b) => a - b)

  beginPhase('import')
  const ExcelJS = require('exceljs')
  const templateWb = new ExcelJS.Workbook()
  await templateWb.xlsx.load(await importTemplateWorkbook())
  const sheet = templateWb.getWorksheet('货品数据')
  const importImage = makePng(64, 48, 77)
  const imageId = templateWb.addImage({ buffer: importImage, extension: 'png' })
  for (let i = 0; i < config.importGoods; i += 1) {
    const rowNum = sheet.rowCount + 1
    const article = `IMP-${String(i + 1).padStart(5, '0')}`
    sheet.addRow([article, `导入基准 ${i}`, null, 15.5, '30*20*10', 12, 0.5, `${article}-R`, '红', '#FF0000', null, 20, null, null])
    sheet.addImage(imageId, { tl: { col: 2.1, row: rowNum - 0.9 }, ext: { width: 48, height: 36 } })
  }
  const importBuffer = Buffer.from(await templateWb.xlsx.writeBuffer())

  const importParseStart = performance.now()
  const parsed = await comp.dataSourceManager.previewImport(importBuffer)
  const importParseMs = performance.now() - importParseStart
  assert.deepEqual(parsed.preview.issues, [], `import issues: ${JSON.stringify(parsed.preview.issues.slice(0, 3))}`)
  assert.ok(parsed.previewHandle)

  const importConfirmStart = performance.now()
  const importResult = await comp.dataSourceManager.confirmImport(parsed.inputs, parsed.baseline, parsed.previewHandle)
  const importConfirmMs = performance.now() - importConfirmStart
  assert.equal(importResult.goodsCount, config.importGoods)

  beginPhase('export-xlsx')
  const allGoods = await comp.dataSourceManager.list()
  const snapshot = allGoods.slice(0, config.exportGoods)
  const exportFields = ['articleNumber', 'name', 'imageUrl', 'unitPrice', 'stock', 'colorCount']
  const benchLocalLoader = async (url) => {
    if (!url || !url.startsWith('ims-image://local/')) return null
    return localClient.request('image.read', { fileName: url.slice('ims-image://local/'.length) })
  }
  const xlsxPrepareStart = performance.now()
  const xlsxPrepared = await transferModule.prepareExportDocument(
    { goodsIds: snapshot.map((g) => g.id), dimension: 'goods', format: 'xlsx', fields: exportFields },
    { goods: snapshot, loadImage: benchLocalLoader }
  )
  const xlsxPrepareMs = performance.now() - xlsxPrepareStart
  const xlsxWriteStart = performance.now()
  const xlsxBytes = await documentWorkbook(xlsxPrepared.document)
  await fsp.writeFile(path.join(directory, 'bench-export.xlsx'), xlsxBytes)
  const xlsxWriteMs = performance.now() - xlsxWriteStart

  beginPhase('export-pdf')
  const pdfSnapshot = allGoods.slice(0, config.pdfGoods)
  const pdfPrepareStart = performance.now()
  const pdfPrepared = await transferModule.prepareExportDocument(
    { goodsIds: pdfSnapshot.map((g) => g.id), dimension: 'goods', format: 'pdf', fields: exportFields },
    { goods: pdfSnapshot, loadImage: benchLocalLoader }
  )
  const pdfPrepareMs = performance.now() - pdfPrepareStart
  const pdfPrintStart = performance.now()
  const pdfBytes = await transferModule.printDocumentPdf(decoratePdfHtml(pdfPrepared.html, DEFAULT_PDF_OPTIONS, pdfExportTime()))
  await fsp.writeFile(path.join(directory, 'bench-export.pdf'), pdfBytes)
  const pdfPrintMs = performance.now() - pdfPrintStart

  recordPeak()
  const peaks = Object.fromEntries(Object.entries(peaksMb).map(([k, v]) => [k, Number(v.toFixed(1))]))
  const result = {
    generatedAt: new Date().toISOString(),
    mode: 'utility-process (Task 08 production bootstrapMainServices)',
    environment: {
      platform: `${os.platform()} ${os.release()} ${os.arch()}`,
      cpu: os.cpus()[0]?.model ?? 'unknown',
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node
    },
    dataset: {
      seededGoods: config.seedGoods, seededColors: config.seedGoods * 3,
      importGoodsWithImage: config.importGoods, exportGoods: config.exportGoods, pdfGoods: config.pdfGoods,
      ipcSamples: config.samples
    },
    metrics: {
      window: {
        createToLoadFileMs: Number((loadFinishedAt - windowStart).toFixed(1)),
        createToInteractiveMs: Number(windowInteractiveMs.toFixed(1)),
        navigationTimingMs: navTiming
      },
      idleMemory: {
        meanTotalRssMiB: Number(idleRssMb.toFixed(1)),
        maxSampledTotalRssMiB: Number((peaks.idle ?? idleRssMb).toFixed(1))
      },
      listLoadViaIpcMs: {
        min: Number(listStats[0].toFixed(2)), p50: percentile(listStats, 50),
        p95: percentile(listStats, 95), max: Number(listStats[listStats.length - 1].toFixed(2))
      },
      importWithImages: {
        parseAndInspectMs: Number(importParseMs.toFixed(1)), confirmWriteMs: Number(importConfirmMs.toFixed(1)),
        totalMs: Number((importParseMs + importConfirmMs).toFixed(1)), inputBytes: importBuffer.length
      },
      exportXlsxWithImages: {
        prepareWithThumbnailsMs: Number(xlsxPrepareMs.toFixed(1)), workbookAndWriteMs: Number(xlsxWriteMs.toFixed(1)),
        totalMs: Number((xlsxPrepareMs + xlsxWriteMs).toFixed(1)), outputBytes: xlsxBytes.length
      },
      exportPdfWithImages: {
        prepareWithThumbnailsMs: Number(pdfPrepareMs.toFixed(1)), printToPdfAndWriteMs: Number(pdfPrintMs.toFixed(1)),
        totalMs: Number((pdfPrepareMs + pdfPrintMs).toFixed(1)), outputBytes: pdfBytes.length
      },
      peakTotalRssByPhaseMiB: peaks
    }
  }

  clearInterval(sampler)
  window.destroy()
  await comp.closeAll()
  await server.close()

  const outPath = process.env.IMS_BENCH_OUT || path.join(os.tmpdir(), 'ims-local-process-perf.json')
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n')
  if (!config.keepDir) fs.rmSync(directory, { recursive: true, force: true })
  console.log('LP_BENCH_RESULT ' + JSON.stringify(result.metrics))
  process.exit(0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
