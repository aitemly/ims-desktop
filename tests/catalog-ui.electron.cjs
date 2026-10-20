// Run with `pnpm test:ui`. Uses an isolated database and the real preload/IPC bridge.
const assert = require('node:assert/strict')
const { mkdtempSync } = require('node:fs')
const { mkdtemp, writeFile, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { app, BrowserWindow, ipcMain, net, protocol } = require('electron')

protocol.registerSchemesAsPrivileged([{ scheme: 'ims-image', privileges: { standard: true, secure: true } }])
app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})

// Configure Chromium's storage before Electron emits ready or initializes sessions.
const directory = mkdtempSync(join(tmpdir(), 'ims-catalog-ui-'))
app.setPath('userData', directory)
app.setPath('sessionData', directory)
app.setPath('logs', directory)
app.setPath('crashDumps', directory)

let window
let server
let databaseModule
let artifacts
let failNextPage = false
let simulatedPageFailure
const expectedFailures = []
const requests = []
const handlers = new Map()
const results = []
const rendererErrors = []
const delay = (ms) => new Promise((done) => setTimeout(done, ms))

function evaluate(fn, ...args) {
  return window.webContents.executeJavaScript(`(${fn})(${args.map((arg) => JSON.stringify(arg)).join(',')})`)
}

async function waitFor(fn, label) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (await evaluate(fn)) return
    await delay(25)
  }
  throw new Error(`Timed out: ${label}`)
}

async function click(text) {
  await evaluate((text) => {
    const button = [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === text)
    if (!button || button.disabled) throw new Error(`Button unavailable: ${text}`)
    button.click()
  }, text)
}

async function search(keyword) {
  await evaluate((keyword) => {
    const input = document.querySelector('.search-input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, keyword)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }, keyword)
}

async function idle() {
  await waitFor(() => document.querySelector('.catalog-content')?.getAttribute('aria-busy') === 'false', 'catalog idle')
}

async function scrollToBottom() {
  await evaluate(() => {
    const content = document.querySelector('.catalog-content')
    content.scrollTop = content.scrollHeight
  })
}

async function screenshot(name) {
  await evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  const capture = await window.webContents.capturePage()
  await writeFile(join(artifacts, `${name}.png`), capture.toPNG())
}

async function check(name, run) {
  await run()
  results.push(name)
  console.log(`PASS ${name}`)
}

async function geometry() {
  return evaluate(() => {
    const box = (selector) => {
      const { top, bottom, left, right, height, width } = document.querySelector(selector).getBoundingClientRect()
      return { top, bottom, left, right, height, width }
    }
    const content = document.querySelector('.catalog-content')
    return {
      footer: box('.catalog-footer'), content: box('.catalog-content'),
      header: document.querySelector('.goods-table') ? box('.goods-table > thead th') : null,
      scrollTop: content.scrollTop, scrollHeight: content.scrollHeight,
      viewport: { width: innerWidth, height: innerHeight },
      documentHeight: document.documentElement.scrollHeight,
      documentScroll: document.documentElement.scrollTop
    }
  })
}

async function main() {
  artifacts = await mkdtemp(join(tmpdir(), 'ims-catalog-screenshots-'))
  await app.whenReady()

  globalThis.__imsCatalogUiTest = {
    app, net, protocol,
    ipcMain: {
      handle(name, handler) {
        handlers.set(name, handler)
        ipcMain.handle(name, async (...args) => {
          if (name === 'goods:list-page') {
            const query = args[1]
            requests.push(query)
            // Keep requests in flight to exercise duplicate-load guards and stale responses.
            await delay(query.keyword === 'slow-no-match' ? 250 : 40)
            if (failNextPage && query.page > 1) {
              failNextPage = false
              simulatedPageFailure = new Error('Simulated page failure')
              throw simulatedPageFailure
            }
          }
          return handler(...args)
        })
      }
    }
  }
  const { createServer } = await import('vite')
  server = await createServer({
    root: resolve(__dirname, '..'), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'catalog-ui-electron', enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0catalog-ui-electron' : null },
      load(id) {
        if (id !== '\0catalog-ui-electron') return null
        return 'export const { app, ipcMain, net, protocol } = globalThis.__imsCatalogUiTest;'
      }
    }]
  })
  databaseModule = await server.ssrLoadModule('/src/main/database.ts')
  databaseModule.initializeDatabase()
  const goodsModule = await server.ssrLoadModule('/src/main/goods.ts')
  goodsModule.registerGoodsHandlers()

  for (let index = 1; index <= 101; index++) {
    const code = String(index).padStart(4, '0')
    const created = await handlers.get('goods:create')(null, {
      name: `测试货品 ${code}`, articleNumber: `UI-${code}`, image: { kind: 'keep' },
      unitPrice: 19.99, volume: 0.001234, weight: 0.125,
      colors: ['红色', '绿色', '蓝色'].map((colorName, color) => ({
        code: `COLOR-${code}-${color}`, colorName,
        colorHex: ['#FF0000', '#00FF00', '#0000FF'][color], stock: index + color
      }))
    })
    assert.equal(created.ok, true)
  }
  // Equal timestamps also verify the id tie-breaker used for paging.
  databaseModule.getDatabase().prepare('UPDATE goods SET updated_at = ?').run('2026-10-20T00:00:00.000Z')
  window = new BrowserWindow({
    width: 1000, height: 700, show: false, useContentSize: true,
    webPreferences: {
      preload: resolve(__dirname, '../out/preload/index.js'),
      partition: 'ims-catalog-ui',
      contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false
    }
  })
  window.webContents.on('console-message', (event) => {
    if (event.level === 'error' && !event.message.includes('Simulated page failure')) rendererErrors.push(event.message)
  })
  await window.loadFile(resolve(__dirname, '../out/renderer/index.html'))
  await idle()

  await check('list starts at 10 rows with full totals and first/last-page controls', async () => {
    assert.equal(await evaluate(() => document.querySelectorAll('.goods-table > tbody > tr').length), 10)
    assert.match(await evaluate(() => document.querySelector('.catalog-footer').textContent), /共 101 件货品.*第 1–10 件.*第 1 \/ 11 页/)
    assert.equal(await evaluate(() => document.querySelector('.page-button').disabled), true)
    const before = await geometry()
    assert.ok(before.content.height > 40)
    assert.ok(before.footer.bottom <= before.viewport.height)
    await screenshot('list-initial')
  })

  await check('only the data area scrolls; table header and pagination stay visible', async () => {
    const before = await geometry()
    await scrollToBottom()
    await delay(60)
    const after = await geometry()
    assert.ok(after.scrollTop > 0)
    assert.equal(after.documentScroll, 0)
    assert.ok(Math.abs(after.header.top - after.content.top) <= 1)
    assert.deepEqual(after.footer, before.footer)
    assert.ok(after.footer.bottom <= after.viewport.height)
    await screenshot('list-scrolled')
  })

  await check('next/previous pages replace rows and reset the data scroll position', async () => {
    await click('下一页')
    await idle()
    assert.match(await evaluate(() => document.querySelector('.pagination').textContent), /第 2 \/ 11 页/)
    assert.equal(await evaluate(() => document.querySelector('.cell-article').textContent), 'UI-0091')
    assert.equal((await geometry()).scrollTop, 0)
    await click('上一页')
    await idle()
    assert.equal(await evaluate(() => document.querySelector('.cell-article').textContent), 'UI-0101')
  })

  await check('page sizes 5, 20, 50 and 100 work, including the partial last page', async () => {
    for (const size of [5, 20, 50, 100]) {
      await evaluate((size) => {
        const select = document.querySelector('.page-size select')
        select.value = String(size)
        select.dispatchEvent(new Event('change', { bubbles: true }))
      }, size)
      await idle()
      assert.equal(await evaluate(() => document.querySelectorAll('.goods-table > tbody > tr').length), size)
    }
    await click('下一页')
    await idle()
    assert.equal(await evaluate(() => document.querySelectorAll('.goods-table > tbody > tr').length), 1)
    assert.equal(await evaluate(() => document.querySelectorAll('.page-button')[1].disabled), true)
  })

  await check('deleting the only row on the last page falls back to the previous page', async () => {
    await evaluate(() => {
      window.confirm = () => true
      document.querySelector('.goods-table .danger').click()
    })
    await waitFor(() => document.querySelector('.catalog-footer').textContent.includes('共 100 件货品'), 'delete refresh')
    await idle()
    assert.match(await evaluate(() => document.querySelector('.pagination').textContent), /第 1 \/ 1 页/)
    assert.equal(await evaluate(() => document.querySelectorAll('.goods-table > tbody > tr').length), 100)
  })

  await check('card view starts at 24 cards and loads the next batch once on scroll', async () => {
    await click('卡片')
    await idle()
    assert.equal(await evaluate(() => document.querySelectorAll('.goods-card').length), 24)
    await screenshot('cards-initial')
    const before = await geometry()
    const calls = requests.length
    await scrollToBottom()
    await scrollToBottom()
    await waitFor(() => document.querySelectorAll('.goods-card').length === 48, 'second card batch')
    assert.equal(requests.length - calls, 1)
    const after = await geometry()
    assert.ok(after.scrollTop > 0)
    assert.deepEqual(after.footer, before.footer)
    assert.equal(after.documentScroll, 0)
    await screenshot('cards-after-load')
  })

  await check('failed card requests preserve cards and retry the same page without duplicates', async () => {
    // Electron logs rejected invoke handlers before forwarding the error to the renderer.
    // Recognize only this exact injected Error instance while the failure test runs.
    const originalConsoleError = console.error
    console.error = (...args) => {
      if (args[0] === "Error occurred in handler for 'goods:list-page':" &&
          simulatedPageFailure && args[1] === simulatedPageFailure) {
        expectedFailures.push(simulatedPageFailure.message)
        console.log('INFO expected test failure: simulating one page error to verify retry')
        return
      }
      originalConsoleError.apply(console, args)
    }
    try {
      failNextPage = true
      await scrollToBottom()
      await waitFor(() => !![...document.querySelectorAll('button')].find((button) => button.textContent === '重新加载更多'), 'load-more failure')
      assert.equal(await evaluate(() => document.querySelectorAll('.goods-card').length), 48)
      await click('重新加载更多')
      await waitFor(() => document.querySelectorAll('.goods-card').length === 72, 'load-more retry')
      assert.deepEqual(requests.slice(-2).map((query) => query.page), [3, 3])
      assert.equal(await evaluate(() => new Set([...document.querySelectorAll('.goods-card h3')].map((node) => node.textContent)).size), 72)
      assert.deepEqual(expectedFailures, ['Simulated page failure'])
    } finally {
      console.error = originalConsoleError
    }
  })

  await check('card loading finishes at the final partial batch and stops requesting', async () => {
    await scrollToBottom()
    await waitFor(() => document.querySelectorAll('.goods-card').length === 96, 'fourth batch')
    await scrollToBottom()
    await waitFor(() => document.querySelectorAll('.goods-card').length === 100, 'last batch')
    assert.equal(await evaluate(() => document.querySelector('.grid-load-more').textContent), '已加载全部货品')
    const calls = requests.length
    await scrollToBottom()
    await delay(100)
    assert.equal(requests.length, calls)
  })

  await check('search covers unloaded goods and color codes; stale responses are ignored', async () => {
    await search('UI-0101')
    await idle()
    await search('')
    await idle()
    assert.equal(await evaluate(() => document.querySelectorAll('.goods-card').length), 24)
    assert.equal(await evaluate(() => [...document.querySelectorAll('.goods-card h3')].some((node) => node.textContent === 'UI-0042')), false)
    await search('slow-no-match')
    await delay(30)
    await search('COLOR-0042')
    await idle()
    await delay(300)
    assert.equal(await evaluate(() => document.querySelectorAll('.goods-card').length), 1)
    assert.equal(await evaluate(() => document.querySelector('.goods-card h3').textContent), 'UI-0042')
    assert.equal((await geometry()).scrollTop, 0)
    await search('missing-catalog-item')
    await idle()
    assert.match(await evaluate(() => document.querySelector('.empty-state').textContent), /没有找到匹配的货品/)
    await click('清除搜索')
    await idle()
    assert.equal(await evaluate(() => document.querySelectorAll('.goods-card').length), 24)
  })

  await check('switching views during a card request discards the old response', async () => {
    await scrollToBottom()
    await waitFor(() => !!document.querySelector('.grid-load-more .loading-spinner'), 'pending card request')
    await click('列表')
    await idle()
    await delay(100)
    assert.equal(await evaluate(() => document.querySelectorAll('.goods-table > tbody > tr').length), 100)
    assert.equal(await evaluate(() => document.querySelectorAll('.goods-card').length), 0)
  })

  await check('both views scroll within their data areas at desktop, narrow and short window sizes', async () => {
    for (const [width, height] of [[1440, 900], [800, 700], [390, 844], [390, 700], [390, 601], [360, 640], [390, 600], [1000, 480]]) {
      window.setContentSize(width, height)
      await delay(80)
      const layout = await geometry()
      assert.ok(layout.content.height > 40, `data area is too short at ${width}x${height}: ${JSON.stringify(layout)}`)
      assert.ok(layout.footer.bottom <= layout.viewport.height, `footer clipped at ${width}x${height}`)
      assert.ok(layout.footer.left >= 0 && layout.footer.right <= layout.viewport.width, `footer overflows at ${width}x${height}`)
      assert.ok(layout.documentHeight <= layout.viewport.height, `page scrolls at ${width}x${height}`)
      await screenshot(`list-${width}x${height}`)
      await click('卡片')
      await idle()
      const grid = await geometry()
      await scrollToBottom()
      await waitFor(() => document.querySelectorAll('.goods-card').length === 48, `card scroll at ${width}x${height}`)
      const scrolled = await geometry()
      assert.ok(scrolled.scrollTop > 0)
      assert.deepEqual(scrolled.footer, grid.footer)
      assert.ok(scrolled.content.height > 40)
      assert.ok(scrolled.footer.bottom <= scrolled.viewport.height)
      assert.equal(scrolled.documentScroll, 0)
      await screenshot(`cards-${width}x${height}`)
      await click('列表')
      await idle()
    }
  })

  assert.deepEqual(rendererErrors, [])
  console.log(`PASS ${results.length} UI scenarios; screenshots: ${artifacts}`)
  await writeFile(join(artifacts, 'results.json'), JSON.stringify({ results, requests, expectedFailures, rendererErrors }, null, 2))
}

main().then(async () => {
  window?.destroy()
  databaseModule?.closeDatabase()
  await server?.close()
  if (directory) await rm(directory, { recursive: true, force: true })
  app.exit(0)
}).catch(async (error) => {
  console.error(error)
  if (window && !window.isDestroyed()) {
    await screenshot('failure').catch(() => {})
    console.error(`Failure screenshots: ${artifacts}`)
    console.error(await geometry().catch(() => null))
    window.destroy()
  }
  databaseModule?.closeDatabase()
  await server?.close()
  if (directory) await rm(directory, { recursive: true, force: true })
  app.exit(1)
})
