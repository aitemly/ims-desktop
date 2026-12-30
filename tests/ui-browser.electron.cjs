// Run with `pnpm run test:ui:browser` (builds apps/ui first, then loads dist over loopback HTTP
// in an Electron window with NO preload and NO window.*Api globals to emulate a pure browser).
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

const distDir = path.resolve(__dirname, '../apps/ui/dist')
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-browser-ui-test-'))
app.setPath('userData', directory)
app.setPath('sessionData', directory)
app.setPath('logs', directory)
app.setPath('crashDumps', directory)
app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
}

let server
let baseUrl
let window
const rendererErrors = []
const results = []
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

function serveStatic() {
  return new Promise((resolveServer) => {
    server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url, 'http://127.0.0.1')
        let pathname = decodeURIComponent(url.pathname)
        if (pathname === '/' || !path.extname(pathname)) pathname = '/index.html'
        const filePath = path.resolve(distDir, `.${pathname}`)
        if (!filePath.startsWith(distDir + path.sep)) {
          res.writeHead(403).end()
          return
        }
        const data = await fsp.readFile(filePath)
        res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] || 'application/octet-stream' })
        res.end(data)
      } catch {
        res.writeHead(404).end()
      }
    })
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`
      resolveServer()
    })
  })
}

async function evaluate(fn, ...args) {
  const source = `(${fn.toString()})(...${JSON.stringify(args)})`
  const result = await window.webContents.executeJavaScript(`(async () => {
    try { return { value: await ${source} } } catch (error) { return { thrown: String(error && error.stack || error) } }
  })()`)
  if (result && typeof result === 'object' && 'thrown' in result) throw new Error(`Renderer threw: ${result.thrown}`)
  return result.value
}

async function waitFor(fn, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await evaluate(fn)) return
    await delay(30)
  }
  const bodyText = await evaluate(() => document.body.innerText.slice(0, 600))
  throw new Error(`Timed out waiting for: ${label}\nBody: ${bodyText}`)
}

async function click(text) {
  await evaluate((label) => {
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === label)
    if (!button || button.disabled) throw new Error(`Button unavailable: ${label}`)
    button.click()
  }, text)
  await delay(40)
}

async function setInput(selector, value) {
  await evaluate((sel, next) => {
    const input = document.querySelector(sel)
    if (!input) throw new Error(`Input not found: ${sel}`)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, next)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }, selector, value)
  await delay(20)
}

async function search(keyword) {
  await evaluate((text) => {
    const input = document.querySelector('.search-input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }, keyword)
  await delay(320)
  await idle()
}

async function idle() {
  await waitFor(() => document.querySelector('.catalog-content')?.getAttribute('aria-busy') === 'false', 'catalog idle')
}

async function openNewGoodsForm(articleNumber, goodsName) {
  await click('新增货品')
  await waitFor(() => !!document.querySelector('.goods-dialog[open]'), 'goods form open')
  await setInput('#goods-article-number', articleNumber)
  await setInput('#goods-name', goodsName)
  await click('添加颜色')
  await waitFor(() => !!document.querySelector('.color-editor-item'), 'color row added')
}

async function check(name, fn) {
  await fn()
  results.push(name)
  console.log(`PASS ${name}`)
}

async function main() {
  assert.ok(fs.existsSync(path.join(distDir, 'index.html')), 'apps/ui/dist built before browser test')
  await serveStatic()
  await app.whenReady()

  window = new BrowserWindow({
    width: 1280, height: 860, show: false,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false
      // 无 preload：这是纯浏览器运行环境，没有任何 Electron Bridge
    }
  })
  window.webContents.on('console-message', (event) => {
    if (event.level === 'error') rendererErrors.push(event.message)
  })

  await window.loadURL(`${baseUrl}/`)
  await idle()

  await check('browser runtime runs without any Electron preload bridge or credentials access', async () => {
    const globals = await evaluate(() => ({
      goods: typeof window.goodsApi,
      auth: typeof window.authApi,
      settings: typeof window.settingsApi,
      remote: typeof window.remoteApi,
      runtime: typeof window.runtime,
      requireFn: typeof window.require
    }))
    assert.deepEqual(globals, {
      goods: 'undefined', auth: 'undefined', settings: 'undefined', remote: 'undefined',
      runtime: 'undefined', requireFn: 'undefined'
    })
  })

  await check('catalog list renders seeded mock data and supports keyword query', async () => {
    const totalText = await evaluate(() => document.body.textContent)
    for (const code of ['MOCK-001', 'MOCK-002', 'MOCK-003', 'MOCK-004', 'MOCK-005', 'MOCK-006']) {
      assert.ok(totalText.includes(code), `expected seeded goods ${code} on first page`)
    }
    await search('MOCK-002')
    assert.equal(await evaluate(() => document.querySelectorAll('[data-goods-id]').length), 1)
    await search('')
    assert.equal(await evaluate(() => document.querySelectorAll('[data-goods-id]').length), 6)
  })

  await check('duplicate articleNumber failure keeps form draft, then user recovers and creates goods', async () => {
    await openNewGoodsForm('MOCK-001', '草稿名称保留测试')
    await setInput('.color-editor-item input[aria-label="库存"]', '7')
    await click('保存货品')
    await waitFor(() => document.querySelector('.goods-dialog .form-error[role="alert"]')?.textContent.includes('货号已存在'), 'duplicate article error shown')

    assert.equal(await evaluate(() => !!document.querySelector('.goods-dialog[open]')), true)
    assert.equal(await evaluate(() => document.querySelector('#goods-name').value), '草稿名称保留测试')
    assert.equal(await evaluate(() => document.querySelector('#goods-article-number').value), 'MOCK-001')
    assert.equal(await evaluate(() => document.querySelector('.color-editor-item input[aria-label="库存"]').value), '7')

    await setInput('#goods-article-number', 'BROWSER-NEW-01')
    await click('保存货品')
    await waitFor(() => !document.querySelector('.goods-dialog[open]'), 'goods form closed after successful save')
    await idle()
    await search('BROWSER-NEW-01')
    const rowText = await evaluate(() => document.querySelector('[data-goods-id]').textContent)
    assert.match(rowText, /BROWSER-NEW-01/)
    assert.match(rowText, /草稿名称保留测试/)
    assert.match(rowText, /7/)
  })

  await check('edit goods updates catalog list through injected goods client', async () => {
    await evaluate(() => {
      const btn = [...document.querySelectorAll('[data-goods-id] .col-actions button')].find((b) => b.textContent.trim() === '编辑')
      btn.click()
    })
    await waitFor(() => !!document.querySelector('.goods-dialog[open]'), 'edit form open')
    assert.equal(await evaluate(() => document.querySelector('#goods-name').value), '草稿名称保留测试')
    await setInput('#goods-name', '浏览器编辑后的名称')
    await click('保存货品')
    await waitFor(() => !document.querySelector('.goods-dialog[open]'), 'edit form saved')
    await idle()
    await search('BROWSER-NEW-01')
    assert.match(await evaluate(() => document.querySelector('[data-goods-id]').textContent), /浏览器编辑后的名称/)
  })

  await check('stock dialog updates stock through injected goods client and overview reflects change', async () => {
    await evaluate(() => {
      const btn = [...document.querySelectorAll('[data-goods-id] .col-actions button')].find((b) => b.textContent.trim() === '库存')
      btn.click()
    })
    await waitFor(() => !!document.querySelector('.stock-dialog[open]'), 'stock dialog open')
    assert.equal(await evaluate(() => document.querySelector('.stock-field input').value), '7')
    await setInput('.stock-field input', '21')
    await click('保存库存')
    await waitFor(() => !document.querySelector('.stock-dialog[open]'), 'stock saved')
    await idle()
    await search('BROWSER-NEW-01')
    assert.match(await evaluate(() => document.querySelector('[data-goods-id]').textContent), /21/)
  })

  const downloadedPaths = []
  window.webContents.session.on('will-download', (event, item) => {
    const savePath = path.join(directory, 'downloads', item.getFilename())
    fs.mkdirSync(path.dirname(savePath), { recursive: true })
    item.setSavePath(savePath)
    downloadedPaths.push(savePath)
  })

  await check('export dialog downloads mock CSV through browser file platform and selected adapter', async () => {
    await search('BROWSER-NEW-01')
    await click('批量导出')
    await waitFor(() => !!document.querySelector('.transfer-dialog[open]'), 'export dialog open')
    await click('预览导出数据')
    await waitFor(() => document.querySelector('iframe[title="导出数据预览"]')?.dataset.ready === 'true', 'export preview iframe ready')
    await evaluate(() => {
      const btn = [...document.querySelectorAll('.transfer-dialog button')].find((b) => b.textContent.trim().startsWith('确认导出'))
      btn.click()
    })
    await waitFor(() => !document.querySelector('.transfer-dialog[open]'), 'export completed and dialog closed')
    await waitFor(() => document.body.textContent.includes('已导出'), 'export toast shown')
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && (downloadedPaths.length === 0 || !fs.existsSync(downloadedPaths[0]))) await delay(50)
    assert.ok(downloadedPaths.length > 0 && fs.existsSync(downloadedPaths[0]), 'mock CSV file downloaded to disk')
    assert.ok(downloadedPaths[0].endsWith('.csv'), `mock export uses explicit .csv name, got ${downloadedPaths[0]}`)
    const csvContent = await fsp.readFile(downloadedPaths[0], 'utf8')
    assert.match(csvContent, /BROWSER-NEW-01/)
    assert.match(csvContent, /浏览器编辑后的名称/)
  })

  await check('import dialog picks real CSV via Chromium file chooser, previews and imports through mock adapter', async () => {
    const fixtureCsvPath = path.join(directory, 'browser-import-fixture.csv')
    await fsp.writeFile(fixtureCsvPath, [
      '货号,货品名称,颜色编码,颜色名称,颜色色值,颜色库存,货品单价（元）,颜色单价（元）',
      'BROWSER-IMPORT-01,浏览器导入测试包,BROWSER-IMPORT-01-R,红色,#C81020,11,33,33'
    ].join('\n'))

    const debuggerSession = window.webContents.debugger
    if (!debuggerSession.isAttached()) debuggerSession.attach('1.3')
    await debuggerSession.sendCommand('DOM.enable')
    // 阻止原生系统文件对话框（Electron 原生弹窗不走 CDP fileChooserOpened），改用磁盘真实文件注入 input
    await evaluate(() => {
      window.__originalInputClick = HTMLInputElement.prototype.click
      HTMLInputElement.prototype.click = function click() {
        if (this.type === 'file') return
        return window.__originalInputClick.call(this)
      }
    })

    try {
      await click('批量导入')
      await waitFor(() => !!document.querySelector('.transfer-dialog[open]'), 'import dialog open')
      await click('选择 Excel 文件')
      await waitFor(() => !!document.querySelector('body > input[type="file"]'), 'mock file input mounted')

      const root = await debuggerSession.sendCommand('DOM.getDocument', { depth: 1 })
      const nodes = await debuggerSession.sendCommand('DOM.querySelectorAll', {
        nodeId: root.root.nodeId, selector: 'body > input[type="file"]'
      })
      assert.ok(nodes.nodeIds.length > 0, 'CDP found hidden file input node')
      await debuggerSession.sendCommand('DOM.setFileInputFiles', {
        nodeId: nodes.nodeIds[nodes.nodeIds.length - 1], files: [fixtureCsvPath]
      })

      await waitFor(() => document.querySelectorAll('[data-import-action]').length >= 1, 'import preview rows rendered', 8000)
      assert.match(await evaluate(() => document.querySelector('.import-body').textContent), /BROWSER-IMPORT-01/)
      await evaluate(() => {
        const footer = document.querySelector('.transfer-dialog .dialog-footer')
        const btn = [...footer.querySelectorAll('button')].find((b) => b.textContent.trim().startsWith('确认导入'))
        btn.click()
      })
      await waitFor(() => !!document.querySelector('.confirm-dialog'), 'import confirm dialog')
      await evaluate(() => {
        const btn = [...document.querySelectorAll('.confirm-dialog button')].find((b) => b.textContent.trim() === '确认导入')
        btn.click()
      })
      await waitFor(() => !document.querySelector('.transfer-dialog[open]'), 'import finished and dialog closed')
      await idle()
      await search('BROWSER-IMPORT-01')
      assert.match(await evaluate(() => document.querySelector('[data-goods-id]').textContent), /BROWSER-IMPORT-01/)
    } finally {
      await evaluate(() => {
        if (window.__originalInputClick) {
          HTMLInputElement.prototype.click = window.__originalInputClick
          delete window.__originalInputClick
        }
      })
    }
  })

  await check('browser settings/about never fakes installable updates', async () => {
    await evaluate(() => document.querySelector('[aria-label="打开全局设置"]').click())
    await waitFor(() => !!document.querySelector('.settings-page'), 'settings open')
    await evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '版本与更新')
      if (btn) btn.click()
    })
    await waitFor(() => document.querySelector('.settings-page')?.textContent.includes('当前为浏览器模拟环境，不支持桌面自动更新'), 'unsupported update reason rendered')
    assert.equal(await evaluate(() => !!document.querySelector('#settings-auto-check-toggle')), false)
    assert.equal(await evaluate(() => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '下载更新' || b.textContent.trim() === '立即安装')), false)
    await evaluate(() => document.querySelector('[aria-label="关闭设置"]').click())
    await waitFor(() => !document.querySelector('.settings-page'), 'settings closed')
  })

  await check('no-service remote-unavailable page isolates local goods and recovers via subscription-driven switch', async () => {
    const second = new BrowserWindow({
      width: 1100, height: 780, show: false,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false }
    })
    const previous = window
    window = second
    try {
      await window.loadURL(`${baseUrl}/?scenario=remote-unavailable`)
      await waitFor(() => !!document.querySelector('.remote-workspace-page'), 'remote unavailable gate page rendered')
      assert.equal(await evaluate(() => !!document.querySelector('.catalog-content')), false)
      assert.match(await evaluate(() => document.querySelector('.remote-workspace-page').textContent), /当前不会显示本地数据，也不会自动切换数据源/)
      assert.equal(await evaluate(() => document.body.textContent.includes('MOCK-001')), false)

      await click('切换到本地数据')
      await waitFor(() => !!document.querySelector('.catalog-content'), 'switched back to local via pushed dataSource state')
      await idle()
      assert.match(await evaluate(() => document.body.textContent), /MOCK-001/)
    } finally {
      second.destroy()
      window = previous
    }
  })

  await check('explicit unselected state shows neutral label, no local query and enters via explicit choice', async () => {
    const unselectedWin = new BrowserWindow({
      width: 1200, height: 820, show: false,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false }
    })
    const previous = window
    window = unselectedWin
    unselectedWin.webContents.on('console-message', (event) => {
      if (event.level === 'error') rendererErrors.push(event.message)
    })
    try {
      await window.loadURL(`${baseUrl}/?scenario=unselected`)
      await waitFor(() => document.querySelector('#datasource-gate-title')?.textContent === '尚未选择数据源', 'unselected gate card rendered')
      await waitFor(() => document.querySelector('.data-source-current')?.textContent.includes('未选择数据源'), 'switcher shows unselected label')
      assert.equal(await evaluate(() => !!document.querySelector('.catalog-content')), false)
      assert.equal(await evaluate(() => document.querySelectorAll('[data-goods-id]').length), 0)

      await click('使用本地数据')
      await idle()
      await waitFor(() => !!document.querySelector('.catalog-content'), 'local workspace mounted after explicit choice')
      await waitFor(() => document.querySelector('.data-source-current')?.textContent.includes('本地数据'), 'switcher updated via subscription')
      assert.ok(await evaluate(() => document.body.textContent.includes('MOCK-001')))
    } finally {
      unselectedWin.destroy()
      window = previous
    }
  })

  await check('no-backend package shows config entry and global settings without any business query', async () => {
    const noBackendWin = new BrowserWindow({
      width: 1200, height: 820, show: false,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false }
    })
    const previous = window
    window = noBackendWin
    noBackendWin.webContents.on('console-message', (event) => {
      if (event.level === 'error') rendererErrors.push(event.message)
    })
    try {
      await window.loadURL(`${baseUrl}/?scenario=no-service`)
      await waitFor(() => document.querySelector('#datasource-gate-title')?.textContent === '尚未配置可用的数据源', 'no-backend gate card rendered')
      assert.equal(await evaluate(() => !!document.querySelector('.catalog-content')), false)
      assert.equal(await evaluate(() => document.body.textContent.includes('MOCK-001')), false)
      await click('全局设置')
      await waitFor(() => !!document.querySelector('.settings-page'), 'settings opens from no-backend page')
      await evaluate(() => document.querySelector('[aria-label="关闭设置"]').click())
      await waitFor(() => !document.querySelector('.settings-page'), 'settings closed')
    } finally {
      noBackendWin.destroy()
      window = previous
    }
  })

  await check('remote active source restricts undo and import in UI while local source restores them', async () => {
    const dualWin = new BrowserWindow({
      width: 1200, height: 820, show: false,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false }
    })
    const previous = window
    window = dualWin
    dualWin.webContents.on('console-message', (event) => {
      if (event.level === 'error') rendererErrors.push(event.message)
    })
    try {
      await window.loadURL(`${baseUrl}/?scenario=remote-workspace`)
      await idle()
      await waitFor(() => document.querySelector('.data-source-current')?.textContent.includes('远端数据'), 'switcher shows remote active')
      assert.equal(await evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '批量导入')?.disabled), true, 'remote Excel import disabled in UI')

      await evaluate(() => {
        const row = document.querySelector('[data-goods-id]')
        ;[...row.querySelectorAll('button')].find((b) => b.textContent.trim() === '删除').click()
      })
      await waitFor(() => !!document.querySelector('.confirm-dialog'), 'delete confirm open')
      await evaluate(() => {
        const buttons = [...document.querySelectorAll('.confirm-dialog button')].filter((b) => b.textContent.trim() === '删除')
        buttons.at(-1).click()
      })
      await waitFor(() => !!document.querySelector('.toast'), 'delete toast shown')
      assert.equal(await evaluate(() => document.querySelector('.toast').textContent.includes('撤销')), false, 'no undo action offered for remote source')

      await evaluate(() => {
        const btn = [...document.querySelectorAll('.data-source-option')].find((b) => b.textContent.trim() === '本地')
        btn.click()
      })
      await waitFor(() => document.querySelector('.data-source-current')?.textContent.includes('本地数据'), 'switched back to local via switcher')
      await idle()
      assert.equal(await evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '批量导入')?.disabled), false, 'local Excel import re-enabled')
    } finally {
      dualWin.destroy()
      window = previous
    }
  })

  assert.deepEqual(rendererErrors, [], `unexpected browser console errors:\n${rendererErrors.join('\n')}`)
  console.log(`PASS ${results.length} browser UI scenarios (no preload, standalone dist build)`)
  fs.writeFileSync(path.join(os.tmpdir(), 'ims-browser-ui-test-results.json'), JSON.stringify({ passed: results.length, results }, null, 2))
  window.destroy()
  server.close()
  fs.rmSync(directory, { recursive: true, force: true })
  app.exit(0)
}

main().catch((error) => {
  console.error(error)
  try { if (server) server.close() } catch { /* ignore */ }
  process.exit(1)
})
