// Run with `pnpm test:ui`. Uses an isolated database and the real preload/IPC bridge.
const assert = require('node:assert/strict')
const { randomFillSync } = require('node:crypto')
const { mkdtempSync } = require('node:fs')
const { access, mkdtemp, readFile, readdir, writeFile, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { fileURLToPath } = require('node:url')
const { app, BrowserWindow, ipcMain, net, protocol, nativeImage, nativeTheme, session } = require('electron')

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
let auxiliaryWindow
let server
let appStorage
let databaseModule
let artifacts
let failNextPage = false
let pageDelay = 40
let simulatedPageFailure
let loginDelay = 0
let loginCalls = 0
let failNextLogin = false
let failNextSession = false
let injectedCredentialError = null
const expectedFailures = []
const requests = []
const handlers = new Map()
const results = []
const rendererErrors = []
let savePath = null
let openPath = null
let saveDialogCalls = 0
let authenticatedEvent
const UI_PASSWORD = 'ui-test-password-2026'
const delay = (ms) => new Promise((done) => setTimeout(done, ms))

function createAuthenticatedEvent() {
  const sender = {
    id: 10001,
    send() {},
    isDestroyed() { return false },
    once() { return sender },
    removeListener() { return sender }
  }
  return { sender }
}

async function loginWithPassword(password) {
  await setInput('input[name="password"]', password)
  await click('登录')
}

function evaluateOn(target, fn, ...args) {
  const call = `(${fn})(${args.map((arg) => JSON.stringify(arg)).join(',')})`
  return target.webContents.executeJavaScript(`(async () => { try { return { value: await ${call} } } catch (error) { return { thrown: String(error && error.stack || error) } } })()`)
    .then((result) => {
      if (result && typeof result === 'object' && 'thrown' in result) throw new Error(`Renderer threw: ${result.thrown}`)
      return result.value
    })
}

function evaluate(fn, ...args) {
  return evaluateOn(window, fn, ...args)
}

async function waitForOn(target, fn, label) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (await evaluateOn(target, fn)) return
    await delay(25)
  }
  throw new Error(`Timed out: ${label}`)
}

async function waitFor(fn, label) {
  return waitForOn(window, fn, label)
}

async function click(text) {
  await evaluate((text) => {
    const button = [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === text)
    if (!button || button.disabled) throw new Error(`Button unavailable: ${text}`)
    button.click()
  }, text)
}

async function restoreAutomaticColor({ confirm = true } = {}) {
  await evaluate(() => {
    const button = document.querySelector('.color-auto-reset')
    if (!button || button.disabled) throw new Error('Automatic color reset unavailable')
    button.click()
  })
  if (confirm) {
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'restore confirmation dialog')
    await evaluate(() => { document.querySelector('.confirm-dialog .dialog-footer .button.primary').click() })
    await waitFor(() => !document.querySelector('.confirm-dialog'), 'restore confirmation closed')
  }
}

async function search(keyword) {
  await evaluate((keyword) => {
    const input = document.querySelector('.search-input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, keyword)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }, keyword)
}

async function setInput(selector, value) {
  await evaluate((selector, value) => {
    const input = document.querySelector(selector)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }, selector, value)
}

async function uploadColorImage(center, { paste = false, transparent = false } = {}) {
  await evaluate(async (center, paste, transparent) => {
    const canvas = document.createElement('canvas')
    canvas.width = 120; canvas.height = 80
    const context = canvas.getContext('2d')
    context.fillStyle = '#FFFFFF'; context.fillRect(0, 0, 120, 80)
    if (transparent) context.clearRect(30, 20, 60, 40)
    else {
      context.fillStyle = center; context.fillRect(30, 20, 60, 40)
      context.fillStyle = '#00FF00'; context.fillRect(75, 20, 15, 40)
    }
    const blob = await new Promise((done) => canvas.toBlob(done, 'image/png'))
    const file = new File([blob], 'center.png', { type: 'image/png' })
    const transfer = new DataTransfer()
    transfer.items.add(file)
    const item = document.querySelector('.color-editor-item')
    if (paste) item.querySelector('[aria-label="颜色名称"]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true }))
    else {
      const input = item.querySelector('input[type="file"]')
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    }
  }, center, paste, transparent)
}

async function newColorForm(articleNumber) {
  await click('新增货品')
  await waitFor(() => !!document.querySelector('.goods-dialog[open]'), 'goods form open')
  await setInput('input[placeholder="例如：BG-2026-001"]', articleNumber)
  await click('添加颜色')
  await waitFor(() => !!document.querySelector('.color-editor-item'), 'new color added')
}

async function openCartonOptions() {
  await evaluate(() => {
    const input = document.querySelector('[aria-label="货品箱规"]')
    input.scrollIntoView({ block: 'center' })
    if (input.getAttribute('aria-expanded') !== 'true') document.querySelector('[aria-label="选择已有箱规"]').click()
  })
  await waitFor(() => !!document.querySelector('[role="listbox"][aria-label="已有箱规"]'), 'carton options open')
}

async function idle() {
  await waitFor(() => document.querySelector('.catalog-content')?.getAttribute('aria-busy') === 'false', 'catalog idle')
}

async function rowPoint(index) {
  const point = await evaluate((index) => {
    const row = document.querySelectorAll('[data-goods-id]')[index]
    const content = document.querySelector('.catalog-content')
    const bounds = content.getBoundingClientRect()
    const initial = row.getBoundingClientRect()
    const header = document.querySelector('.goods-table > thead th').getBoundingClientRect()
    if (initial.bottom > bounds.bottom) content.scrollTop += initial.bottom - bounds.bottom + 4
    if (initial.top < header.bottom) content.scrollTop -= header.bottom - initial.top + 4
    const box = row.querySelector('.cell-article').getBoundingClientRect()
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }
  }, index)
  await delay(40)
  return point
}

async function mouse(type, point, button = 'left', modifiers = []) {
  window.webContents.sendInputEvent({ type, ...point, button, clickCount: 1, modifiers })
  await delay(40)
}

async function shortcut(keyCode, modifiers = ['meta']) {
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
  window.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  await delay(40)
}

async function realTab() {
  const debuggerSession = window.webContents.debugger
  if (!debuggerSession.isAttached()) debuggerSession.attach('1.3')
  const definition = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 48 }
  await debuggerSession.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', ...definition })
  await debuggerSession.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...definition })
  await delay(40)
}

async function selectedCount() {
  return evaluate(() => document.querySelectorAll('[data-goods-id][aria-selected="true"]').length)
}

async function contextMenu(index) {
  const point = await rowPoint(index)
  await mouse('mouseDown', point, 'right')
  await mouse('mouseUp', point, 'right')
  await waitFor(() => !!document.querySelector('[role="menu"]'), 'goods context menu')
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

async function waitForExportPreview() {
  await waitFor(() => document.querySelector('iframe')?.dataset.ready === 'true', 'preview iframe loaded')
  await delay(200)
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
      selection: document.querySelector('.goods-selection-status') ? box('.goods-selection-status') : null,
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

  const safeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libpassword',
    encryptString: (value) => Buffer.concat([Buffer.from('IMS-UI'), Buffer.from(value).map((byte) => byte ^ 0x5a)]),
    decryptString: (value) => {
      if (!value.subarray(0, 6).equals(Buffer.from('IMS-UI'))) throw new Error('not encrypted')
      return Buffer.from(value.subarray(6)).map((byte) => byte ^ 0x5a).toString('utf8')
    }
  }
  globalThis.__imsCatalogUiTest = {
    app, net, BrowserWindow, nativeImage, safeStorage,
    protocol: {
      handle(scheme, handler) {
        protocol.handle(scheme, handler)
        session.fromPartition('ims-catalog-ui').protocol.handle(scheme, handler)
      }
    },
    dialog: {
      async showSaveDialog() { saveDialogCalls++; return { canceled: !savePath, filePath: savePath } },
      async showOpenDialog() { return { canceled: !openPath, filePaths: openPath ? [openPath] : [] } }
    },
    ipcMain: {
      handle(name, handler) {
        handlers.set(name, handler)
        ipcMain.handle(name, async (...args) => {
          if (name === 'auth:get-state' && failNextSession) {
            failNextSession = false
            throw new Error('Simulated session query failure')
          }
          if (name === 'auth:login') {
            loginCalls += 1
            await delay(loginDelay)
            if (failNextLogin) {
              failNextLogin = false
              throw new Error('Simulated login transport failure')
            }
          }
          if (name === 'auth:set-credentials' && injectedCredentialError) {
            const error = injectedCredentialError
            injectedCredentialError = null
            return { ok: false, error }
          }
          if (name === 'goods:list-page') {
            const query = args[1]
            requests.push(query)
            // Keep requests in flight to exercise duplicate-load guards and stale responses.
            await delay(query.keyword === 'slow-no-match' ? 250 : pageDelay)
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
        return 'export const { app, ipcMain, net, protocol, BrowserWindow, nativeImage, dialog, safeStorage } = globalThis.__imsCatalogUiTest;'
      }
    }]
  })
  databaseModule = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  databaseModule.initializeDatabase()
  const { bootstrapApplicationStorage } = await server.ssrLoadModule('/src/main/app-storage/bootstrap.ts')
  appStorage = bootstrapApplicationStorage({ userDataDir: directory })
  const authModule = await server.ssrLoadModule('/src/main/auth.ts')
  const authService = new authModule.AuthService(appStorage.database)
  authModule.registerAuthHandlers(authService)
  const settingsModule = await server.ssrLoadModule('/src/main/settings/index.ts')
  settingsModule.registerSettingsHandlers(new settingsModule.SettingsService(appStorage.database, authService))
  const goodsModule = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  const { DataSourceManager } = await server.ssrLoadModule('/packages/adapter/src/router.ts')
  const { createAppMetadataDataSourcePersistence } = await server.ssrLoadModule('/src/main/data-source/store.ts')
  const { registerDataSourceHandlers, createWindowPrecheckBroker } = await server.ssrLoadModule('/src/main/data-source/ipc.ts')
  // 与生产一致：只注入本地数据访问
  const transferModule = (Object.assign({}, await server.ssrLoadModule('/src/main/goods-transfer.ts'), await server.ssrLoadModule('/tests/helpers/in-process-local.ts')))
  const dataSourceManager = await DataSourceManager.create({
    backends: { local: goodsModule.createLocalGoodsDataAccess() },
    transfer: { local: transferModule.createLocalGoodsImportTransfer() },
    persistence: createAppMetadataDataSourcePersistence(appStorage.database)
  })
  goodsModule.registerGoodsHandlers(dataSourceManager)
  registerDataSourceHandlers(dataSourceManager)
  const { createRemoteConnectionConfigStore } = await server.ssrLoadModule('/src/main/remote/config-store.ts')
  const { createElectronRemoteSessionStore } = await server.ssrLoadModule('/src/main/remote/electron-session-store.ts')
  const { RemoteConnectionService } = await server.ssrLoadModule('/src/main/remote/service.ts')
  const { registerRemoteHandlers } = await server.ssrLoadModule('/src/main/remote/ipc.ts')
  const remoteService = new RemoteConnectionService({
    config: createRemoteConnectionConfigStore(appStorage.database),
    sessions: createElectronRemoteSessionStore()
  })
  registerRemoteHandlers(remoteService)
  const { registerMigrationHandlers } = await server.ssrLoadModule('/src/main/ipc/migration.ts')
  const { MigrationService } = await server.ssrLoadModule('/src/main/migration/service.ts')
  const migrationService = new MigrationService({
    local: databaseModule.getDefaultLocalService().migration,
    getActiveSource: () => dataSourceManager.getState().active,
    getRemoteClient: async () => null,
    getTargetKey: () => null
  })
  registerMigrationHandlers(migrationService)
  // 本测试不覆盖自动更新；注册确定的 unsupported 桩，避免窗口挂载 UpdateProvider 时产生未预期 console.error。
  // 最终 rendererErrors 严格为空断言保持不变。
  ipcMain.handle('update:get-state', () => ({
    ok: true,
    value: {
      currentVersion: '0.0.0-test', status: 'idle', supported: true, unsupportedReason: null,
      availableVersion: null, releaseNotes: null, releaseUrl: null, progress: null, error: null,
      lastFailedAction: null, lastCheckTrigger: null, lastCheckedAt: null
    }
  }))
  void remoteService.start()
  const explicitLocalImageLoader = async (url) => {
    if (!url || !url.startsWith('ims-image://local/')) return null
    const fileName = new URL(url).pathname.slice(1)
    const bytes = await readFile(join(directory, 'goods-images', fileName)).catch(() => null)
    return bytes ? { bytes, contentType: 'image/png' } : null
  }
  transferModule.registerGoodsTransferHandlers({ manager: dataSourceManager, loadImage: explicitLocalImageLoader, importTemplate: transferModule.importTemplateWorkbook })
  const imageModule = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
  imageModule.handleGoodsImageProtocol()
  const sampleImage = nativeImage.createFromBitmap(Buffer.from([0, 0, 255, 255]), { width: 1, height: 1 }).toPNG()
  assert.equal(nativeImage.createFromBuffer(sampleImage).isEmpty(), false)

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
  failNextSession = true
  await window.loadFile(resolve(__dirname, '../out/renderer/index.html'))
  await check('session query failure stays locked and offers a working retry', async () => {
    await waitFor(() => document.body.textContent.includes('无法确认登录状态'), 'session query failure')
    assert.equal(await evaluate(() => !!document.querySelector('.catalog, .goods-table')), false)
    assert.equal(requests.length, 0)
    await click('重新检查')
  })
  await waitFor(() => !!document.querySelector('.catalog-content'), 'passwordless workspace')
  await idle()

  await check('a fresh install enters the workspace without login or a login request', async () => {
    assert.equal(await evaluate(() => !!document.querySelector('input[name="password"]')), false)
    assert.equal(await evaluate(() => !!document.querySelector('.catalog, .goods-table')), true)
    assert.equal(loginCalls, 0)
    await screenshot('passwordless-initial')
  })

  await check('enabling credentials through the real bridge requires login in a new window', async () => {
    const enabled = await evaluate((password) => window.authApi.setCredentials({
      username: 'admin', password, confirmPassword: password, enableLogin: true
    }), UI_PASSWORD)
    assert.equal(enabled.ok, true)
    assert.deepEqual(enabled.value.auth, { loginEnabled: true, username: 'admin', signedIn: true })

    const requestCount = requests.length
    const previousWindow = window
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
    previousWindow.destroy()
    await waitFor(() => !!document.querySelector('input[name="password"]'), 'login page in new window')
    assert.equal(await evaluate(() => document.querySelector('input[name="username"]').value), 'admin')
    assert.equal(await evaluate(() => document.querySelector('input[name="password"]').value), '')
    assert.equal(await evaluate(() => !!document.querySelector('.catalog, .goods-table')), false)
    assert.equal(requests.length, requestCount)
    await screenshot('login-after-enabling')
  })

  await check('login disables duplicate submits and reports transport failures without exposing details', async () => {
    loginDelay = 150
    failNextLogin = true
    try {
      await loginWithPassword('not-the-password')
      await waitFor(() => document.querySelector('.auth-submit')?.getAttribute('aria-busy') === 'true', 'login pending state')
      assert.equal(await evaluate(() => document.querySelector('.auth-submit').disabled), true)
      assert.equal(await evaluate(() => document.querySelector('input[name="password"]').disabled), false, 'inputs stay enabled during pending to preserve focus')
      await waitFor(() => document.querySelector('.auth-error')?.textContent.includes('登录失败，请检查应用状态后重试'), 'login transport failure')
      assert.equal(await evaluate(() => document.querySelector('input[name="password"]').value), '')
      assert.doesNotMatch(await evaluate(() => document.querySelector('.auth-error').textContent), /Simulated|transport|Error/)
    } finally {
      loginDelay = 0
      failNextLogin = false
    }
  })

  await check('invalid credentials stay on login and valid credentials enter the workspace directly', async () => {
    await loginWithPassword('incorrect-password')
    await waitFor(() => document.querySelector('.auth-error')?.textContent.includes('用户名或密码错误'), 'invalid credentials feedback')
    assert.equal(await evaluate(() => document.querySelector('input[name="username"]').value), 'admin')
    assert.equal(await evaluate(() => document.querySelector('input[name="password"]').value), '')
    await loginWithPassword(UI_PASSWORD)
    await waitFor(() => !!document.querySelector('.catalog-content'), 'catalog after login')
    await idle()
  })

  await check('settings is the last topbar action after logout when signed in', async () => {
    const actions = await evaluate(() => [...document.querySelector('.topbar-actions').children]
      .map((element) => element.getAttribute('aria-label') ?? element.textContent.trim()))
    assert.deepEqual(actions.slice(-2), ['退出登录', '打开全局设置'])
  })

  await check('logout, invalid-password rejection, login and session invalidation follow auth state', async () => {
    await click('退出登录')
    await waitFor(() => !!document.querySelector('input[name="password"]'), 'login after logout')
    await loginWithPassword('incorrect-password')
    await waitFor(() => document.querySelector('.auth-error')?.textContent.includes('用户名或密码错误'), 'invalid password rejected')
    await loginWithPassword(UI_PASSWORD)
    await waitFor(() => !!document.querySelector('.catalog-content'), 'catalog after renewed login')
    await idle()
    await handlers.get('auth:logout')({ sender: window.webContents })
    await waitFor(() => document.querySelector('.auth-error')?.textContent.includes('登录状态已失效'), 'session invalidation feedback')
    assert.equal(await evaluate(() => !!document.querySelector('.catalog')), false)
    await loginWithPassword(UI_PASSWORD)
    await waitFor(() => !!document.querySelector('.catalog-content'), 'catalog after session renewal')
    await idle()
  })

  await check('disabling login requires the current password, supports cancel and deletes credentials', async () => {
    const before = appStorage.database.prepare('SELECT * FROM auth_user').get()
    await evaluate(() => document.querySelector('[aria-label="打开全局设置"]').click())
    await waitFor(() => document.querySelector('.settings-page'), 'settings drawer for disabling')
    const switchSelector = '[role="switch"]#settings-login-toggle'
    await evaluate((selector) => document.querySelector(selector).click(), switchSelector)
    await waitFor(() => !!document.querySelector('.settings-confirm input[name="currentPassword"]'), 'disable password confirmation')

    await click('取消')
    assert.equal(await evaluate(() => !!document.querySelector('.settings-confirm')), false)
    assert.equal(await evaluate((selector) => document.querySelector(selector).getAttribute('aria-checked'), switchSelector), 'true')
    assert.deepEqual(appStorage.database.prepare('SELECT * FROM auth_user').get(), before)

    await evaluate((selector) => document.querySelector(selector).click(), switchSelector)
    await setInput('.settings-confirm input[name="currentPassword"]', 'not-the-password')
    await click('确认关闭')
    await waitFor(() => document.querySelector('.settings-confirm')?.textContent.includes('当前密码错误'), 'wrong disable password feedback')
    assert.equal(await evaluate((selector) => document.querySelector(selector).getAttribute('aria-checked'), switchSelector), 'true')
    assert.deepEqual(appStorage.database.prepare('SELECT * FROM auth_user').get(), before)

    await setInput('.settings-confirm input[name="currentPassword"]', UI_PASSWORD)
    await click('确认关闭')
    await waitFor(() => document.querySelector('[role="switch"]#settings-login-toggle')?.getAttribute('aria-checked') === 'false', 'login disabled')
    await waitFor(() => !document.querySelector('.topbar-logout'), 'logout hidden after disabling')
    assert.equal(await evaluate(() => !!document.querySelector('.catalog-content')), true)
    assert.equal(await evaluate(() => !!document.querySelector('.settings-account')), false)
    assert.equal(appStorage.database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count, 0)
    assert.deepEqual(await evaluate(() => window.authApi.getState()), { loginEnabled: false })
    await evaluate(() => document.querySelector('[aria-label="关闭设置"]').click())
  })

  // 后续目录回归保持默认免登录；这个独立调用方也应无需会话即可使用业务通道。
  authenticatedEvent = createAuthenticatedEvent()
  assert.deepEqual(await handlers.get('auth:get-state')(authenticatedEvent), { loginEnabled: false })
  for (let index = 1; index <= 101; index++) {
    const code = String(index).padStart(4, '0')
    const created = await handlers.get('goods:create')(authenticatedEvent, {
      name: `测试货品 ${code}`, articleNumber: `UI-${code}`,
      image: index === 42 ? { kind: 'replace', extension: 'png', data: new Uint8Array(sampleImage) } : { kind: 'keep' },
      unitPrice: 19.99, cartonSize: '0.1*0.1*0.12', volume: 0.0012, weight: 0.125,
      colors: ['红色', '绿色', '蓝色'].map((colorName, color) => ({
        code: `COLOR-${code}-${color}`, colorName,
        colorHex: ['#FF0000', '#00FF00', '#0000FF'][color], stock: index + color,
        image: index === 42 ? { kind: 'replace', extension: 'png', data: new Uint8Array(sampleImage) } : { kind: 'keep' }
      }))
    })
    assert.equal(created.ok, true)
  }
  // Equal timestamps also verify the id tie-breaker used for paging.
  databaseModule.getDatabase().prepare('UPDATE goods SET updated_at = ?').run('2026-10-20T00:00:00.000Z')
  const reloaded = new Promise((done) => window.webContents.once('did-finish-load', done))
  window.webContents.reload()
  await reloaded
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

  await check('hex-only import updates automatic names and stale stock undo preserves imported stock through real IPC', async () => {
    const ExcelJS = require('exceljs')
    const created = await handlers.get('goods:create')(authenticatedEvent, {
      articleNumber: 'REVIEW-FIX-UI', name: '撤销与自动名称回归', image: { kind: 'keep' },
      unitPrice: 1, cartonSize: '', capacity: 0, weight: 0,
      colors: [
        { code: 'REVIEW-AUTO', colorName: '红色', colorNameSource: 'auto', colorHex: '#FF0000', stock: 10 },
        { code: 'REVIEW-MANUAL', colorName: '客户指定', colorNameSource: 'input', colorHex: '#FF0000', stock: 4 }
      ]
    })
    assert.equal(created.ok, true)
    try {
      await search('REVIEW-FIX-UI')
      await idle()
      await evaluate(() => [...document.querySelectorAll('[data-goods-id] .col-actions button')].find((button) => button.textContent.trim() === '库存').click())
      await waitFor(() => !!document.querySelector('.stock-dialog[open]'), 'stock dialog opened')
      await setInput('.stock-field input', '20')
      await click('保存库存')
      await waitFor(() => !document.querySelector('.stock-dialog'), 'stock update saved')
      await idle()
      const workbook = new ExcelJS.Workbook()
      const sheet = workbook.addWorksheet('货品数据')
      sheet.addRow(['货号', '颜色编码', '颜色色值', '颜色库存'])
      sheet.addRow(['REVIEW-FIX-UI', 'REVIEW-AUTO', '#0000FF', 30])
      sheet.addRow(['REVIEW-FIX-UI', 'REVIEW-MANUAL', '#0000FF', 4])
      openPath = join(artifacts, 'review-hex-stock.xlsx')
      await workbook.xlsx.writeFile(openPath)
      await click('批量导入')
      await click('选择 Excel 文件')
      await waitFor(() => document.querySelectorAll('[data-import-action]').length === 2, 'hex-only import preview')
      assert.match(await evaluate(() => document.querySelector('[data-import-action]').textContent), /红色.*蓝色/)
      await click('确认导入 1 件货品')
      await waitFor(() => !!document.querySelector('.confirm-dialog'), 'import confirmation dialog')
      await click('确认导入')
      await waitFor(() => !document.querySelector('.transfer-dialog'), 'hex-only import saved')
      await idle()
      const imported = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.id === created.goods.id)
      assert.equal(imported.colors[0].id, created.goods.colors[0].id)
      assert.equal(imported.colors[0].colorName, '蓝色')
      assert.equal(imported.colors[0].colorNameSource, 'auto')
      assert.equal(imported.colors[1].colorName, '客户指定')
      assert.equal(imported.colors[1].colorNameSource, 'input')
      await evaluate(() => document.querySelector('.catalog-content').focus())
      await shortcut('Z')
      await waitFor(() => document.querySelector('.toast')?.textContent.includes('库存已发生变化'), 'stale undo rejected')
      assert.deepEqual((await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.id === created.goods.id), imported)
      await screenshot('hex-import-stale-undo')
    } finally {
      openPath = null
      await handlers.get('goods:remove')(authenticatedEvent, created.goods.id)
      await search('')
      await idle()
    }
  })

  await check('sorting retains the header, horizontal scroll and focus while clearing page selection', async () => {
    await click('下一页')
    await idle()
    await evaluate(() => document.querySelector('.catalog-content').focus())
    await shortcut('A')
    assert.equal(await selectedCount(), 10)
    await contextMenu(0)
    const left = await evaluate(() => {
      const content = document.querySelector('.catalog-content')
      content.scrollLeft = 300
      window.__sortHeader = [...document.querySelectorAll('.sort-button')].find((button) => button.textContent.includes('更新时间'))
      window.__sortHeader.focus({ preventScroll: true })
      return content.scrollLeft
    })
    assert.ok(left > 0)
    pageDelay = 200
    try {
      for (const order of ['ascending', 'descending', 'none']) {
        await evaluate(() => window.__sortHeader.click())
        await waitFor(() => document.querySelector('.catalog-content').getAttribute('aria-busy') === 'true', 'sorting in progress')
        assert.equal(await evaluate(() => window.__sortHeader.isConnected), true, 'header stays mounted during sorting')
        assert.equal(await selectedCount(), 0, 'sorting clears the previous page selection')
        assert.equal(await evaluate(() => document.querySelector('[role="menu"]') === null), true)
        assert.equal(await evaluate(() => [...document.querySelectorAll('[data-goods-id] .col-actions button')].every((button) => !button.disabled)), true, 'row actions stay enabled while loading')
        await shortcut('A')
        assert.equal(await selectedCount(), 0, 'loading rows cannot be selected')
        await idle()
        assert.equal(await evaluate(() => document.activeElement === window.__sortHeader), true, 'focus stays on the same header button')
        assert.equal(await evaluate(() => document.querySelector('.catalog-content').scrollLeft), left)
        assert.equal(await evaluate(() => window.__sortHeader.closest('th').getAttribute('aria-sort')), order)
        assert.equal(requests[requests.length - 1].page, 1)
        assert.equal(await selectedCount(), 0)
      }
    } finally {
      pageDelay = 40
      await evaluate(() => {
        delete window.__sortHeader
        document.querySelector('.catalog-content').scrollLeft = 0
      })
    }
    await screenshot('sort-preserves-header')
  })

  await check('catalog value shows global color-price totals, survives search and updates after stock changes and undo', async () => {
    const all = await handlers.get('goods:list')(authenticatedEvent)
    const cents = all.flatMap((goods) => goods.colors).reduce((sum, color) => sum + BigInt(Math.round(color.unitPrice * 100)) * BigInt(color.stock), 0n)
    const title = (value) => `${(value / 100n).toLocaleString('zh-CN')}.${(value % 100n).toString().padStart(2, '0')} 元`
    const displayed = () => evaluate(() => document.querySelector('.overview-value strong').title)
    assert.equal(await displayed(), title(cents))
    assert.equal(await evaluate(() => document.querySelectorAll('.overview-card').length), 3)
    const merged = await evaluate(() => document.querySelector('.overview-card').textContent)
    assert.ok(merged.includes(`${all.length.toLocaleString('zh-CN')}件货品`), merged)
    assert.ok(merged.includes(`${all.reduce((sum, goods) => sum + goods.colors.length, 0).toLocaleString('zh-CN')}种颜色`), merged)
    const stockCard = await evaluate(() => document.querySelectorAll('.overview-card')[1].textContent)
    assert.match(stockCard, /—m³—箱/)
    await search('UI-0042')
    await idle()
    assert.equal(await displayed(), title(cents))
    await search('')
    await idle()
    const goods = all[0]
    assert.equal((await handlers.get('goods:update-stock')(authenticatedEvent, goods.id, goods.colors.map((color, index) => ({ id: color.id, stock: color.stock + (index === 0 ? 1 : 0) })))).ok, true)
    await click('下一页')
    await idle()
    assert.equal(await displayed(), title(cents + BigInt(Math.round(goods.colors[0].unitPrice * 100))))
    assert.equal((await handlers.get('goods:undo')(authenticatedEvent)).ok, true)
    await click('上一页')
    await idle()
    assert.equal(await displayed(), title(cents))
    // Restore the stable ordering used by pagination scenarios after the mutation.
    databaseModule.getDatabase().prepare('UPDATE goods SET updated_at = ?').run('2026-10-20T00:00:00.000Z')
    await search('UI-')
    await idle()
    await search('')
    await idle()
    await screenshot('catalog-value-1000x700')
    for (const [width, height] of [[1440, 1000], [390, 640]]) {
      window.setContentSize(width, height)
      await delay(80)
      const layout = await evaluate(() => {
        document.querySelector('.overview-value').scrollIntoView({ block: 'nearest', inline: 'nearest' })
        const card = document.querySelector('.overview-value').getBoundingClientRect()
        const amount = document.querySelector('.overview-value strong').getBoundingClientRect()
        return { left: card.left, right: card.right, amountRight: amount.right, width: innerWidth, documentWidth: document.documentElement.scrollWidth, contentHeight: document.querySelector('.catalog-content').clientHeight }
      })
      assert.ok(layout.left >= 0 && layout.right <= layout.width, JSON.stringify(layout))
      assert.ok(layout.amountRight <= layout.right && layout.documentWidth <= layout.width, JSON.stringify(layout))
      assert.ok(layout.contentHeight > 40, JSON.stringify(layout))
      await screenshot(`catalog-value-${width}x${height}`)
    }
    window.setContentSize(1000, 700)
    await delay(80)
  })

  await check('only the data area scrolls; table header and pagination stay visible', async () => {
    const before = await geometry()
    await scrollToBottom()
    await delay(60)
    const after = await geometry()
    assert.ok(after.scrollTop > 0)
    assert.equal(after.documentScroll, 0)
    assert.ok(Math.abs(after.header.top - after.content.top) <= 1)
    assert.deepEqual(after.header, before.header, 'table header must not shift when scrolling starts')
    assert.deepEqual(after.selection, before.selection, 'selection hint must stay outside the scrolling data area')
    assert.deepEqual(after.footer, before.footer)
    assert.ok(after.footer.bottom <= after.viewport.height)
    await screenshot('list-scrolled')
  })

  await check('row actions stay pinned inside the data area while the table scrolls horizontally', async () => {
    const actions = () => evaluate(() => {
      const content = document.querySelector('.catalog-content')
      const bounds = content.getBoundingClientRect()
      const button = (text) => [...document.querySelectorAll('.goods-table .col-actions button')].find((item) => item.textContent.includes(text))
      const box = (element) => { const rect = element.getBoundingClientRect(); return { left: rect.left, right: rect.right } }
      return {
        scrollLeft: content.scrollLeft, scrollWidth: content.scrollWidth, clientWidth: content.clientWidth,
        content: { left: bounds.left, right: bounds.right },
        del: box(button('删除')), header: box(document.querySelector('.goods-table > thead .col-actions'))
      }
    })
    const colors = () => evaluate(() => {
      const row = document.querySelector('[data-goods-id]')
      const tinted = (selector) => getComputedStyle(row.querySelector(selector)).backgroundColor
      return {
        catalog: getComputedStyle(document.querySelector('.catalog')).backgroundColor,
        row: getComputedStyle(row).backgroundColor, actions: tinted('.col-actions'), other: tinted('.cell-name')
      }
    })
    const initial = await actions()
    assert.ok(initial.scrollWidth > initial.clientWidth, JSON.stringify(initial))
    assert.ok(initial.del.left >= initial.content.left && initial.del.right <= initial.content.right, JSON.stringify(initial))
    assert.ok(initial.header.left >= initial.content.left && initial.header.right <= initial.content.right, JSON.stringify(initial))
    await evaluate(() => { document.querySelector('.catalog-content').scrollLeft = 300 })
    await delay(60)
    const scrolled = await actions()
    assert.ok(scrolled.scrollLeft > 0)
    assert.ok(Math.abs(scrolled.del.right - initial.del.right) <= 1, 'delete stays pinned while the table scrolls')
    assert.ok(Math.abs(scrolled.header.right - initial.header.right) <= 1, 'actions header stays pinned while the table scrolls')
    await evaluate(() => { document.querySelector('.catalog-content').scrollLeft = 0 })
    await delay(60)
    // The pinned column paints its own background, so it has to follow the row state.
    await mouse('mouseMove', { x: 5, y: 5 })
    await delay(250)
    const plain = await colors()
    assert.equal(plain.actions, plain.catalog, JSON.stringify(plain))
    const point = await rowPoint(0)
    await mouse('mouseMove', point)
    await delay(250)
    const hovered = await colors()
    assert.equal(hovered.actions, hovered.row, JSON.stringify(hovered))
    await mouse('mouseDown', point)
    await mouse('mouseUp', point)
    await delay(250)
    const selected = await colors()
    assert.equal(selected.actions, selected.other, JSON.stringify(selected))
    assert.notEqual(selected.actions, hovered.actions, JSON.stringify(selected))
    await screenshot('list-pinned-actions')
    await shortcut('Escape', [])
    assert.equal(await selectedCount(), 0)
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

  await check('real clicks open main, summary and expanded color images without changing row selection', async () => {
    await search('UI-0042')
    await idle()
    const row = await rowPoint(0)
    await mouse('mouseDown', row)
    await mouse('mouseUp', row)
    assert.equal(await selectedCount(), 1)

    for (const selector of ['.col-image img.zoomable', '.swatch-row img.zoomable', '.color-table img.zoomable']) {
      if (selector.startsWith('.color-table')) {
        await evaluate(() => document.querySelector('[data-goods-id] .col-toggle button').click())
      }
      await waitFor(() => {
        const images = [...document.querySelectorAll('.goods-table img.zoomable')]
        return images.length > 0 && images.every((image) => image.complete && image.naturalWidth > 0)
      }, 'thumbnail images loaded')
      const target = await evaluate((selector) => {
        const image = document.querySelector(selector)
        image.scrollIntoView({ block: 'center', inline: 'nearest' })
        const box = image.getBoundingClientRect()
        return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2), src: image.src }
      }, selector)
      const point = { x: target.x, y: target.y }
      await mouse('mouseMove', point)
      await mouse('mouseDown', point)
      await mouse('mouseUp', point)
      await waitFor(() => !!document.querySelector('.image-viewer-overlay'), `image viewer opens for ${selector}`)
      assert.equal(await evaluate(() => document.querySelector('.image-viewer-stage img').src), target.src)
      assert.equal(await selectedCount(), 1)
      assert.equal(await evaluate(() => !!document.querySelector('.color-detail-row')), selector.startsWith('.color-table'))
      await evaluate(() => document.querySelector('[aria-label="放大"]').click())
      assert.equal(await evaluate(() => document.querySelector('.image-viewer-scale').textContent), '125%')
      // 焦点陷阱：焦点落到工具栏之外（点击舞台后回到 body）时 Tab 仍应留在工具栏，首尾之间 Shift+Tab 循环
      await evaluate(() => { document.activeElement.blur(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })) })
      assert.equal(await evaluate(() => document.activeElement.getAttribute('aria-label')), '缩小')
      await evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })))
      assert.equal(await evaluate(() => document.activeElement.getAttribute('aria-label')), '关闭大图预览')
      await screenshot(selector.startsWith('.color-table') ? 'list-color-image-viewer' : selector.startsWith('.col-image') ? 'list-main-image-viewer' : 'list-summary-image-viewer')
      await shortcut('Escape', [])
      assert.equal(await evaluate(() => !!document.querySelector('.image-viewer-overlay')), false)
    }
    await search('')
    await idle()
  })

  await check('mouse dragging selects rows in both directions; row controls keep their behavior', async () => {
    window.setContentSize(1440, 1000)
    await delay(80)
    const fit = await evaluate(() => {
      const content = document.querySelector('.catalog-content')
      const columns = [...document.querySelectorAll('.goods-table > thead th')].map((th) => `${th.textContent.trim() || th.className}:${Math.round(th.getBoundingClientRect().width)}`)
      return { scrollWidth: content.scrollWidth, clientWidth: content.clientWidth, columns }
    })
    assert.ok(fit.scrollWidth <= fit.clientWidth, `the whole table fits at 1440 without horizontal scrolling: ${JSON.stringify(fit)}`)
    const first = await rowPoint(0)
    const third = await rowPoint(2)
    await mouse('mouseDown', first)
    await mouse('mouseMove', third)
    await mouse('mouseUp', third)
    assert.equal(await selectedCount(), 3)
    assert.equal(await evaluate(() => String(window.getSelection())), '')
    await screenshot('list-multiselect')
    await mouse('mouseDown', third)
    await mouse('mouseMove', first)
    await mouse('mouseUp', first)
    assert.equal(await selectedCount(), 3)
    const fourth = await rowPoint(3)
    await mouse('mouseDown', fourth, 'left', ['meta'])
    await mouse('mouseUp', fourth, 'left', ['meta'])
    assert.equal(await selectedCount(), 4)
    await evaluate(() => document.querySelector('[data-goods-id] .col-toggle button').click())
    assert.equal(await evaluate(() => document.querySelectorAll('.color-detail-row').length), 1)
    assert.equal(await selectedCount(), 4)
    await evaluate(() => document.querySelector('[data-goods-id] .col-toggle button').click())
  })

  await check('right-click preserves selected rows, targets an unselected row, and keeps the menu on screen', async () => {
    await contextMenu(1)
    assert.equal(await selectedCount(), 4)
    assert.match(await evaluate(() => document.querySelector('[role="menu"]').textContent), /删除所选货品（4）/)
    await screenshot('list-context-menu')
    await contextMenu(4)
    assert.equal(await selectedCount(), 1)
    assert.equal(await evaluate(() => document.querySelector('[aria-selected="true"] .cell-article').textContent), 'UI-0097已选中')
    await evaluate(() => document.querySelector('[data-goods-id]').dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: innerWidth - 1, clientY: innerHeight - 1
    })))
    const bounds = await evaluate(() => {
      const rect = document.querySelector('[role="menu"]').getBoundingClientRect()
      return { right: rect.right, bottom: rect.bottom, width: innerWidth, height: innerHeight }
    })
    assert.ok(bounds.right <= bounds.width - 7 && bounds.bottom <= bounds.height - 7)
    await shortcut('Escape', [])
    assert.equal(await evaluate(() => !!document.querySelector('[role="menu"]')), false)
    await contextMenu(0)
    await evaluate(() => document.querySelector('.catalog-content').dispatchEvent(new Event('scroll')))
    await waitFor(() => !document.querySelector('[role="menu"]'), 'menu closes on scroll')
  })

  await check('expanded color details select their goods and drag across rows without a container focus ring', async () => {
    await rowPoint(0)
    await evaluate(() => document.querySelector('[data-goods-id] .col-toggle button').click())
    await waitFor(() => !!document.querySelector('.color-detail-row'), 'expanded color details')
    const second = await rowPoint(1)
    const detail = await evaluate(() => {
      const box = document.querySelector('.color-detail-row .color-table tbody td').getBoundingClientRect()
      return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }
    })
    await mouse('mouseDown', detail)
    await mouse('mouseUp', detail)
    assert.equal(await selectedCount(), 1)
    assert.equal(await evaluate(() => document.querySelector('[aria-selected="true"] .cell-article').textContent), 'UI-0101已选中')
    assert.equal(await evaluate(() => document.activeElement === document.querySelector('.goods-table')), true)
    assert.equal(await evaluate(() => getComputedStyle(document.querySelector('.goods-table')).outlineStyle), 'none')
    await screenshot('list-selection-expanded')
    await mouse('mouseDown', detail)
    await mouse('mouseMove', second)
    await mouse('mouseUp', second)
    assert.equal(await selectedCount(), 2)
    await evaluate(() => document.querySelector('[data-goods-id] .col-toggle button').click())
    const collapsed = await rowPoint(1)
    await mouse('mouseDown', collapsed)
    await mouse('mouseUp', collapsed)
    assert.equal(await selectedCount(), 1)
    assert.equal(await evaluate(() => getComputedStyle(document.querySelector('.goods-table')).outlineStyle), 'none')
    await shortcut('Escape', [])
    await evaluate(() => document.querySelector('.segmented button:last-child').focus())
    await shortcut('Tab', [])
    assert.equal(await evaluate(() => document.activeElement === document.querySelector('.goods-table > thead .sort-button')), true, 'tab moves into the table controls')
  })

  await check('dragging beyond the viewport scrolls to select offscreen rows and stops on release', async () => {
    const first = await rowPoint(0)
    const outside = await evaluate(() => {
      const box = document.querySelector('.catalog-content').getBoundingClientRect()
      return { x: Math.round(box.left + 180), y: Math.round(box.bottom + 10) }
    })
    await mouse('mouseDown', first)
    await mouse('mouseMove', outside)
    await waitFor(() => document.querySelectorAll('[data-goods-id][aria-selected="true"]').length === 10, 'drag autoscroll selects whole page')
    await mouse('mouseUp', outside)
    // Synthetic input events can lag rAF by a few frames; wait until scrolling
    // settles instead of asserting within a fixed 80 ms window.
    let settled = false
    for (let attempt = 0; attempt < 20 && !settled; attempt++) {
      const before = (await geometry()).scrollTop
      await delay(100)
      settled = Math.abs((await geometry()).scrollTop - before) <= 2
    }
    assert.ok(settled, 'scrolling should stop after release')
    assert.ok((await geometry()).scrollTop > 0)
    await shortcut('Escape', [])
  })

  await check('select-all stays on the current page and leaves search and modal shortcuts alone', async () => {
    await evaluate(() => document.querySelector('.catalog-content').focus())
    await shortcut('A')
    assert.equal(await selectedCount(), 10)
    await shortcut('Escape', [])
    await shortcut('A', ['control'])
    assert.equal(await selectedCount(), 10)
    await click('下一页')
    await idle()
    assert.equal(await selectedCount(), 0)
    await evaluate(() => document.querySelector('.catalog-content').focus())
    await shortcut('A')
    assert.equal(await selectedCount(), 10)
    await click('上一页')
    await idle()
    const allowed = await evaluate(() => {
      const input = document.querySelector('.search-input')
      input.focus()
      return input.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', metaKey: true, bubbles: true, cancelable: true }))
    })
    assert.equal(allowed, true)
    assert.equal(await selectedCount(), 0)
    await click('新增货品')
    await waitFor(() => !!document.querySelector('dialog[open]'), 'goods modal opened')
    const modalAllowed = await evaluate(() => document.querySelector('dialog[open]').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'a', metaKey: true, bubbles: true, cancelable: true })
    ))
    assert.equal(modalAllowed, true)
    assert.equal(await selectedCount(), 0)
    await evaluate(() => document.querySelector('[aria-label="关闭弹窗"]').click())
    await search('UI-0101')
    await idle()
    assert.equal(await selectedCount(), 0)
    await search('')
    await idle()
  })

  await check('context-menu bulk deletion can be canceled, confirmed, and undone as one operation', async () => {
    await evaluate(() => document.querySelector('.catalog-content').focus())
    await shortcut('A')
    await contextMenu(0)
    await evaluate(() => document.querySelector('[role="menuitem"]').click())
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'delete confirmation dialog')
    assert.match(await evaluate(() => document.querySelector('.confirm-dialog #confirm-dialog-message').textContent), /10 件货品/)
    assert.match(await evaluate(() => document.querySelector('.confirm-dialog #confirm-dialog-message').textContent), /全部颜色/)
    const confirmLayout = await evaluate(() => {
      const body = document.querySelector('.confirm-dialog .confirm-body')
      const message = body.querySelector('p')
      const bodyBox = body.getBoundingClientRect()
      const messageBox = message.getBoundingClientRect()
      const style = getComputedStyle(body)
      return {
        display: style.display,
        alignItems: style.alignItems,
        topGap: messageBox.top - bodyBox.top,
        bottomGap: bodyBox.bottom - messageBox.bottom
      }
    })
    assert.equal(confirmLayout.display, 'flex', JSON.stringify(confirmLayout))
    assert.equal(confirmLayout.alignItems, 'center', JSON.stringify(confirmLayout))
    assert.ok(Math.abs(confirmLayout.topGap - confirmLayout.bottomGap) <= 1, JSON.stringify(confirmLayout))
    const dangerIcon = await evaluate(() => {
      const icon = document.querySelector('.confirm-dialog .dialog-header .stat-icon')
      const probe = document.createElement('span')
      probe.style.color = 'var(--danger)'
      probe.style.backgroundColor = 'var(--danger-bg)'
      document.body.append(probe)
      const expected = getComputedStyle(probe)
      const style = getComputedStyle(icon)
      const result = {
        className: icon.className,
        color: style.color,
        background: style.backgroundColor,
        expectedColor: expected.color,
        expectedBackground: expected.backgroundColor
      }
      probe.remove()
      return result
    })
    assert.match(dangerIcon.className, /\bdanger\b/, JSON.stringify(dangerIcon))
    assert.equal(dangerIcon.color, dangerIcon.expectedColor, JSON.stringify(dangerIcon))
    assert.equal(dangerIcon.background, dangerIcon.expectedBackground, JSON.stringify(dangerIcon))
    await click('取消')
    assert.equal(await evaluate(() => document.querySelector('.confirm-dialog') === null), true)
    assert.equal(await selectedCount(), 10)
    assert.equal((await handlers.get('goods:list')(authenticatedEvent)).length, 101)
    await contextMenu(0)
    await evaluate(() => { document.querySelector('[role="menuitem"]').click() })
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'delete confirmation dialog')
    await evaluate(() => { document.querySelector('.confirm-dialog .dialog-footer .button.primary').click() })
    await waitFor(() => document.querySelector('.catalog-footer').textContent.includes('共 91 件货品'), 'bulk delete refresh')
    assert.equal((await handlers.get('goods:list')(authenticatedEvent)).length, 91)
    assert.equal(await selectedCount(), 0)
    await evaluate(() => document.querySelector('.catalog-content').focus())
    await shortcut('Z')
    await waitFor(() => document.querySelector('.catalog-footer').textContent.includes('共 101 件货品'), 'bulk undo refresh')
    await idle()
    assert.equal((await handlers.get('goods:list')(authenticatedEvent)).length, 101)
    assert.equal(await evaluate(() => document.querySelector('.cell-article').textContent), 'UI-0101')
    window.setContentSize(1000, 700)
    await delay(80)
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
    await evaluate(() => { document.querySelector('.goods-table .danger').click() })
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'delete confirmation dialog')
    await evaluate(() => { document.querySelector('.confirm-dialog .dialog-footer .button.primary').click() })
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

  window.setContentSize(1000, 700)
  await delay(80)

  await check('add color action stays visible while new colors scroll into view', async () => {
    async function colorLayout() {
      return evaluate(() => {
        const body = document.querySelector('.dialog-body')
        const header = document.querySelector('.color-editor-header')
        const button = header.querySelector('button')
        const items = [...document.querySelectorAll('.color-editor-item')]
        const input = items.at(-1)?.querySelector('[aria-label="颜色编码"]')
        const bodyBox = body.getBoundingClientRect()
        const headerBox = header.getBoundingClientRect()
        const buttonBox = button.getBoundingClientRect()
        const inputBox = input?.getBoundingClientRect()
        return {
          count: items.length,
          position: getComputedStyle(header).position,
          bodyTop: bodyBox.top,
          bodyBottom: bodyBox.bottom,
          headerTop: headerBox.top,
          headerBottom: headerBox.bottom,
          buttonTop: buttonBox.top,
          buttonBottom: buttonBox.bottom,
          inputTop: inputBox?.top ?? 0,
          inputBottom: inputBox?.bottom ?? 0,
          viewportBottom: window.innerHeight,
          focused: input ? document.activeElement === input : false,
          code: input?.value ?? '',
          scrollTop: body.scrollTop
        }
      })
    }
    function assertActionVisible(state) {
      assert.equal(state.position, 'sticky')
      assert.ok(state.buttonTop >= state.bodyTop && state.buttonTop >= 0, JSON.stringify(state))
      assert.ok(state.buttonBottom <= state.bodyBottom && state.buttonBottom <= state.viewportBottom, JSON.stringify(state))
    }
    await click('新增货品')
    await setInput('input[placeholder="例如：BG-2026-001"]', 'STICKY-COLORS')
    for (let index = 1; index <= 7; index++) {
      if (index === 7) {
        window.setContentSize(390, 700)
        await delay(100)
      }
      assertActionVisible(await colorLayout())
      await click('添加颜色')
      await delay(350)
      const state = await colorLayout()
      assert.equal(state.count, index)
      assertActionVisible(state)
      assert.equal(state.focused, true)
      assert.equal(state.code, `STICKY-COLORS-${String(index).padStart(3, '0')}`)
      assert.ok(state.inputTop >= state.headerBottom - 1, JSON.stringify(state))
      assert.ok(state.inputBottom <= state.bodyBottom + 1, JSON.stringify(state))
      if (index > 1) {
        assert.ok(state.scrollTop > 0, JSON.stringify(state))
        assert.ok(Math.abs(state.headerTop - state.bodyTop) <= 1, JSON.stringify(state))
      }
      if (index === 6) await screenshot('goods-add-color-sticky')
    }
    await screenshot('goods-add-color-sticky-narrow')
    await evaluate(() => document.querySelector('[aria-label="关闭弹窗"]').click())
    window.setContentSize(1000, 700)
    await delay(80)
  })

  await check('empty-color validation keeps the goods dialog grid layout intact', async () => {
    await click('新增货品')
    await waitFor(() => !!document.querySelector('.goods-dialog[open]'), 'goods form open for empty color validation')
    await setInput('input[placeholder="例如：BG-2026-001"]', 'NO-COLOR-LAYOUT')
    await click('保存货品')
    await waitFor(() => document.querySelector('.dialog-footer .form-error')?.textContent.includes('请至少添加一种颜色'), 'missing-color validation error in footer')

    const layout = await evaluate(() => {
      const rect = (selector) => {
        const { top, left, right, width } = document.querySelector(selector).getBoundingClientRect()
        return { top, left, right, width }
      }
      const body = document.querySelector('.goods-dialog .dialog-body')
      const dialog = document.querySelector('.goods-dialog')
      return {
        directBodyErrors: body.querySelectorAll(':scope > .form-error').length,
        image: rect('.goods-dialog .form-image'),
        fields: rect('.goods-dialog .form-fields'),
        footerError: rect('.goods-dialog .dialog-footer .form-error'),
        dialog: rect('.goods-dialog'),
        bodyOverflow: body.scrollWidth - body.clientWidth,
        dialogOverflow: dialog.scrollWidth - dialog.clientWidth
      }
    })
    assert.equal(layout.directBodyErrors, 0, JSON.stringify(layout))
    assert.ok(Math.abs(layout.image.top - layout.fields.top) <= 2, JSON.stringify(layout))
    assert.ok(layout.image.width >= 150 && layout.fields.width >= 400, JSON.stringify(layout))
    assert.ok(layout.image.right + 10 <= layout.fields.left, JSON.stringify(layout))
    assert.ok(layout.footerError.width >= 160 && layout.footerError.right <= layout.fields.right, JSON.stringify(layout))
    assert.ok(layout.dialog.width <= 870 && layout.bodyOverflow <= 1 && layout.dialogOverflow <= 1, JSON.stringify(layout))
    assert.equal((await handlers.get('goods:list')(authenticatedEvent)).some((goods) => goods.articleNumber === 'NO-COLOR-LAYOUT'), false)

    await evaluate(() => document.querySelector('.goods-dialog [aria-label="关闭弹窗"]').click())
    await waitFor(() => !document.querySelector('.goods-dialog[open]'), 'goods form closed after empty color validation')
  })

  await check('carton size suggestions use all valid database values while manual entry and validation remain available', async () => {
    const ids = []
    const theme = nativeTheme.themeSource
    try {
      // Native focus/blur events require a visible Electron window.
      window.show()
      window.focus()
      for (const [index, size] of ['75*44*74', '75*44*74', '10*20*30'].entries()) {
        const articleNumber = `CARTON-OPTION-${index}`
        const result = await handlers.get('goods:create')(authenticatedEvent, {
          name: '箱规选项', articleNumber, image: { kind: 'keep' },
          unitPrice: 0, cartonSize: size, capacity: 0, weight: 0,
          colors: [{ code: articleNumber, colorName: '', colorHex: '#000000', stock: 0 }]
        })
        assert.equal(result.ok, true)
        ids.push(result.goods.id)
      }
      // Simulate malformed historical data; it must not be offered as a suggestion.
      databaseModule.getDatabase().prepare('UPDATE goods SET carton_size = ? WHERE id = ?').run('1*2', ids[2])
      await search('no-carton-option-match')
      await idle()
      assert.equal(await evaluate(() => document.querySelectorAll('[data-goods-id]').length), 0)
      await newColorForm('CARTON-MANUAL-UI')
      await openCartonOptions()
      await waitFor(() => document.querySelectorAll('.carton-size-option').length === 2, 'global carton size suggestions')
      const options = await evaluate(() => [...document.querySelectorAll('.carton-size-option')].map((option) => option.textContent))
      assert.deepEqual(options, ['0.1*0.1*0.12', '75*44*74'])
      assert.equal(await evaluate(() => document.querySelector('[aria-label="货品箱规"]').readOnly), false)
      const optionPoint = await evaluate(() => {
        const box = document.querySelectorAll('.carton-size-option')[1].getBoundingClientRect()
        return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }
      })
      await mouse('mouseDown', optionPoint)
      await mouse('mouseUp', optionPoint)
      assert.equal(await evaluate(() => document.querySelector('[aria-label="货品箱规"]').value), options[1])
      assert.equal(await evaluate(() => !!document.querySelector('.carton-size-menu')), false)
      assert.equal(await evaluate(() => document.querySelector('[aria-label="单箱体积（m³）"]').value), '0.2442')
      // Keyboard navigation selects without submitting; Escape closes only the menu.
      await setInput('[aria-label="货品箱规"]', '')
      await evaluate(() => document.querySelector('[aria-label="货品箱规"]').focus())
      for (const key of ['ArrowDown', 'ArrowDown', 'Enter']) {
        await evaluate((key) => document.querySelector('[aria-label="货品箱规"]').dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })), key)
      }
      assert.equal(await evaluate(() => document.querySelector('[aria-label="货品箱规"]').value), options[1])
      assert.equal(await evaluate(() => !!document.querySelector('.carton-size-menu')), false)
      await openCartonOptions()
      assert.equal(await evaluate(() => document.querySelector('.carton-size-option[aria-selected="true"]').textContent), options[1])
      await evaluate(() => document.querySelector('[aria-label="货品箱规"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
      assert.equal(await evaluate(() => !!document.querySelector('.carton-size-menu')), false)
      assert.equal(await evaluate(() => !!document.querySelector('.goods-dialog[open]')), true)
      await setInput('[aria-label="货品箱规"]', '75')
      assert.equal(await evaluate(() => document.querySelectorAll('.carton-size-option').length), 1)
      await setInput('[aria-label="货品箱规"]', '99')
      assert.match(await evaluate(() => document.querySelector('.carton-size-empty').textContent), /手动输入/)
      for (const invalid of ['1*2', '1.00001*2*3']) {
        await setInput('[aria-label="货品箱规"]', invalid)
        await click('保存货品')
        await waitFor(() => document.querySelector('.form-error')?.textContent.includes('箱规格式'), 'manual carton format validation')
        assert.ok(!(await handlers.get('goods:list')(authenticatedEvent)).some((goods) => goods.articleNumber === 'CARTON-MANUAL-UI'))
      }
      await setInput('[aria-label="货品箱规"]', '63.5x42X28')
      assert.equal(await evaluate(() => document.querySelector('[aria-label="单箱体积（m³）"]').value), '0.0747')
      await click('保存货品')
      await waitFor(() => !document.querySelector('.goods-dialog[open]'), 'manual carton saved')
      await idle()
      const saved = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.articleNumber === 'CARTON-MANUAL-UI')
      ids.push(saved.id)
      assert.equal(saved.cartonSize, '63.5*42*28')
      await search('CARTON-MANUAL-UI')
      await idle()
      await evaluate(() => [...document.querySelectorAll('[data-goods-id] .col-actions button')].find((button) => button.textContent.trim() === '编辑').click())
      await openCartonOptions()
      await waitFor(() => [...document.querySelectorAll('.carton-size-option')].some((option) => option.textContent === '63.5*42*28'), 'edit form refreshes carton suggestions')
      assert.equal(await evaluate(() => document.querySelector('[aria-label="货品箱规"]').value), '63.5*42*28')
      await screenshot('goods-carton-suggestions')
      for (const [width, height] of [[390, 700], [800, 500]]) {
        window.setContentSize(width, height)
        await delay(80)
        await openCartonOptions()
        const bounds = await evaluate(() => {
          const input = document.querySelector('[aria-label="货品箱规"]').getBoundingClientRect()
          const element = document.querySelector('.carton-size-menu')
          const menu = element.getBoundingClientRect()
          return { left: menu.left, right: menu.right, top: menu.top, bottom: menu.bottom,
            styleTop: element.style.top, dialogScrollTop: element.closest('dialog').scrollTop, dialogTop: element.closest('dialog').getBoundingClientRect().top,
            width: menu.width, inputWidth: input.width, inputTop: input.top, inputBottom: input.bottom, viewportWidth: innerWidth, viewportHeight: innerHeight,
            visible: !!document.elementFromPoint(menu.left + 12, menu.top + 12)?.closest('.carton-size-menu') }
        })
        assert.equal(bounds.visible, true, JSON.stringify(bounds))
        assert.ok(bounds.left >= 0 && bounds.right <= bounds.viewportWidth && bounds.top >= 0 && bounds.bottom <= bounds.viewportHeight, JSON.stringify(bounds))
        assert.ok(Math.abs(bounds.width - bounds.inputWidth) <= 1, JSON.stringify(bounds))
        assert.ok(bounds.top >= bounds.inputBottom + 4 || bounds.bottom <= bounds.inputTop - 4, JSON.stringify(bounds))
        await screenshot(`goods-carton-suggestions-${width}`)
        if (width === 390) {
          nativeTheme.themeSource = 'dark'
          await delay(80)
          await screenshot('goods-carton-suggestions-dark')
          nativeTheme.themeSource = theme
        }
      }
      window.setContentSize(1000, 700)
      await delay(80)
      await evaluate(() => document.querySelector('[aria-label="货品容量"]').focus())
      assert.equal(await evaluate(() => !!document.querySelector('.carton-size-menu')), false)
      await evaluate(() => document.querySelector('[aria-label="关闭弹窗"]').click())
      await handlers.get('goods:remove')(authenticatedEvent, ids.pop())
      await click('新增货品')
      await openCartonOptions()
      await waitFor(() => document.querySelectorAll('.carton-size-option').length > 0, 'carton suggestions refreshed after deletion')
      assert.equal(await evaluate(() => [...document.querySelectorAll('.carton-size-option')].some((option) => option.textContent === '63.5*42*28')), false)
      await evaluate(() => document.querySelector('[aria-label="关闭弹窗"]').click())
    } finally {
      nativeTheme.themeSource = theme
      for (const id of ids) await handlers.get('goods:remove')(authenticatedEvent, id)
      await search('')
      await idle()
    }
  })

  await check('goods packaging calculates cubic meters and cartons, persists and follows stock changes', async () => {
    window.setContentSize(1440, 1000)
    await delay(80)
    await newColorForm('CARTON-UI')
    await setInput('[aria-label="货品箱规"]', '75*44*74')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="单箱体积（m³）"]').value), '0.2442')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="单箱体积（m³）"]').readOnly), true)
    assert.equal(await evaluate(() => document.querySelector('[aria-label="所需箱数"]').value), '—')
    await setInput('[aria-label="货品容量"]', '12')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="所需箱数"]').value), '0')
    await setInput('.color-editor-item input[type="number"]', '25')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="所需箱数"]').value), '3')
    assert.equal(await evaluate(() => document.querySelectorAll('[aria-label="颜色箱规"], [aria-label="颜色体积（自动计算）"]').length), 0)
    await evaluate(() => { document.querySelector('.dialog-body').scrollTop = 0 })
    await screenshot('goods-packaging-form')
    await click('保存货品')
    await waitFor(() => !document.querySelector('.goods-dialog[open]'), 'packaging saved')
    await idle()
    await search('CARTON-UI')
    await idle()
    assert.match(await evaluate(() => document.querySelector('[data-goods-id]').textContent), /75\*44\*74/)
    assert.match(await evaluate(() => document.querySelector('.goods-table > thead').textContent), /箱规（cm）.*单箱体积（m³）.*容量（个\/箱）.*所需箱数（箱）.*重量（g）/)
    assert.doesNotMatch(await evaluate(() => document.querySelector('.goods-table > thead').textContent), /包装属性/)
    await evaluate(() => document.querySelector('[data-goods-id] .col-toggle button').click())
    assert.doesNotMatch(await evaluate(() => document.querySelector('.color-table').textContent), /箱规|体积/)
    await screenshot('goods-packaging-table')
    await evaluate(() => [...document.querySelectorAll('[data-goods-id] .col-actions button')]
      .find((button) => button.textContent.trim() === '库存').click())
    await setInput('.stock-field input', '24')
    assert.equal(await evaluate(() => document.querySelector('.stock-body .form-help strong').textContent), '2')
    await click('保存库存')
    await waitFor(() => !document.querySelector('.stock-dialog[open]'), 'stock saved')
    await idle()
    const stockTotals = await evaluate(() => document.querySelectorAll('.overview-card')[1].textContent)
    assert.match(stockTotals, /0\.49m³/)
    assert.match(stockTotals, /2箱/)
    await click('卡片')
    await idle()
    const cardText = await evaluate(() => document.querySelector('.goods-card').textContent)
    assert.match(cardText, /包装属性/)
    assert.match(cardText, /75\*44\*74/)
    assert.match(cardText, /单箱体积（m³）0.2442/)
    assert.match(cardText, /所需箱数（箱）2/)
    await evaluate(() => { const content = document.querySelector('.catalog-content'); content.scrollTop = content.scrollHeight })
    await screenshot('goods-packaging-card')
    const saved = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.articleNumber === 'CARTON-UI')
    assert.equal(saved.volume, 0.2442)
    assert.equal(saved.capacity, 12)
    assert.equal('volume' in saved.colors[0], false)
    assert.equal('cartonSize' in saved.colors[0], false)
    await handlers.get('goods:remove')(authenticatedEvent, saved.id)
    await click('列表')
    await idle()
    await search('')
    await idle()
    window.setContentSize(1000, 700)
    await delay(80)
  })


  const ExcelJS = require('exceljs')

  await check('export selects across pages, restricts fields, previews before saving and preserves snapshots after cancel', async () => {
    await search('')
    await idle()
    await click('批量导出')
    await waitFor(() => document.querySelector('.transfer-goods-list input'), 'export goods loaded')
    assert.match(await evaluate(() => document.querySelector('.transfer-section h3').textContent), /已选 100 件 \/ 全库 100 件/)
    await screenshot('export-selection')
    await click('清空选择')
    await evaluate(() => document.querySelector('.transfer-goods-list input').click())
    await click('全选字段')
    await click('清空字段')
    for (const field of ['货号', '货品名称', '货品总库存']) {
      await evaluate((field) => [...document.querySelectorAll('.transfer-fields label')].find((label) => label.textContent === field).click(), field)
    }
    const selectedArticle = await evaluate(() => document.querySelector('.transfer-goods-list strong').textContent)
    const goods = (await handlers.get('goods:list')(authenticatedEvent)).find((item) => item.articleNumber === selectedArticle)
    const before = saveDialogCalls
    await click('预览导出数据')
    await waitFor(() => !!document.querySelector('iframe[title="导出数据预览"]'), 'Excel preview')
    await waitForExportPreview()
    assert.equal(saveDialogCalls, before)
    await screenshot('export-excel-preview')
    await handlers.get('goods:update-stock')(authenticatedEvent, goods.id, goods.colors.map((color) => ({ id: color.id, stock: color.stock + 100 })))
    savePath = null
    await click('确认导出 Excel')
    await waitFor(() => document.querySelector('.transfer-dialog .primary')?.disabled === false, 'save canceled')
    assert.ok(await evaluate(() => !!document.querySelector('iframe')))
    savePath = join(artifacts, 'selected-goods.xlsx')
    await click('确认导出 Excel')
    await waitFor(() => !document.querySelector('.transfer-dialog'), 'Excel saved')
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.readFile(savePath)
    const sheet = workbook.worksheets[0]
    assert.equal(sheet.rowCount, 2)
    assert.equal(sheet.columnCount, 3)
    assert.equal(sheet.getCell('A2').value, selectedArticle)
    assert.equal(sheet.getCell('C2').value, goods.stock)
  })

  await check('export toast names the chosen format instead of the current view', async () => {
    await click('列表')
    await search('UI-0042')
    await idle()
    for (const [format, label] of [['pdf', 'PDF'], ['xlsx', 'Excel']]) {
      await click('批量导出')
      await waitFor(() => document.querySelector('.transfer-goods-list input'), 'export goods loaded')
      await evaluate((format) => document.querySelector(`input[name="export-format"][value="${format}"]`).click(), format)
      await click('预览导出数据')
      await waitForExportPreview()
      savePath = join(artifacts, `toast-${format}.${format}`)
      await click(`确认导出 ${label}`)
      await waitFor(() => !document.querySelector('.transfer-dialog'), `${label} saved`)
      assert.match(await evaluate(() => document.querySelector('.toast').textContent), new RegExp(`已导出 ${label} 文件`))
    }
    await search('')
    await idle()
  })

  await check('card export creates a PDF from the color preview with embedded images and no local URLs', async () => {
    const goods = (await handlers.get('goods:list')(authenticatedEvent)).find((item) => item.articleNumber === 'UI-0042')
    const webp = await evaluate(() => {
      const canvas = document.createElement('canvas'); canvas.width = 8; canvas.height = 8
      const context = canvas.getContext('2d'); context.fillStyle = '#0055FF'; context.fillRect(0, 0, 8, 8)
      return canvas.toDataURL('image/webp').split(',')[1]
    })
    const updated = await handlers.get('goods:update')(authenticatedEvent, goods.id, {
      ...goods, image: { kind: 'keep' }, colors: goods.colors.map((color, index) => ({ ...color,
        image: index === 1 ? { kind: 'replace', extension: 'gif', data: new Uint8Array(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')) }
          : index === 2 ? { kind: 'replace', extension: 'webp', data: new Uint8Array(Buffer.from(webp, 'base64')) } : { kind: 'keep' }
      }))
    })
    assert.equal(updated.ok, true)
    await search('UI-0042')
    await idle()
    await click('卡片')
    await idle()
    await click('批量导出')
    await waitFor(() => document.querySelector('.transfer-goods-list input'), 'color export loaded')
    await evaluate(() => document.querySelector('input[name="dimension"][value="color"]').click())
    await click('预览导出数据')
    await waitFor(() => !!document.querySelector('iframe'), 'PDF preview')
    await waitForExportPreview()
    const html = await evaluate(() => document.querySelector('iframe').srcdoc)
    assert.match(html, /data:image\/png;base64/)
    assert.equal((html.match(/data:image\/png;base64/g) ?? []).length, 3, 'PNG, GIF and WebP all become embedded images')
    assert.doesNotMatch(html, /ims-image:\/\//)
    assert.match(html, /共 3 条记录/)
    assert.equal(await evaluate(() => document.querySelector('[aria-label="页眉公司名称"]').value), '遠成箱包')
    assert.equal(await evaluate(() => document.querySelector('.pdf-watermark-toggle input').checked), true)
    await setInput('[aria-label="页眉公司名称"]', '遠成箱包 · 企业样本')
    await setInput('[aria-label="水印文字"]', '内部资料 & 请勿外传')
    await waitForExportPreview()
    assert.match(await evaluate(() => document.querySelector('iframe').srcdoc), /<!--pdf-company-start-->遠成箱包 · 企业样本<!--pdf-company-end-->/)
    assert.match(await evaluate(() => document.querySelector('iframe').srcdoc), /内部资料 &amp; 请勿外传/)
    await evaluate(() => document.querySelector('.pdf-watermark-toggle input').click())
    await waitForExportPreview()
    assert.doesNotMatch(await evaluate(() => document.querySelector('iframe').srcdoc), /<div class="pdf-watermark"/)
    assert.equal(await evaluate(() => document.querySelector('[aria-label="水印文字"]').disabled), true)
    await evaluate(() => document.querySelector('.pdf-watermark-toggle input').click())
    await setInput('[aria-label="水印文字"]', ' ')
    await waitForExportPreview()
    assert.equal(await evaluate(() => document.querySelector('.transfer-dialog .primary').disabled), true)
    await setInput('[aria-label="水印文字"]', '内部资料 & 请勿外传')
    await waitForExportPreview()
    // Trimming an edit can leave identical preview HTML; the save action must remain ready.
    await setInput('[aria-label="页眉公司名称"]', '遠成箱包 · 企业样本 ')
    assert.equal(await evaluate(() => document.querySelector('.transfer-dialog .primary').disabled), false)
    await screenshot('export-pdf-preview')
    savePath = null
    await click('确认导出 PDF')
    await waitFor(() => document.querySelector('.transfer-dialog .primary')?.disabled === false, 'PDF save canceled')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="水印文字"]').value), '内部资料 & 请勿外传')
    let printOptions
    app.once('browser-window-created', (_event, created) => {
      const print = created.webContents.printToPDF.bind(created.webContents)
      created.webContents.printToPDF = async (options) => { printOptions = options; return print(options) }
    })
    savePath = join(artifacts, 'selected-colors.pdf')
    await click('确认导出 PDF')
    await waitFor(() => !document.querySelector('.transfer-dialog'), 'PDF saved')
    const pdf = await readFile(savePath)
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-')
    assert.ok(pdf.length > 3000)
    assert.equal(printOptions.displayHeaderFooter, true)
    assert.match(printOptions.headerTemplate, /遠成箱包 · 企业样本/)
    assert.match(printOptions.footerTemplate, /导出时间：/)
    assert.match(printOptions.footerTemplate, /class="pageNumber"/)
    assert.match(printOptions.footerTemplate, /class="totalPages"/)
    // Create a longer document as a regression check for pagination and final records.
    const all = await handlers.get('goods:list')(authenticatedEvent)
    const prepared = await transferModule.prepareExportDocument({ goodsIds: all.slice(0, 12).map((item) => item.id), dimension: 'color', format: 'pdf',
      fields: ['articleNumber', 'name', 'code', 'colorName', 'colorHex', 'colorImageUrl', 'colorStock', 'colorUnitPrice', 'colorWeight'] }, { goods: all, loadImage: explicitLocalImageLoader })
    await writeFile(join(artifacts, 'multipage-colors.pdf'), await transferModule.printDocumentPdf(prepared.html))
    assert.match(prepared.html, /共 36 条记录/)
  })

  await check('PDF export handles HTML larger than the navigation URL limit and removes temporary files', async () => {
    const { documentHtml } = await server.ssrLoadModule('/src/main/goods-transfer-document.ts')
    const pixels = randomFillSync(Buffer.alloc(320 * 320 * 4))
    for (let index = 3; index < pixels.length; index += 4) pixels[index] = 255
    const image = 'data:image/png;base64,' + nativeImage.createFromBitmap(pixels, { width: 320, height: 320 }).toPNG().toString('base64')
    const html = documentHtml({
      title: '大批量货品导出回归', format: 'pdf', fields: ['articleNumber', 'name', 'imageUrl', 'unitPrice'],
      rows: Array.from({ length: 8 }, (_, index) => [`LARGE-${String(index + 1).padStart(3, '0')}`, `带图货品 ${index + 1}`, image, 19.99])
    })
    assert.ok(Buffer.byteLength(html) > 2 * 1024 * 1024)
    let printWindow
    let loadedUrl
    app.once('browser-window-created', (_event, created) => {
      printWindow = created
      created.webContents.once('did-finish-load', () => { loadedUrl = created.webContents.getURL() })
    })
    let pdf
    try { pdf = await transferModule.printDocumentPdf(html) } catch (error) {
      throw new Error(`Large PDF export failed: ${error.code} (${error.errno})`)
    }
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-')
    assert.match(loadedUrl, /^file:/)
    assert.equal(printWindow.isDestroyed(), true)
    await assert.rejects(access(fileURLToPath(loadedUrl)), { code: 'ENOENT' })
    await writeFile(join(artifacts, 'large-image-goods.pdf'), pdf)
    console.log(`INFO large PDF: ${Buffer.byteLength(html)} bytes of HTML, ${pdf.length} bytes of PDF`)
  })

  await check('PDF export closes its window and removes temporary files when printing fails', async () => {
    let printWindow
    let loadedUrl
    app.once('browser-window-created', (_event, created) => {
      printWindow = created
      created.webContents.once('did-finish-load', () => { loadedUrl = created.webContents.getURL() })
      created.webContents.printToPDF = async () => { throw new Error('Injected PDF failure') }
    })
    await assert.rejects(transferModule.printDocumentPdf('<!doctype html><html><body>失败清理测试</body></html>'), /Injected PDF failure/)
    assert.equal(printWindow.isDestroyed(), true)
    assert.match(loadedUrl, /^file:/)
    await assert.rejects(access(fileURLToPath(loadedUrl)), { code: 'ENOENT' })
  })

  await check('import downloads a template, previews without writes, rejects invalid files and imports a batch once', async () => {
    await click('批量导入')
    savePath = join(artifacts, 'import-template.xlsx')
    await click('下载 Excel 模板')
    await waitFor(() => document.querySelector('.transfer-summary')?.textContent.includes('模板已保存'), 'template saved')
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.readFile(savePath)
    const sheet = workbook.getWorksheet('货品数据')
    sheet.addRow(['000TEST', '批量导入测试', null, 8.88, '100*100*0.12', 12, 0.125, '000TEST-01', '红色', '#FF0000', null, 5])
    sheet.addRow(['000TEST', '批量导入测试', null, 8.88, '100*100*0.12', 12, 0.125, '000TEST-02', '蓝色', '#0000FF', null, -1])
    openPath = join(artifacts, 'import-test.xlsx')
    await workbook.xlsx.writeFile(openPath)
    await click('选择 Excel 文件')
    await waitFor(() => !!document.querySelector('.import-issues'), 'import validation errors')
    assert.equal(await evaluate(() => document.querySelector('.transfer-dialog .dialog-footer .primary').disabled), true)
    assert.equal((await handlers.get('goods:list')(authenticatedEvent)).some((item) => item.articleNumber === '000TEST'), false)
    await screenshot('import-errors')
    sheet.getCell('L3').value = 6
    await workbook.xlsx.writeFile(openPath)
    await click('重新选择文件')
    await waitFor(() => document.querySelector('.transfer-summary')?.textContent.includes('校验通过'), 'import preview')
    assert.equal((await handlers.get('goods:list')(authenticatedEvent)).some((item) => item.articleNumber === '000TEST'), false)
    assert.equal(await evaluate(() => document.querySelectorAll('.transfer-import-table tbody tr').length), 2)
    const importPreviewCells = await evaluate(() => [...document.querySelectorAll('.transfer-import-table tbody td')].map((cell) => cell.textContent))
    assert.ok(importPreviewCells.includes('0.0012'))
    assert.ok(importPreviewCells.includes('0.125'))
    assert.ok(!importPreviewCells.includes('0.1250'))
    await screenshot('import-preview')
    await click('确认导入 1 件货品')
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'import confirmation dialog')
    await click('确认导入')
    await waitFor(() => !document.querySelector('.transfer-dialog'), 'import confirmed')
    await idle()
    const imported = (await handlers.get('goods:list')(authenticatedEvent)).filter((item) => item.articleNumber === '000TEST')
    assert.equal(imported.length, 1)
    assert.equal(imported[0].stock, 11)
    assert.equal(imported[0].colors[0].unitPrice, 8.88)
    await search('000TEST')
    await idle()
    assert.equal(await evaluate(() => document.querySelectorAll('.goods-card').length), 1)
  })

  await check('import previews old/new values, updates by article and color code, appends colors, and skips unchanged rows', async () => {
    window.setContentSize(1440, 1000)
    await delay(80)
    const original = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.articleNumber === '000TEST')
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.readFile(join(artifacts, 'import-template.xlsx'))
    const sheet = workbook.getWorksheet('货品数据')
    sheet.addRow(['000TEST', '批量导入测试', null, 8.88, '100*100*0.12', 12, 0.125, '000TEST-01', '深红色', '#CC0000', null, 9])
    sheet.addRow(['000TEST', '批量导入测试', null, 8.88, '100*100*0.12', 12, 0.125, '000TEST-02', '蓝色', '#0000FF', null, 6])
    sheet.addRow(['000TEST', '批量导入测试', null, 8.88, '100*100*0.12', 12, 0.125, '000TEST-03', '白色', '#FFFFFF', null, 2])
    sheet.addRow(['IMPORT-NEW', '新增货品', null, 12, '100*100*200', 12, 3, 'IMPORT-NEW-01', '黑色', '#000000', null, 1])
    openPath = join(artifacts, 'import-update.xlsx')
    await workbook.xlsx.writeFile(openPath)
    await click('批量导入')
    await click('选择 Excel 文件')
    await waitFor(() => document.querySelectorAll('[data-import-action]').length === 4, 'update preview')
    assert.deepEqual(await evaluate(() => [...document.querySelectorAll('[data-import-action]')].map((row) => row.dataset.importAction)), ['update', 'unchanged', 'create-color', 'create-goods'])
    assert.deepEqual(await evaluate(() => [...document.querySelectorAll('[data-import-action="update"] .import-changed')].map((cell) => cell.textContent)), ['红色 → 更新为深红色', '#FF0000 → 更新为#CC0000', '5 → 更新为9'])
    assert.match(await evaluate(() => document.querySelector('.import-body').textContent), /新增 1 件货品、2 种颜色.*更新 1 件货品、1 种颜色.*跳过 1 行/)
    assert.deepEqual((await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.id === original.id), original)
    await screenshot('import-update-preview')
    await evaluate(() => { document.querySelector('.import-table-wrap').scrollLeft = 700 })
    await screenshot('import-update-color-changes')
    await click('确认导入 2 件货品')
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'import confirmation dialog')
    await click('确认导入')
    await waitFor(() => !document.querySelector('.transfer-dialog'), 'update import confirmed')
    await idle()
    const updated = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.id === original.id)
    assert.equal(updated.stock, 17)
    assert.equal(updated.colors.length, 3)
    assert.equal(updated.colors[0].id, original.colors[0].id)
    assert.equal(updated.colors[0].colorName, '深红色')
    assert.deepEqual(updated.colors[1], original.colors[1])
    assert.equal(updated.colors[2].code, '000TEST-03')
    const beforeRepeat = await handlers.get('goods:list')(authenticatedEvent)
    await click('批量导入')
    await click('选择 Excel 文件')
    await waitFor(() => document.querySelectorAll('[data-import-action="unchanged"]').length === 4, 'unchanged import preview')
    assert.equal(await evaluate(() => document.querySelector('.transfer-dialog .dialog-footer .primary').disabled), true)
    assert.match(await evaluate(() => document.querySelector('.import-body').textContent), /全部数据无变化，无需导入/)
    assert.deepEqual(await handlers.get('goods:list')(authenticatedEvent), beforeRepeat)
    await screenshot('import-unchanged-preview')
    await evaluate(() => document.querySelector('[aria-label="关闭导入弹窗"]').click())
  })

  await check('import instructions collapse for preview and the table fills the available height at desktop sizes', async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('货品数据')
    sheet.addRow(['货号', '颜色编码', '颜色缩略图'])
    const id = workbook.addImage({ buffer: sampleImage, extension: 'png' })
    for (let index = 0; index < 8; index++) {
      sheet.addRow(['LAYOUT-PREVIEW', `LAYOUT-PREVIEW-${index}`])
      sheet.addImage(id, { tl: { col: 2.1, row: index + 1.1 }, ext: { width: 60, height: 40 } })
    }
    openPath = join(artifacts, 'import-layout.xlsx')
    await workbook.xlsx.writeFile(openPath)
    window.setContentSize(1000, 700)
    await click('批量导入')
    assert.equal(await evaluate(() => document.querySelector('.import-instructions').open), false)
    await evaluate(() => document.querySelector('.import-instructions summary').click())
    await waitFor(() => document.querySelector('.import-instructions').open, 'import instructions expanded')
    await click('选择 Excel 文件')
    await waitFor(() => document.querySelectorAll('[data-import-action]').length === 8, 'layout import preview')
    assert.equal(await evaluate(() => document.querySelector('.import-instructions').open), false)
    const measure = () => evaluate(() => {
      const area = document.querySelector('.import-table-wrap').getBoundingClientRect()
      const rows = [...document.querySelectorAll('.transfer-import-table tbody tr')].map((row) => row.getBoundingClientRect())
      return { height: area.height, visible: rows.filter((row) => row.top >= area.top && row.bottom <= area.bottom).length, footerBottom: document.querySelector('.dialog-footer').getBoundingClientRect().bottom, viewportHeight: innerHeight }
    })
    let size = await measure()
    assert.ok(size.visible >= 2, JSON.stringify(size))
    assert.ok(size.footerBottom <= size.viewportHeight)
    await screenshot('import-collapsed-1000x700')
    window.setContentSize(1440, 1000)
    await delay(80)
    size = await measure()
    assert.ok(size.visible >= 3, JSON.stringify(size))
    await screenshot('import-collapsed-1440x1000')
    const headers = await evaluate(() => [...document.querySelectorAll('.transfer-import-table th')].map((cell) => cell.textContent))
    assert.equal(headers[headers.indexOf('货品名称') + 1], '货品主图')
    assert.equal(headers[headers.indexOf('颜色色值') + 1], '颜色缩略图')
    await evaluate(() => document.querySelector('.import-instructions summary').click())
    await waitFor(() => document.querySelector('.import-instructions').open, 'instructions can reopen during preview')
    await evaluate(() => document.querySelector('[aria-label="关闭导入弹窗"]').click())
  })

  let imageImportBytes
  let imageImportOriginal
  await check('image import previews floating main and color pictures, extracts center colors, and saves through real IPC', async () => {
    const dataUrl = await evaluate(() => {
      const canvas = document.createElement('canvas'); canvas.width = 120; canvas.height = 80
      const context = canvas.getContext('2d')
      context.fillStyle = '#FFFFFF'; context.fillRect(0, 0, 120, 80)
      context.fillStyle = '#C81020'; context.fillRect(30, 20, 60, 40)
      return canvas.toDataURL('image/png')
    })
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('货品数据')
    sheet.addRow(['货号', '颜色编码', '货品主图', '颜色缩略图', '颜色色值', '颜色名称'])
    sheet.addRow(['PICTURE-UI', 'PICTURE-UI-A'])
    sheet.addRow(['PICTURE-UI', 'PICTURE-UI-B', null, null, '#0000FF', '手动蓝色'])
    const id = workbook.addImage({ base64: dataUrl, extension: 'png' })
    for (const [col, row] of [[2.1, 2.1], [3.1, 1.1], [3.1, 2.1]]) sheet.addImage(id, { tl: { col, row }, ext: { width: 80, height: 60 } })
    imageImportBytes = Buffer.from(await workbook.xlsx.writeBuffer())
    openPath = join(artifacts, 'import-pictures.xlsx')
    await writeFile(openPath, imageImportBytes)
    const files = (await readdir(join(directory, 'goods-images'))).sort()
    await click('批量导入')
    await click('选择 Excel 文件')
    await waitFor(() => document.querySelectorAll('[data-import-action="create-goods"]').length === 2, 'picture import preview')
    assert.equal(await evaluate(() => document.querySelectorAll('.import-image-preview').length), 4)
    await evaluate(() => { const table = document.querySelector('.import-table-wrap'); table.scrollLeft = table.scrollWidth })
    await waitFor(() => [...document.querySelectorAll('.import-image-preview')].every((image) => image.complete && image.naturalWidth > 0), 'all imported image thumbnails render')
    assert.match(await evaluate(() => document.querySelector('.transfer-import-table').textContent), /#C81020.*火砖红色|火砖红色.*#C81020/)
    assert.deepEqual((await readdir(join(directory, 'goods-images'))).sort(), files)
    assert.equal((await handlers.get('goods:list')(authenticatedEvent)).some((goods) => goods.articleNumber === 'PICTURE-UI'), false)
    await screenshot('import-pictures-preview')
    await click('确认导入 1 件货品')
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'import confirmation dialog')
    await click('确认导入')
    await waitFor(() => !document.querySelector('.transfer-dialog'), 'picture import confirmed')
    await idle()
    imageImportOriginal = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.articleNumber === 'PICTURE-UI')
    assert.ok(imageImportOriginal.imageUrl)
    assert.ok(imageImportOriginal.colors.every((color) => color.imageUrl))
    assert.equal(imageImportOriginal.colors[0].colorHex, '#C81020')
    assert.equal(imageImportOriginal.colors[0].colorHexSource, 'auto')
    assert.equal(imageImportOriginal.colors[0].colorNameSource, 'auto')
    assert.equal(imageImportOriginal.colors[1].colorHex, '#0000FF')
    assert.equal(imageImportOriginal.colors[1].colorName, '手动蓝色')
    for (const url of [imageImportOriginal.imageUrl, ...imageImportOriginal.colors.map((color) => color.imageUrl)]) assert.equal((await net.fetch(url)).ok, true)
  })

  await check('identical picture reimports skip writes and picture-only replacements show old and new thumbnails', async () => {
    const before = (await readdir(join(directory, 'goods-images'))).sort()
    await click('批量导入')
    await click('选择 Excel 文件')
    await waitFor(() => document.querySelectorAll('[data-import-action="unchanged"]').length === 2, 'unchanged pictures')
    assert.equal(await evaluate(() => document.querySelector('.transfer-dialog .dialog-footer .primary').disabled), true)
    assert.deepEqual((await readdir(join(directory, 'goods-images'))).sort(), before)
    await evaluate(() => document.querySelector('[aria-label="关闭导入弹窗"]').click())
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('货品数据')
    sheet.addRow(['货号', '颜色编码', '货品主图', '颜色缩略图'])
    sheet.addRow(['PICTURE-UI', 'PICTURE-UI-B'])
    const id = workbook.addImage({ buffer: sampleImage, extension: 'png' })
    for (const col of [2.1, 3.1]) sheet.addImage(id, { tl: { col, row: 1.1 }, ext: { width: 60, height: 40 } })
    openPath = join(artifacts, 'import-replace-pictures.xlsx')
    await workbook.xlsx.writeFile(openPath)
    await click('批量导入')
    await click('选择 Excel 文件')
    await waitFor(() => document.querySelectorAll('[data-import-action="update"]').length === 1, 'picture-only update preview')
    assert.equal(await evaluate(() => document.querySelectorAll('.import-changed .import-image-preview').length), 4)
    await evaluate(() => { const table = document.querySelector('.import-table-wrap'); table.scrollLeft = table.scrollWidth })
    await waitFor(() => [...document.querySelectorAll('.import-image-preview')].every((image) => image.complete && image.naturalWidth > 0), 'old and new pictures load')
    await screenshot('import-picture-replacement')
    await click('确认导入 1 件货品')
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'import confirmation dialog')
    await click('确认导入')
    await waitFor(() => !document.querySelector('.transfer-dialog'), 'picture-only update confirmed')
    await idle()
    const saved = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.id === imageImportOriginal.id)
    assert.notEqual(saved.imageUrl, imageImportOriginal.imageUrl)
    assert.notEqual(saved.colors[1].imageUrl, imageImportOriginal.colors[1].imageUrl)
    assert.equal(saved.colors[1].colorHex, '#0000FF')
    assert.equal(saved.colors[1].colorName, '手动蓝色')
    assert.deepEqual(saved.colors[0], imageImportOriginal.colors[0])
    const filePath = (url) => join(directory, 'goods-images', new URL(url).pathname.slice(1))
    await assert.rejects(access(filePath(imageImportOriginal.imageUrl)))
    await assert.rejects(access(filePath(imageImportOriginal.colors[1].imageUrl)))
  })

  await check('existing color-dimension Excel exports import their embedded pictures into new goods', async () => {
    const { documentWorkbook } = await server.ssrLoadModule('/src/main/goods-transfer-document.ts')
    const prepared = await transferModule.prepareExportDocument({ goodsIds: [imageImportOriginal.id], dimension: 'color', format: 'xlsx', fields: ['articleNumber', 'code', 'imageUrl', 'colorImageUrl', 'colorHex'] }, { goods: await handlers.get('goods:list')(authenticatedEvent), loadImage: explicitLocalImageLoader })
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(await documentWorkbook(prepared.document))
    const sheet = workbook.getWorksheet('货品数据')
    for (let row = 2; row <= sheet.rowCount; row++) {
      sheet.getCell(row, 1).value = 'PICTURE-ROUNDTRIP'
      sheet.getCell(row, 2).value = `PICTURE-ROUNDTRIP-${row}`
    }
    openPath = join(artifacts, 'import-exported-pictures.xlsx')
    await workbook.xlsx.writeFile(openPath)
    await click('批量导入')
    await click('选择 Excel 文件')
    await waitFor(() => document.querySelectorAll('[data-import-action="create-goods"]').length === 2, 'exported picture import preview')
    await click('确认导入 1 件货品')
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'import confirmation dialog')
    await click('确认导入')
    await waitFor(() => !document.querySelector('.transfer-dialog'), 'exported picture import confirmed')
    await idle()
    const imported = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.articleNumber === 'PICTURE-ROUNDTRIP')
    assert.ok(imported.imageUrl)
    assert.ok(imported.colors.every((color) => color.imageUrl))
    await handlers.get('goods:remove')(authenticatedEvent, imported.id)
  })

  await check('real image decoder supports PNG JPEG GIF and WebP, handles transparency, and rejects corrupt images', async () => {
    const { createImportImageInspector } = await server.ssrLoadModule('/src/main/local-import-inspector.ts')
    const inspector = createImportImageInspector()
    try {
      const webp = await evaluate(() => {
        const canvas = document.createElement('canvas'); canvas.width = 4; canvas.height = 4
        const context = canvas.getContext('2d'); context.fillStyle = '#000000'; context.fillRect(0, 0, 4, 4)
        return canvas.toDataURL('image/webp', 1).split(',')[1]
      })
      const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
      for (const [extension, data] of [['png', sampleImage], ['jpeg', nativeImage.createFromBuffer(sampleImage).toJPEG(95)], ['gif', gif], ['webp', Buffer.from(webp, 'base64')]]) {
        const inspected = await inspector.inspect(data, extension)
        assert.ok(inspected.thumbnail.startsWith('data:image/png;base64,'))
        if (extension === 'png') assert.equal(inspected.hex, '#FF0000')
        if (extension === 'webp') assert.equal(inspected.hex, '#000000')
        if (extension === 'gif') assert.equal(inspected.hex, null)
      }
      const workbook = new ExcelJS.Workbook()
      const sheet = workbook.addWorksheet('货品数据')
      sheet.addRow(['货号', '颜色编码', '颜色色值', '颜色缩略图'])
      sheet.addRow(['BROKEN-PICTURE', 'BROKEN-PICTURE-A', '#000000'])
      const id = workbook.addImage({ buffer: Buffer.from('broken png'), extension: 'png' })
      sheet.addImage(id, { tl: { col: 3.1, row: 1.1 }, ext: { width: 20, height: 20 } })
      const { parseImport } = await server.ssrLoadModule('/tests/helpers/in-process-local.ts')
      const parsed = await parseImport(Buffer.from(await workbook.xlsx.writeBuffer()))
      assert.equal(parsed.preview.issues.length, 1)
      assert.equal(parsed.preview.issues[0].row, 2)
    } finally { inspector.close() }
    await handlers.get('goods:remove')(authenticatedEvent, imageImportOriginal.id)
  })

  await check('automatic color follows uploads and paste, preserves transparency, and stays automatic after saving', async () => {
    await newColorForm('CENTER-COLOR-UI')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值"]').value), '#000000')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色名称"]').value), '黑色')
    await uploadColorImage('#C81020')
    await waitFor(() => document.querySelector('[aria-label="色值"]').value === '#C81020', 'center color extracted instead of dominant white background')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色名称"]').value), '火砖红色')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值来源"]').textContent), '自动生成')
    await uploadColorImage('#0055FF')
    await waitFor(() => document.querySelector('[aria-label="色值"]').value === '#0055FF', 'non-black automatic color follows the new image')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色名称"]').value), '道奇蓝色')
    await setInput('[aria-label="色值"]', '#123456')
    await uploadColorImage('#0055FF')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值"]').value), '#123456')
    await setInput('[aria-label="色值"]', '#000000')
    await restoreAutomaticColor()
    await uploadColorImage('#C81020', { transparent: true })
    await waitFor(() => !document.querySelector('.goods-dialog button[type="submit"]').disabled, 'transparent extraction finished')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值"]').value), '#000000')
    await uploadColorImage('#0055FF', { paste: true })
    await waitFor(() => document.querySelector('[aria-label="色值"]').value === '#0055FF', 'paste center color extracted')
    await screenshot('color-center-extraction')
    await click('保存货品')
    await waitFor(() => !document.querySelector('.goods-dialog[open]'), 'extracted color saved')
    await idle()
    const saved = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.articleNumber === 'CENTER-COLOR-UI')
    assert.equal(saved.colors[0].colorHex, '#0055FF')
    assert.equal(saved.colors[0].colorHexSource, 'auto')
    assert.equal(saved.colors[0].colorName, '道奇蓝色')
    assert.equal(saved.colors[0].colorNameSource, 'auto')
    assert.ok(saved.colors[0].imageUrl)
    await search('CENTER-COLOR-UI')
    await idle()
    await click('编辑')
    await waitFor(() => !!document.querySelector('.color-editor-item'), 'automatic color reopened')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值来源"]').textContent), '自动生成')
    await uploadColorImage('#C81020')
    await waitFor(() => document.querySelector('[aria-label="色值"]').value === '#C81020', 'saved automatic color follows replacement image')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色名称"]').value), '火砖红色')
    await evaluate(() => document.querySelector('[aria-label="关闭弹窗"]').click())
    await handlers.get('goods:remove')(authenticatedEvent, saved.id)
    await search('000TEST')
    await idle()
  })

  await check('manual color names survive image changes and reopening; automatic names follow typed hex values', async () => {
    await newColorForm('MANUAL-NAME-UI')
    await setInput('[aria-label="色值"]', '#FF0000')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色名称"]').value), '红色')
    await setInput('[aria-label="色值"]', '#0000FF')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色名称"]').value), '蓝色')
    await restoreAutomaticColor()
    await setInput('[aria-label="颜色名称"]', '客户指定蓝')
    await uploadColorImage('#C81020')
    await waitFor(() => document.querySelector('[aria-label="色值"]').value === '#C81020', 'manual name does not block automatic hex')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色名称"]').value), '客户指定蓝')
    await click('保存货品')
    await waitFor(() => !document.querySelector('.goods-dialog[open]'), 'manual name saved')
    await idle()
    const saved = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.articleNumber === 'MANUAL-NAME-UI')
    assert.equal(saved.colors[0].colorName, '客户指定蓝')
    assert.equal(saved.colors[0].colorNameSource, 'input')
    await search('MANUAL-NAME-UI')
    await idle()
    await click('编辑')
    await waitFor(() => !!document.querySelector('.color-editor-item'), 'manual name reopened')
    await uploadColorImage('#0055FF')
    await waitFor(() => document.querySelector('[aria-label="色值"]').value === '#0055FF', 'saved hex stays automatic independently of manual name')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色名称"]').value), '客户指定蓝')
    await screenshot('color-name-manual-preserved')
    await evaluate(() => document.querySelector('[aria-label="关闭弹窗"]').click())
    await handlers.get('goods:remove')(authenticatedEvent, saved.id)
    await search('000TEST')
    await idle()
  })

  await check('header reset icon confirms restoring both automatic sources, including a manual name alone', async () => {
    await newColorForm('RESET-AUTO-UI')
    const initialRowHeight = await evaluate(() => document.querySelector('.color-editor-row').getBoundingClientRect().height)
    await setInput('[aria-label="色值"]', '#FF0000')
    await setInput('[aria-label="颜色名称"]', '客户指定红')
    const layout = await evaluate(() => {
      const reset = document.querySelector('.color-auto-reset')
      const close = document.querySelector('[aria-label="删除颜色1"]')
      const resetBounds = reset.getBoundingClientRect()
      const closeBounds = close.getBoundingClientRect()
      return {
        sameActions: reset.parentElement === close.parentElement && !!reset.closest('.color-item-heading'),
        iconOnly: reset.textContent.trim() === '' && !!reset.querySelector('svg'),
        nextToClose: resetBounds.right <= closeBounds.left && Math.abs(resetBounds.top - closeBounds.top) < 1,
        rowHeight: document.querySelector('.color-editor-row').getBoundingClientRect().height,
        fieldButtons: document.querySelectorAll('.color-editor-row button').length
      }
    })
    assert.equal(layout.sameActions && layout.iconOnly && layout.nextToClose, true)
    assert.equal(layout.fieldButtons, 0)
    assert.equal(layout.rowHeight, initialRowHeight)
    await screenshot('color-reset-icon')
    await restoreAutomaticColor({ confirm: false })
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'restore confirmation dialog')
    assert.match(await evaluate(() => document.querySelector('.confirm-dialog #confirm-dialog-message').textContent), /恢复.*名称.*色值/)
    await evaluate(() => { document.querySelector('.confirm-dialog .dialog-footer .button:not(.primary)').click() })
    assert.equal(await evaluate(() => document.querySelector('.confirm-dialog') === null), true)
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值来源"]').textContent), '手动输入')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色名称"]').value), '客户指定红')
    await restoreAutomaticColor({ confirm: false })
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'restore confirmation dialog')
    await click('恢复自动匹配')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值"]').value), '#FF0000')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色名称"]').value), '红色')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值来源"]').textContent), '自动生成')
    assert.match(await evaluate(() => document.querySelector('[aria-label="颜色名称来源"]').textContent), /自动命名/)
    assert.equal(await evaluate(() => !!document.querySelector('.color-auto-reset')), false)
    await setInput('[aria-label="颜色名称"]', '只修改名称')
    await restoreAutomaticColor()
    assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色名称"]').value), '红色')
    await click('保存货品')
    await waitFor(() => !document.querySelector('.goods-dialog[open]'), 'restored automatic sources saved')
    await idle()
    const saved = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.articleNumber === 'RESET-AUTO-UI')
    assert.equal(saved.colors[0].colorHexSource, 'auto')
    assert.equal(saved.colors[0].colorNameSource, 'auto')
    await search('RESET-AUTO-UI')
    await idle()
    await click('编辑')
    await waitFor(() => !!document.querySelector('.color-editor-item'), 'restored automatic color reopened')
    await uploadColorImage('#0055FF')
    await waitFor(() => document.querySelector('[aria-label="色值"]').value === '#0055FF', 'restored hex follows thumbnail')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色名称"]').value), '道奇蓝色')
    await evaluate(() => document.querySelector('[aria-label="关闭弹窗"]').click())
    await handlers.get('goods:remove')(authenticatedEvent, saved.id)
    await search('000TEST')
    await idle()
  })

  await check('manually entered or picked black stays locked after saving and can return to automatic mode', async () => {
    await newColorForm('MANUAL-BLACK-UI')
    await setInput('[aria-label="色值"]', '#123456')
    await setInput('[aria-label="色值"]', '#000000')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值来源"]').textContent), '手动输入')
    await uploadColorImage('#C81020')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值"]').value), '#000000')
    await click('保存货品')
    await waitFor(() => !document.querySelector('.goods-dialog[open]'), 'manual black saved')
    await idle()
    let saved = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.articleNumber === 'MANUAL-BLACK-UI')
    assert.equal(saved.colors[0].colorHexSource, 'input')
    await search('MANUAL-BLACK-UI')
    await idle()
    await click('编辑')
    await waitFor(() => !!document.querySelector('.color-editor-item'), 'manual black reopened')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值来源"]').textContent), '手动输入')
    await uploadColorImage('#0055FF')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值"]').value), '#000000')
    await restoreAutomaticColor()
    await evaluate(() => {
      const picker = document.querySelector('[aria-label="选择颜色"]')
      picker.addEventListener('click', (event) => event.preventDefault(), { once: true })
      picker.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值来源"]').textContent), '自动生成', 'opening the picker without choosing keeps automatic mode')
    await evaluate(() => {
      const picker = document.querySelector('[aria-label="选择颜色"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(picker, '#112233')
      picker.dispatchEvent(new Event('input', { bubbles: true }))
    })
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值来源"]').textContent), '手动选色')
    await uploadColorImage('#C81020')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值"]').value), '#112233')
    await screenshot('color-source-manual-black')
    await click('保存货品')
    await waitFor(() => !document.querySelector('.goods-dialog[open]'), 'picker black saved')
    await idle()
    saved = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.articleNumber === 'MANUAL-BLACK-UI')
    assert.equal(saved.colors[0].colorHexSource, 'picker')
    await click('编辑')
    await waitFor(() => !!document.querySelector('.color-editor-item'), 'picker source reopened')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值来源"]').textContent), '手动选色')
    await restoreAutomaticColor()
    await uploadColorImage('#0055FF')
    await waitFor(() => document.querySelector('[aria-label="色值"]').value === '#0055FF', 'restored automatic mode follows new image')
    assert.equal(await evaluate(() => document.querySelector('[aria-label="色值来源"]').textContent), '自动生成')
    await evaluate(() => document.querySelector('[aria-label="关闭弹窗"]').click())
    await handlers.get('goods:remove')(authenticatedEvent, saved.id)
    await search('000TEST')
    await idle()
  })

  await check('pending extraction blocks saving and cannot overwrite manual edits, newer images, or removed images', async () => {
    await newColorForm('CENTER-COLOR-RACE')
    await evaluate(() => {
      window.__originalCreateImageBitmap = window.createImageBitmap
      window.__colorDecodeJobs = []
      window.createImageBitmap = (...args) => new Promise((resolve, reject) => {
        window.__colorDecodeJobs.push(() => window.__originalCreateImageBitmap(...args).then(resolve, reject))
      })
    })
    const release = async (index) => {
      await evaluate(async (index) => { await window.__colorDecodeJobs[index]() }, index)
      await delay(40)
    }
    try {
      await uploadColorImage('#C81020')
      assert.equal(await evaluate(() => document.querySelector('.goods-dialog button[type="submit"]').disabled), true)
      await setInput('[aria-label="色值"]', '#112233')
      assert.equal(await evaluate(() => document.querySelector('.goods-dialog button[type="submit"]').disabled), false)
      await release(0)
      assert.equal(await evaluate(() => document.querySelector('[aria-label="色值"]').value), '#112233')
      await setInput('[aria-label="色值"]', '#000000')
      await restoreAutomaticColor()
      await uploadColorImage('#C81020')
      await uploadColorImage('#0055FF')
      await release(2)
      await waitFor(() => document.querySelector('[aria-label="色值"]').value === '#0055FF', 'latest upload extracted first')
      await release(1)
      assert.equal(await evaluate(() => document.querySelector('[aria-label="色值"]').value), '#0055FF')
      await setInput('[aria-label="色值"]', '#000000')
      await restoreAutomaticColor()
      await uploadColorImage('#C81020')
      await evaluate(() => document.querySelector('.color-image-actions .danger').click())
      assert.equal(await evaluate(() => document.querySelector('.goods-dialog button[type="submit"]').disabled), false)
      await release(3)
      assert.equal(await evaluate(() => document.querySelector('[aria-label="色值"]').value), '#000000')
      assert.equal(await evaluate(() => !!document.querySelector('.color-image-preview img')), false)
      await uploadColorImage('#C81020')
      await setInput('[aria-label="颜色名称"]', '正在取色时填写的名称')
      assert.equal(await evaluate(() => document.querySelector('.goods-dialog button[type="submit"]').disabled), true)
      await release(4)
      await waitFor(() => document.querySelector('[aria-label="色值"]').value === '#C81020', 'manual naming during extraction still allows automatic hex')
      assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色名称"]').value), '正在取色时填写的名称')
      await uploadColorImage('#0055FF')
      await evaluate(() => document.querySelector('[aria-label="关闭弹窗"]').click())
      await release(5)
      assert.equal(await evaluate(() => !!document.querySelector('.goods-dialog[open]')), false)
    } finally {
      await evaluate(() => { window.createImageBitmap = window.__originalCreateImageBitmap; delete window.__originalCreateImageBitmap; delete window.__colorDecodeJobs })
    }
  })

  await check('transfer dialogs keep actions visible in a narrow window', async () => {
    window.setContentSize(390, 640)
    await click('批量导出')
    await waitFor(() => document.querySelector('.transfer-goods-list input'), 'narrow export')
    const bounds = await evaluate(() => {
      const box = document.querySelector('.transfer-dialog .dialog-footer').getBoundingClientRect()
      return { bottom: box.bottom, right: box.right, width: innerWidth, height: innerHeight }
    })
    assert.ok(bounds.bottom <= bounds.height && bounds.right <= bounds.width)
    await screenshot('export-narrow')
    await evaluate(() => document.querySelector('[aria-label="关闭导出弹窗"]').click())
    await click('批量导入')
    await screenshot('import-narrow')
    await evaluate(() => document.querySelector('[aria-label="关闭导入弹窗"]').click())
  })

  await check('goods and color forms align fields, put images first and show delayed accessible help', async () => {
    window.setContentSize(1440, 1000)
    await delay(80)
    await click('列表')
    await idle()
    await search('')
    await idle()
    await newColorForm('FORM-LAYOUT-UI')
    await delay(350)
    async function assertLayout(columns) {
      const layout = await evaluate(() => {
        const rect = (node) => {
          const { left, top, right, bottom, width, height } = node.getBoundingClientRect()
          return { left, top, right, bottom, width, height }
        }
        const item = document.querySelector('.color-editor-item')
        const grid = item.querySelector('.color-editor-row')
        const fields = [...grid.querySelectorAll(':scope > .field')]
        return {
          basic: [...document.querySelectorAll('.basic-fields > .field > input')].map(rect),
          color: fields.map((field) => rect(field.querySelector(':scope > input, :scope > .color-input'))),
          image: rect(item.querySelector('.color-image-picker')),
          grid: rect(grid),
          columns: getComputedStyle(grid).gridTemplateColumns.split(' ').length,
          helpParagraphs: document.querySelectorAll('.goods-dialog .form-help:not([role="status"]), .goods-dialog .form-image-note').length,
          hexWidth: grid.querySelector('[aria-label="色值"]').getBoundingClientRect().width,
          overflow: document.querySelector('.dialog-body').scrollWidth > document.querySelector('.dialog-body').clientWidth,
          compactImage: item.querySelector('.color-image-picker').getBoundingClientRect().height
        }
      })
      assert.equal(layout.basic.length, 4)
      assert.equal(layout.color.length, 6)
      assert.equal(layout.columns, columns)
      for (const fields of [layout.basic, layout.color]) {
        assert.ok(fields.every((field) => Math.abs(field.width - fields[0].width) < 1), JSON.stringify(layout))
        assert.ok(fields.every((field) => field.height === 38), JSON.stringify(layout))
      }
      assert.ok(layout.image.bottom <= layout.grid.top, JSON.stringify(layout))
      assert.ok(layout.color.every((field, i) => Math.abs(field.top - layout.color[Math.floor(i / columns) * columns].top) < 1), JSON.stringify(layout))
      assert.equal(layout.helpParagraphs, 0)
      assert.equal(layout.overflow, false)
      assert.ok(layout.compactImage <= 80 && layout.hexWidth > 65, JSON.stringify(layout))
    }
    await assertLayout(3)
    await evaluate(() => { document.querySelector('.dialog-body').scrollTop = 0 })
    await screenshot('form-aligned-new')
    // A short hover does not open help; a sustained hover does.
    const point = await evaluate(() => {
      const hint = document.querySelector('[aria-label="箱规（cm）说明"]')
      hint.scrollIntoView({ block: 'center' })
      const box = hint.getBoundingClientRect()
      return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }
    })
    await mouse('mouseMove', { x: 20, y: 20 })
    await mouse('mouseMove', point)
    await delay(100)
    assert.equal(await evaluate(() => !!document.querySelector('[role="tooltip"]')), false)
    await waitFor(() => document.querySelector('[role="tooltip"]')?.textContent.includes('批量装货'), 'delayed packaging help')
    assert.equal(await evaluate(() => document.querySelector('[role="tooltip"]').closest('dialog') === document.querySelector('.goods-dialog')), true)
    await screenshot('form-delayed-help')
    await shortcut('Escape', [])
    assert.equal(await evaluate(() => !!document.querySelector('[role="tooltip"]')), false)
    assert.equal(await evaluate(() => !!document.querySelector('.goods-dialog[open]')), true)
    // Focus events require a visible Electron window.
    window.setContentSize(390, 700)
    window.show()
    window.focus()
    window.webContents.focus()
    await delay(80)
    await assertLayout(2)
    await evaluate(() => {
      const hint = document.querySelector('[aria-label="色值说明"]')
      hint.scrollIntoView({ block: 'center' })
      hint.focus({ preventScroll: true })
    })
    await waitFor(() => !!document.querySelector('[role="tooltip"]'), 'focused color help')
    const tooltip = await evaluate(() => {
      const hint = document.querySelector('[aria-label="色值说明"]')
      const tooltip = document.querySelector('[role="tooltip"]')
      const { left, top, right, bottom } = tooltip.getBoundingClientRect()
      return { left, top, right, bottom, width: innerWidth, height: innerHeight, described: hint.getAttribute('aria-describedby') === tooltip.id,
        visible: !!document.elementFromPoint(left + 12, top + 12)?.closest('[role="tooltip"]') }
    })
    assert.equal(tooltip.described && tooltip.visible, true)
    assert.ok(tooltip.left >= 0 && tooltip.top >= 0 && tooltip.right <= tooltip.width && tooltip.bottom <= tooltip.height, JSON.stringify(tooltip))
    await screenshot('form-narrow-help')
    await shortcut('Escape', [])
    await evaluate(() => { document.activeElement.blur(); document.querySelector('.color-editor-item').scrollIntoView({ block: 'start' }) })
    await screenshot('form-aligned-colors-narrow')
    await uploadColorImage('#C81020')
    await waitFor(() => document.querySelector('[aria-label="色值"]').value === '#C81020', 'layout form image extracted')
    window.setContentSize(1440, 1000)
    await delay(80)
    await assertLayout(3)
    await screenshot('form-image-first')
    await click('保存货品')
    await waitFor(() => !document.querySelector('.goods-dialog[open]'), 'layout goods saved')
    await idle()
    await search('FORM-LAYOUT-UI')
    await idle()
    await evaluate(() => [...document.querySelectorAll('.col-actions button')].find((button) => button.textContent.includes('编辑')).click())
    await waitFor(() => !!document.querySelector('.goods-dialog[open]'), 'layout goods edited')
    await assertLayout(3)
    assert.equal(await evaluate(() => document.querySelector('[aria-label="颜色编码"]').readOnly), true)
    await evaluate(() => { document.querySelector('.dialog-body').scrollTop = 0 })
    await screenshot('form-aligned-edit')
    await evaluate(() => document.querySelector('[aria-label="关闭弹窗"]').click())
    const saved = (await handlers.get('goods:list')(authenticatedEvent)).find((goods) => goods.articleNumber === 'FORM-LAYOUT-UI')
    await handlers.get('goods:remove')(authenticatedEvent, saved.id)
    await search('')
    await idle()
    window.setContentSize(1000, 700)
    await delay(80)
  })

  await check('sortable headers order the catalog by article number, stock, price and update time', async () => {
    const database = databaseModule.getDatabase()
    const articles = async () => evaluate(() => [...document.querySelectorAll('[data-goods-id] .cell-article')].map((node) => node.textContent.trim()))
    const sortState = async (name) => evaluate((name) => {
      const cell = [...document.querySelectorAll('.goods-table > thead th')].find((cell) => cell.textContent.includes(name))
      return cell ? cell.getAttribute('aria-sort') : null
    }, name)
    const clickSort = async (name) => {
      await evaluate((name) => {
        const cell = [...document.querySelectorAll('.goods-table > thead th')].find((cell) => cell.textContent.includes(name))
        const button = cell?.querySelector('button')
        if (!button) throw new Error(`Sortable header unavailable: ${name}`)
        button.click()
      }, name)
      await delay(150)
      await idle()
    }
    // The seeded catalog shares one update timestamp, so the id tiebreaker decides the order.
    const expected = (expression, direction) => database.prepare(
      `SELECT g.article_number FROM goods g WHERE instr(lower(g.article_number), 'ui-0') > 0 ORDER BY ${expression} ${direction}, g.id ${direction}`
    ).all().map((row) => row.article_number)
    const stockExpression = '(SELECT COALESCE(SUM(stock), 0) FROM goods_colors WHERE goods_id = g.id)'
    // Restrict the catalog to the seeded goods so other scenarios cannot change the rows.
    await search('UI-0')
    await idle()
    assert.equal(await sortState('货号'), 'none')
    await clickSort('货号')
    assert.equal(await sortState('货号'), 'ascending')
    assert.deepEqual(await articles(), expected('g.article_number COLLATE NOCASE', 'ASC').slice(0, 100))
    assert.deepEqual(requests[requests.length - 1].sort, { field: 'articleNumber', order: 'asc' })
    await clickSort('货号')
    assert.equal(await sortState('货号'), 'descending')
    assert.deepEqual(await articles(), expected('g.article_number COLLATE NOCASE', 'DESC').slice(0, 100))
    assert.deepEqual(requests[requests.length - 1].sort, { field: 'articleNumber', order: 'desc' })
    await clickSort('库存')
    assert.equal(await sortState('库存'), 'ascending')
    assert.equal(await sortState('货号'), 'none')
    assert.deepEqual(await articles(), expected(stockExpression, 'ASC').slice(0, 100))
    await clickSort('单价')
    assert.deepEqual(await articles(), expected('g.unit_price_cents', 'ASC').slice(0, 100))
    await clickSort('更新时间')
    assert.equal(await sortState('更新时间'), 'ascending')
    assert.deepEqual(await articles(), expected('g.updated_at', 'ASC').slice(0, 100))
    await clickSort('更新时间')
    assert.equal(await sortState('更新时间'), 'descending')
    assert.deepEqual(await articles(), expected('g.updated_at', 'DESC').slice(0, 100))
    assert.deepEqual(requests[requests.length - 1].sort, { field: 'updatedAt', order: 'desc' })
    await screenshot('goods-sorted')
    // A third click clears the sort and restores the default newest-first order.
    await clickSort('更新时间')
    assert.equal(await sortState('更新时间'), 'none')
    assert.deepEqual(await articles(), expected('g.updated_at', 'DESC').slice(0, 100))
    await search('')
    await idle()
  })

  await check('editing keeps the current page under an explicit sort and returns to the first page by default', async () => {
    const pageText = () => evaluate(() => document.querySelector('.pagination [aria-live="polite"]').textContent)
    const sortState = async (name) => evaluate((name) => {
      const cell = [...document.querySelectorAll('.goods-table > thead th')].find((cell) => cell.textContent.includes(name))
      return cell ? cell.getAttribute('aria-sort') : null
    }, name)
    const clickSort = async (name) => {
      await evaluate((name) => {
        const button = [...document.querySelectorAll('.goods-table > thead th')].find((cell) => cell.textContent.includes(name))?.querySelector('button')
        if (!button) throw new Error(`Sortable header unavailable: ${name}`)
        button.click()
      }, name)
      await delay(150)
      await idle()
    }
    const setPageSize = async (size) => {
      await evaluate((size) => {
        const select = document.querySelector('.page-size select')
        select.value = String(size)
        select.dispatchEvent(new Event('change', { bubbles: true }))
      }, size)
      await idle()
    }
    const saveStock = async () => {
      await evaluate(() => [...document.querySelectorAll('[data-goods-id] .col-actions button')].find((button) => button.textContent.trim() === '库存').click())
      await waitFor(() => !!document.querySelector('.stock-dialog[open]'), 'stock dialog opened')
      // 保存按钮在未改动时是禁用的，确保写入一个不同的值
      await evaluate(() => {
        const input = document.querySelector('.stock-field input')
        const next = input.value === '7' ? '8' : '7'
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, next)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await click('保存库存')
      await waitFor(() => !document.querySelector('.stock-dialog'), 'stock saved')
      await idle()
    }
    await search('UI-0')
    await idle()
    await setPageSize(5)
    for (let attempt = 0; attempt < 3 && (await sortState('货号')) !== 'ascending'; attempt++) await clickSort('货号')
    await click('下一页')
    await idle()
    assert.match(await pageText(), /第 2 \//)
    await saveStock()
    assert.match(await pageText(), /第 2 \//, 'explicit sort keeps the current page after saving')
    for (let attempt = 0; attempt < 3 && (await sortState('货号')) !== 'none'; attempt++) await clickSort('货号')
    assert.match(await pageText(), /第 1 \//)
    await click('下一页')
    await idle()
    assert.match(await pageText(), /第 2 \//)
    await saveStock()
    assert.match(await pageText(), /第 1 \//, 'default sort returns to the first page after saving')
    await setPageSize(10)
    await search('')
    await idle()
  })

  await check('settings gear opens a standalone full-page settings view and Escape restores trigger focus', async () => {
    window.setContentSize(800, 500)
    await delay(80)
    await evaluate(() => {
      const trigger = document.querySelector('[aria-label="打开全局设置"]')
      trigger.focus()
      trigger.click()
    })
    await waitFor(() => document.querySelector('.settings-page'), 'settings page open')
    assert.equal(await evaluate(() => document.querySelector('.settings-page').tagName), 'DIV')
    assert.equal(await evaluate(() => document.querySelector('.settings-page').getAttribute('aria-labelledby')), 'settings-title')
    assert.equal(await evaluate(() => document.querySelector('#settings-title').textContent), '全局设置')
    assert.equal(await evaluate(() => document.querySelector('.settings-page').textContent.includes('账户与登录')), true)
    assert.equal(await evaluate(() => document.querySelector('[role="switch"]#settings-login-toggle').getAttribute('aria-checked')), 'false')
    assert.equal(await evaluate(() => getComputedStyle(document.querySelector('.app-shell')).display), 'none')
    assert.equal(await evaluate(() => !!document.querySelector('dialog.settings-drawer')), false)
    const layout = await evaluate(() => {
      const page = document.querySelector('.settings-page')
      const body = document.querySelector('.settings-page-body')
      const navLabels = [...document.querySelectorAll('.settings-page-nav button')].map((button) => getComputedStyle(button).whiteSpace)
      const bounds = page.getBoundingClientRect()
      return { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom,
        viewportWidth: innerWidth, viewportHeight: innerHeight, scrollable: body.scrollHeight > body.clientHeight, navLabels }
    })
    assert.ok(Math.abs(layout.left) <= 1 && Math.abs(layout.right - layout.viewportWidth) <= 1 &&
      Math.abs(layout.top) <= 1 && Math.abs(layout.bottom - layout.viewportHeight) <= 1, JSON.stringify(layout))
    assert.equal(layout.scrollable, true)
    assert.ok(layout.navLabels.every((value) => value === 'nowrap'), JSON.stringify(layout.navLabels))

    // 导航切换高亮并滚动到对应区块
    await evaluate(() => [...document.querySelectorAll('.settings-page-nav button')].find((item) => item.textContent.includes('数据与远端服务')).click())
    await waitFor(() => document.querySelector('.settings-page-nav button[aria-current="true"]')?.textContent.includes('数据与远端服务'), 'remote nav highlighted')
    await evaluate(() => document.querySelector('.settings-page-nav button')?.click())
    await waitFor(() => document.querySelector('.settings-page-nav button[aria-current="true"]')?.textContent.includes('账户与登录'), 'account nav highlighted again')

    await screenshot('settings-page-800x500')
    window.setContentSize(1280, 800)
    await delay(100)
    await screenshot('settings-page-1280x800')
    const theme = nativeTheme.themeSource
    try {
      nativeTheme.themeSource = 'dark'
      await delay(120)
      await screenshot('settings-page-1280x800-dark')
    } finally {
      nativeTheme.themeSource = theme
      await delay(80)
    }
    window.setContentSize(800, 500)
    await delay(80)
    await shortcut('Escape', [])
    await waitFor(() => !document.querySelector('.settings-page'), 'settings page closed')
    assert.equal(await evaluate(() => getComputedStyle(document.querySelector('.app-shell')).display !== 'none'), true)
    await waitFor(() => document.activeElement?.getAttribute('aria-label') === '打开全局设置', 'settings trigger focus restored')

    // Cmd/Ctrl + , 快捷键重新打开独立设置页，返回按钮关闭
    await evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true, bubbles: true })))
    await waitFor(() => document.querySelector('.settings-page'), 'settings page reopened via shortcut')
    await evaluate(() => document.querySelector('[aria-label="关闭设置"]').click())
    await waitFor(() => !document.querySelector('.settings-page'), 'settings page closed via back button')
    window.setContentSize(1000, 700)
    await delay(80)
  })

  await check('first login enablement validates and saves credentials inline without leaving the workspace', async () => {
    // The earlier auth scenarios leave a configured account; reset only auth fixtures at the end of the suite.
    appStorage.database.exec('DELETE FROM auth_user; DELETE FROM app_settings;')
    const reloaded = new Promise((done) => window.webContents.once('did-finish-load', done))
    window.webContents.reload()
    await reloaded
    await idle()
    await evaluate(() => document.querySelector('[aria-label="打开全局设置"]').click())
    await waitFor(() => document.querySelector('.settings-page'), 'settings ready for first enablement')
    await waitFor(() => !!document.querySelector('[role="switch"]#settings-login-toggle'), 'settings snapshot loaded')
    const missingCredentials = await evaluate(() => window.settingsApi.update({ auth: { loginEnabled: true } }))
    assert.equal(missingCredentials.ok, false)
    assert.equal(missingCredentials.error.code, 'CREDENTIALS_NOT_SET')
    assert.equal(await evaluate(() => document.querySelector('[role="switch"]#settings-login-toggle').getAttribute('aria-checked')), 'false')
    await evaluate(() => document.querySelector('[role="switch"]#settings-login-toggle').click())
    await waitFor(() => !!document.querySelector('.settings-form'), 'first credential form')
    // 免登录首次开启不再预填 admin，避免默认账户名被直接保存
    const firstUsername = await evaluate(() => {
      const input = document.querySelector('.settings-form input[name="username"]')
      return { value: input.value, placeholder: input.placeholder }
    })
    assert.deepEqual(firstUsername, { value: '', placeholder: 'admin' })
    await click('保存并开启')
    await waitFor(() => document.querySelector('.settings-form')?.textContent.includes('用户名应为 1–64 个字符'), 'username required validation')
    assert.equal(await evaluate(() => document.activeElement?.getAttribute('name')), 'username', 'the first invalid field takes focus')
    await setInput('.settings-form input[name="username"]', 'settings-admin')
    await setInput('.settings-form input[name="password"]', '1234567')
    await setInput('.settings-form input[name="confirmPassword"]', '1234567')
    await click('保存并开启')
    await waitFor(() => document.querySelector('.settings-form')?.textContent.includes('密码长度应为 8–128 位'), 'short password validation')
    assert.equal(await evaluate(() => document.activeElement?.getAttribute('name')), 'password', 'password errors also take focus')
    await setInput('.settings-form input[name="password"]', UI_PASSWORD)
    await setInput('.settings-form input[name="confirmPassword"]', 'different-password')
    await click('保存并开启')
    await waitFor(() => document.querySelector('.settings-form')?.textContent.includes('两次输入的密码不一致'), 'password confirmation validation')
    assert.equal(await evaluate(() => document.activeElement?.id), 'settings-confirm-password', 'confirmation errors take focus')

    // ★6 服务端字段错误在忙碌状态解除后仍必须把焦点交给对应输入框。
    await setInput('.settings-form input[name="confirmPassword"]', UI_PASSWORD)
    injectedCredentialError = { code: 'VALIDATION', message: 'Injected server password error', path: 'password' }
    await click('保存并开启')
    await waitFor(() => {
      const input = document.querySelector('#settings-password')
      return document.querySelector('#settings-password-error')?.textContent.includes('Injected server password error') && !input.disabled
    }, 'server password error rendered after busy state')
    assert.equal(await evaluate(() => document.activeElement?.id), 'settings-password', 'server password errors take focus')
    assert.deepEqual(await evaluate(() => {
      const input = document.querySelector('#settings-password')
      return { invalid: input.getAttribute('aria-invalid'), describedBy: input.getAttribute('aria-describedby') }
    }), { invalid: 'true', describedBy: 'settings-password-rule settings-password-error' })

    await setInput('.settings-form input[name="password"]', UI_PASSWORD)
    await setInput('.settings-form input[name="confirmPassword"]', UI_PASSWORD)
    injectedCredentialError = { code: 'VALIDATION', message: 'Injected server confirmation error', path: 'confirmPassword' }
    await click('保存并开启')
    await waitFor(() => {
      const input = document.querySelector('#settings-confirm-password')
      return document.querySelector('#settings-confirm-password-error')?.textContent.includes('Injected server confirmation error') && !input.disabled
    }, 'server confirmation error rendered after busy state')
    assert.equal(await evaluate(() => document.activeElement?.id), 'settings-confirm-password', 'server confirmation errors take focus')
    assert.deepEqual(await evaluate(() => {
      const input = document.querySelector('#settings-confirm-password')
      return { invalid: input.getAttribute('aria-invalid'), describedBy: input.getAttribute('aria-describedby') }
    }), { invalid: 'true', describedBy: 'settings-confirm-password-error' })
    assert.equal(appStorage.database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count, 0, 'server field errors write no credentials')

    await setInput('.settings-form input[name="password"]', UI_PASSWORD)
    await setInput('.settings-form input[name="confirmPassword"]', UI_PASSWORD)
    await click('保存并开启')
    await waitFor(() => document.querySelector('[role="switch"]#settings-login-toggle')?.getAttribute('aria-checked') === 'true', 'login enabled from settings')
    await waitFor(() => !document.querySelector('.settings-form'), 'credential form closed after save')
    assert.equal(await evaluate(() => document.querySelector('.settings-account').textContent.includes('settings-admin')), true)
    const accountLine = await evaluate(() => {
      const section = document.querySelector('#settings-section-account')
      const action = section.querySelector('.settings-inline-action')
      const row = section.querySelector('.settings-row')
      return {
        label: action?.textContent.trim(),
        insideAccountLine: !!action?.closest('.settings-account'),
        afterRow: !!action && !!row && !!(row.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING)
      }
    })
    assert.deepEqual(accountLine, { label: '修改密码', insideAccountLine: true, afterRow: true })
    assert.equal(await evaluate(() => !!document.querySelector('.catalog-content')), true)
    assert.equal(await evaluate(() => !!document.querySelector('.topbar-logout')), true)
    const saved = await evaluate(() => window.settingsApi.get())
    assert.equal(saved.ok, true)
    assert.deepEqual(saved.value.auth, { loginEnabled: true, username: 'settings-admin', credentialConfigured: true })
    assert.equal(await evaluate((password) => document.body.textContent.includes(password), UI_PASSWORD), false)
    await screenshot('settings-login-enabled')
  })

  await check('password changes keep the username read-only and preserve current-password validation', async () => {
    const nextPassword = 'new-settings-password'
    const primaryWindow = window
    auxiliaryWindow = new BrowserWindow({
      width: 1000, height: 700, show: false, useContentSize: true,
      webPreferences: {
        preload: resolve(__dirname, '../out/preload/index.js'),
        partition: 'ims-catalog-ui',
        contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false
      }
    })
    auxiliaryWindow.webContents.on('console-message', (event) => {
      if (event.level === 'error' && !event.message.includes('Simulated page failure')) rendererErrors.push(event.message)
    })
    await auxiliaryWindow.loadFile(resolve(__dirname, '../out/renderer/index.html'))
    window = auxiliaryWindow
    try {
      await waitFor(() => !!document.querySelector('input[name="password"]'), 'second window requires login')
      assert.equal(await evaluate(() => !!document.querySelector('[aria-label="打开全局设置"]')), false)
      await loginWithPassword(UI_PASSWORD)
      await waitFor(() => !!document.querySelector('.catalog-content'), 'second window signed in')
    } finally {
      window = primaryWindow
    }

    await click('修改密码')
    await waitFor(() => document.querySelector('.settings-form h4')?.textContent === '修改密码', 'edit credential form')
    const usernameField = await evaluate(() => {
      const input = document.querySelector('.settings-form input[name="username"]')
      return { value: input.value, readOnly: input.readOnly, disabled: input.disabled }
    })
    assert.deepEqual(usernameField, { value: 'settings-admin', readOnly: false, disabled: false })
    await setInput('.settings-form input[name="currentPassword"]', 'wrong-current-password')
    await setInput('.settings-form input[name="password"]', nextPassword)
    await setInput('.settings-form input[name="confirmPassword"]', nextPassword)
    await click('保存修改')
    await waitFor(() => document.querySelector('.settings-form')?.textContent.includes('当前密码错误'), 'current password field error')
    assert.equal(await evaluate(() => document.querySelector('.settings-form input[name="username"]').value), 'settings-admin')
    assert.equal(await evaluate(() => document.querySelector('.settings-form input[name="currentPassword"]').value), 'wrong-current-password', 'current password is retained after failure')
    assert.equal(await evaluate(() => [...document.querySelectorAll('.settings-form input[name="password"], .settings-form input[name="confirmPassword"]')].every((input) => input.value === '')), true)
    await setInput('.settings-form input[name="currentPassword"]', UI_PASSWORD)
    await setInput('.settings-form input[name="password"]', nextPassword)
    await setInput('.settings-form input[name="confirmPassword"]', nextPassword)
    await click('保存修改')
    await waitFor(() => !document.querySelector('.settings-form'), 'password update saved')
    assert.deepEqual(await evaluate(() => window.authApi.getState()), { loginEnabled: true, username: 'settings-admin', signedIn: true })
    assert.equal(await evaluate(() => !!document.querySelector('.catalog-content')), true)
    const saved = await evaluate(() => window.settingsApi.get())
    assert.equal(saved.ok, true)
    assert.equal(saved.value.auth.username, 'settings-admin')
    assert.equal(await evaluate((passwords) => passwords.some((password) => document.body.textContent.includes(password)), [UI_PASSWORD, nextPassword]), false)

    await waitForOn(auxiliaryWindow, () => document.querySelector('.auth-error')?.textContent.includes('登录状态已失效'), 'other window session revoked')
    assert.equal(await evaluateOn(auxiliaryWindow, () => !!document.querySelector('.catalog, .goods-table')), false)
    assert.equal(await evaluateOn(auxiliaryWindow, () => document.querySelector('input[name="username"]').value), 'settings-admin')
    window = auxiliaryWindow
    try {
      await loginWithPassword(UI_PASSWORD)
      await waitFor(() => document.querySelector('.auth-error')?.textContent.includes('用户名或密码错误'), 'old password rejected after update')
      await loginWithPassword(nextPassword)
      await waitFor(() => !!document.querySelector('.catalog-content'), 'new password accepted in other window')
    } finally {
      window = primaryWindow
    }
  })

await check('login switch confirms disabling with a password and requires new credentials when re-enabled', async () => {
    const nextPassword = 'new-settings-password'
    const switchSelector = '[role="switch"]#settings-login-toggle'
    await evaluate((selector) => document.querySelector(selector).click(), switchSelector)
    await waitFor(() => document.querySelector('.settings-confirm')?.textContent.includes('关闭后将删除当前登录账户与密码'), 'disable confirmation')
    assert.equal(await evaluate((selector) => document.querySelector(selector).getAttribute('aria-checked'), switchSelector), 'true')
    await click('取消')
    await waitFor(() => !document.querySelector('.settings-confirm'), 'disable confirmation canceled')
    assert.equal(await evaluate((selector) => document.querySelector(selector).getAttribute('aria-checked'), switchSelector), 'true')

    await evaluate((selector) => document.querySelector(selector).click(), switchSelector)
    await click('确认关闭')
    await waitFor(() => document.querySelector('.settings-confirm')?.textContent.includes('请输入当前密码'), 'disable password required')
    assert.equal(await evaluate((selector) => document.querySelector(selector).getAttribute('aria-checked'), switchSelector), 'true')
    await setInput('.settings-confirm input[name="currentPassword"]', nextPassword)
    await click('确认关闭')
    await waitFor(() => document.querySelector('[role="switch"]#settings-login-toggle')?.getAttribute('aria-checked') === 'false', 'login disabled')
    await waitFor(() => !document.querySelector('.topbar-logout'), 'logout hidden after disabling')
    assert.equal(await evaluate(() => !!document.querySelector('.catalog-content')), true)
    assert.equal(await evaluate(() => !!document.querySelector('.settings-inline-action')), false)
    assert.equal(await evaluate(() => !!document.querySelector('.settings-account')), false)
    await waitForOn(auxiliaryWindow, () => !!document.querySelector('.catalog-content'), 'other window restored to passwordless workspace')
    assert.equal(await evaluateOn(auxiliaryWindow, () => !!document.querySelector('.topbar-logout')), false)
    assert.deepEqual(await evaluateOn(auxiliaryWindow, () => window.authApi.getState()), { loginEnabled: false })
    let saved = await evaluate(() => window.settingsApi.get())
    assert.equal(saved.ok, true)
    assert.equal(appStorage.database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count, 0)

    // 集成补充（源自 beeb854）：取消重建表单不写凭据，开关保持关闭
    await evaluate((selector) => document.querySelector(selector).click(), switchSelector)
    await waitFor(() => document.querySelector('.settings-form')?.textContent.includes('设置登录账户'), 'new credentials required after disabling')
    assert.equal(await evaluate(() => !!document.querySelector('.settings-form input[name="currentPassword"]')), false)
    assert.equal(await evaluate(() => document.querySelector('.settings-form input[name="username"]').readOnly), false)
    await click('取消')
    await waitFor(() => !document.querySelector('.settings-form'), 'new credential form canceled')
    assert.equal(await evaluate((selector) => document.querySelector(selector).getAttribute('aria-checked'), switchSelector), 'false')
    assert.equal(appStorage.database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count, 0)

    await evaluate((selector) => document.querySelector(selector).click(), switchSelector)
    await waitFor(() => !!document.querySelector('.settings-form'), 'new credentials required after disabling')
    await setInput('.settings-form input[name="username"]', 'final-admin')
    await setInput('.settings-form input[name="password"]', nextPassword)
    await setInput('.settings-form input[name="confirmPassword"]', nextPassword)
    await click('保存并开启')
    await waitFor(() => document.querySelector('[role="switch"]#settings-login-toggle')?.getAttribute('aria-checked') === 'true', 'new credentials enabled')
    await waitFor(() => !document.querySelector('.settings-form'), 'new credential form closed')
    assert.equal(await evaluate(() => !!document.querySelector('.topbar-logout')), true)
    saved = await evaluate(() => window.settingsApi.get())
    assert.equal(saved.ok, true)
    assert.equal(saved.value.auth.loginEnabled, true)
    await waitForOn(auxiliaryWindow, () => !!document.querySelector('input[name="password"]'), 'other window locked after re-enabling')
    const primaryWindow = window
    window = auxiliaryWindow
    try {
      await loginWithPassword(nextPassword)
      await waitFor(() => !!document.querySelector('.catalog-content'), 'other window signed in before final disable')
    } finally {
      window = primaryWindow
    }

    await evaluate((selector) => document.querySelector(selector).click(), switchSelector)
    await setInput('.settings-confirm input[name="currentPassword"]', nextPassword)
    await click('确认关闭')
    await waitFor(() => document.querySelector('[role="switch"]#settings-login-toggle')?.getAttribute('aria-checked') === 'false', 'passwordless final state')
    await waitForOn(auxiliaryWindow, () => !!document.querySelector('.catalog-content') && !document.querySelector('.topbar-logout'), 'all sessions cleared by final disable')
  })

  await check('passwordless mode allows credential replacement without a historical password', async () => {
    const recoveredPassword = 'recovered-settings-password'
    const switchSelector = '[role="switch"]#settings-login-toggle'
    await evaluate((selector) => document.querySelector(selector).click(), switchSelector)
    await waitFor(() => document.querySelector('.settings-form')?.textContent.includes('设置登录账户'), 'passwordless replacement form')
    assert.equal(await evaluate(() => !!document.querySelector('.settings-form input[name="currentPassword"]')), false)
    await setInput('.settings-form input[name="username"]', 'recovered-admin')
    await setInput('.settings-form input[name="password"]', recoveredPassword)
    await setInput('.settings-form input[name="confirmPassword"]', recoveredPassword)
    await click('保存并开启')
    await waitFor(() => !document.querySelector('.settings-form'), 'replacement credentials saved')
    await waitFor(() => document.querySelector('.settings-account')?.textContent.includes('recovered-admin'), 'replacement username visible')
    await waitFor(() => document.querySelector('[role="switch"]#settings-login-toggle')?.getAttribute('aria-checked') === 'true', 'replacement credentials enabled')
    assert.equal(await evaluate(() => !!document.querySelector('.settings-form')), false)
    await waitForOn(auxiliaryWindow, () => document.querySelector('input[name="username"]')?.value === 'recovered-admin', 'recovered username on login page')
    const primaryWindow = window
    window = auxiliaryWindow
    try {
      await loginWithPassword('new-settings-password')
      await waitFor(() => document.querySelector('.auth-error')?.textContent.includes('用户名或密码错误'), 'forgotten old password no longer works')
      await loginWithPassword(recoveredPassword)
      await waitFor(() => !!document.querySelector('.catalog-content'), 'replacement password accepted')
    } finally {
      window = primaryWindow
    }

    await evaluate((selector) => document.querySelector(selector).click(), switchSelector)
    await setInput('.settings-confirm input[name="currentPassword"]', recoveredPassword)
    await click('确认关闭')
    await waitFor(() => document.querySelector('[role="switch"]#settings-login-toggle')?.getAttribute('aria-checked') === 'false', 'passwordless after recovery check')
    await waitForOn(auxiliaryWindow, () => !!document.querySelector('.catalog-content'), 'other window passwordless after recovery check')
  })

  await check('settings controls expose correct ARIA, allow row toggling, aid password entry and protect unsaved input', async () => {
    const switchSelector = '[role="switch"]#settings-login-toggle'
    if (!(await evaluate(() => !!document.querySelector('.settings-page')))) {
      await evaluate(() => document.querySelector('[aria-label="打开全局设置"]').click())
    }
    await waitFor(() => document.querySelector('.settings-page'), 'settings drawer for control checks')
    await waitFor(() => !!document.querySelector('[role="switch"]#settings-login-toggle'), 'login switch present')

    // ★4 switch 角色不再混用 aria-expanded/aria-controls，且只由行标题命名一次
    const switchAria = await evaluate(() => {
      const toggle = document.querySelector('[role="switch"]#settings-login-toggle')
      const labelledBy = toggle.getAttribute('aria-labelledby')
      return {
        expanded: toggle.getAttribute('aria-expanded'),
        controls: toggle.getAttribute('aria-controls'),
        label: toggle.getAttribute('aria-label'),
        labelledBy,
        labelText: document.getElementById(labelledBy)?.textContent
      }
    })
    assert.deepEqual(switchAria, {
      expanded: null, controls: null, label: null, labelledBy: 'settings-login-label', labelText: '密码登录'
    })

    // ★3 整行可点：点击行文字与点击开关等价
    await evaluate(() => document.querySelector('.settings-row-text strong').click())
    await waitFor(() => !!document.querySelector('.settings-form'), 'row click opens the credential form')
    assert.equal(await evaluate((selector) => document.querySelector(selector).getAttribute('aria-checked'), switchSelector), 'false', 'toggling does not flip the switch before saving')

    // ★2 密码规则常驻可见 + 可视切换 + 失焦即时校验
    assert.equal(await evaluate(() => document.querySelector('#settings-password-rule')?.textContent), '8–128 位字符')
    const passwordTypes = () => evaluate(() => [...document.querySelectorAll('.settings-form input[name="password"], .settings-form input[name="confirmPassword"]')].map((input) => input.type))
    assert.deepEqual(await passwordTypes(), ['password', 'password'])
    await setInput('.settings-form input[name="password"]', 'discard-me-1234')
    await evaluate(() => document.querySelector('.settings-password-toggle').click())
    assert.deepEqual(await passwordTypes(), ['text', 'text'], 'one toggle reveals both password fields')
    assert.equal(await evaluate(() => document.querySelector('.settings-password-toggle').getAttribute('aria-pressed')), 'true')
    assert.equal(await evaluate(() => document.querySelector('.settings-password-toggle').getAttribute('aria-label')), '隐藏密码')
    assert.equal(await evaluate(() => document.querySelector('.settings-form input[name="password"]').value), 'discard-me-1234', 'toggling visibility keeps the value')
    await evaluate(() => document.querySelector('.settings-password-toggle').click())
    assert.deepEqual(await passwordTypes(), ['password', 'password'])

    await setInput('.settings-form input[name="confirmPassword"]', 'other-password-99')
    await delay(40)
    await evaluate(() => document.querySelector('.settings-form input[name="confirmPassword"]').focus())
    await waitFor(() => document.activeElement === document.querySelector('.settings-form input[name="confirmPassword"]'), 'confirmation field focused before blur')
    await realTab()
    await waitFor(() => document.querySelector('.settings-form')?.textContent.includes('两次输入的密码不一致'), 'blur reports the mismatch without submitting')
    assert.equal(await evaluate(() => document.querySelector('.settings-form input[name="confirmPassword"]').getAttribute('aria-invalid')), 'true')

    // ★1 Esc 丢弃前先确认；取消确认后表单与输入都还在
    await evaluate(() => document.querySelector('.settings-form').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'discard confirmation after Escape')
    assert.equal(await evaluate(() => !!document.querySelector('.settings-form')), true, 'the form survives until the discard is confirmed')
    await evaluate(() => document.querySelector('.confirm-dialog .dialog-footer .button:not(.primary)').click())
    await waitFor(() => !document.querySelector('.confirm-dialog'), 'discard confirmation dismissed')
    assert.equal(await evaluate(() => document.querySelector('.settings-form input[name="password"]').value), 'discard-me-1234', 'cancelling keeps the typed input')

    // ★1 内联确认上的真实 Esc 只取消最内层，不得冒泡成抽屉关闭确认。
    const dirtyPassword = await evaluate(() => document.querySelector('.settings-form input[name="password"]').value)
    await click('取消')
    await waitFor(() => document.querySelector('.confirm-dialog[open]')?.textContent.includes('确定放弃吗'), 'inline discard confirmation from cancel button')
    await shortcut('Escape', [])
    await waitFor(() => !document.querySelector('.confirm-dialog') && document.querySelector('.settings-form')?.contains(document.activeElement), 'Escape dismisses only the inline confirmation and restores form focus')
    assert.deepEqual(await evaluate(() => ({
      drawerOpen: !!document.querySelector('.settings-page'),
      formOpen: !!document.querySelector('.settings-form'),
      drawerConfirmation: document.body.textContent.includes('确定关闭并放弃吗'),
      password: document.querySelector('.settings-form input[name="password"]').value,
      focusInForm: document.querySelector('.settings-form').contains(document.activeElement)
    })), { drawerOpen: true, formOpen: true, drawerConfirmation: false, password: dirtyPassword, focusInForm: true })

    // ★1 关闭抽屉同样先确认
    await evaluate(() => document.querySelector('[aria-label="关闭设置"]').click())
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'drawer close confirmation')
    assert.equal(await evaluate(() => !!document.querySelector('.settings-page')), true, 'the drawer stays open while confirming')
    await evaluate(() => document.querySelector('.confirm-dialog .dialog-footer .button:not(.primary)').click())
    await waitFor(() => !document.querySelector('.confirm-dialog'), 'drawer close confirmation dismissed')
    assert.equal(await evaluate(() => !!document.querySelector('.settings-page')), true)
    assert.equal(await evaluate(() => !!document.querySelector('.settings-form')), true)

    await evaluate(() => document.querySelector('[aria-label="关闭设置"]').click())
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'drawer close confirmation again')
    await evaluate(() => document.querySelector('.confirm-dialog .dialog-footer .button.primary').click())
    await waitFor(() => !document.querySelector('.settings-page'), 'drawer closes after confirming the discard')
    assert.equal(appStorage.database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count, 0, 'discarding writes no credentials')
    assert.equal(await evaluate((password) => document.body.textContent.includes(password), 'discard-me-1234'), false)

    // 重新打开后表单回到干净初值，密码可见性也复位
    await evaluate(() => document.querySelector('[aria-label="打开全局设置"]').click())
    await waitFor(() => document.querySelector('.settings-page'), 'drawer reopened')
    await waitFor(() => !!document.querySelector('[role="switch"]#settings-login-toggle'), 'switch present after reopening')
    await evaluate((selector) => document.querySelector(selector).click(), switchSelector)
    await waitFor(() => !!document.querySelector('.settings-form'), 'fresh credential form')
    assert.equal(await evaluate(() => document.querySelector('.settings-form input[name="password"]').value), '')
    assert.deepEqual(await passwordTypes(), ['password', 'password'])
    // 未填任何内容时取消直接关闭，不需要确认
    await click('取消')
    await waitFor(() => !document.querySelector('.settings-form'), 'clean form closes without confirmation')
    assert.equal(await evaluate(() => !!document.querySelector('.confirm-dialog')), false)
    await evaluate(() => document.querySelector('[aria-label="关闭设置"]').click())
    await waitFor(() => !document.querySelector('.settings-page'), 'drawer closed without confirmation')
  })

  


  await check('first migration wizard panel shows copy-only safeguards and gates precheck on remote login', async () => {
    if (!(await evaluate(() => !!document.querySelector('.settings-page')))) {
      await evaluate(() => document.querySelector('[aria-label="打开全局设置"]').click())
      await waitFor(() => !!document.querySelector('.settings-page'), 'settings drawer open for migration panel')
    }
    await evaluate(() => {
      const button = [...document.querySelectorAll('.settings-page-nav button')].find((item) => item.textContent.includes('数据与远端服务'))
      if (!button) throw new Error('remote settings navigation button missing')
      button.click()
    })
    await waitFor(() => !!document.querySelector('[data-testid="migration-panel"]'), 'migration wizard panel rendered')
    const state = await evaluate(async () => {
      const panel = document.querySelector('[data-testid="migration-panel"]')
      const precheck = [...panel.querySelectorAll('button')].find((item) => item.textContent.includes('预检查迁移目标'))
      return {
        copyNotice: panel.textContent.includes('不会删除或修改本地数据') && panel.textContent.includes('不做自动同步'),
        nonEmptyProtection: panel.textContent.includes('首次数据迁移'),
        precheckDisabled: precheck?.disabled ?? false,
        serviceState: await window.migrationApi.getState()
      }
    })
    assert.equal(state.copyNotice, true)
    assert.equal(state.nonEmptyProtection, true)
    assert.equal(state.precheckDisabled, true)
    assert.equal(state.serviceState.switchBlocked, false)

    await shortcut('Escape', [])
    await waitFor(() => !document.querySelector('.settings-page'), 'settings drawer closed after migration wizard check')
  })

  await check('a persisted remote workspace never shows local data and requires an explicit switch back', async () => {
    const persistence = createAppMetadataDataSourcePersistence(appStorage.database)
    await persistence.saveActive('remote')
    ipcMain.removeHandler('dataSource:get-state')
    ipcMain.removeHandler('dataSource:switch')
    ipcMain.removeHandler('dataSource:acknowledge-unknown')
    const restarted = await DataSourceManager.create({
      backends: { local: goodsModule.createLocalGoodsDataAccess() },
      persistence
    })
    registerDataSourceHandlers(restarted)
    const requestsBefore = requests.length

    await window.loadFile(resolve(__dirname, '../out/renderer/index.html'))
    await waitFor(() => !!document.querySelector('.remote-workspace-page'), 'remote workspace status page')
    await waitFor(() => document.querySelector('#remote-workspace-title')?.textContent === '远端服务尚未配置', 'remote state loaded')
    assert.equal(await evaluate(() => document.querySelector('#remote-workspace-title').textContent), '远端服务尚未配置')
    assert.equal(await evaluate(() => !!document.querySelector('.catalog, .goods-table, .goods-grid')), false)
    assert.equal(await evaluate(() => !!document.querySelector('.remote-config-form')), true)
    assert.equal(await evaluate(() => document.body.textContent.includes('当前不会显示本地数据')), true)
    assert.equal(requests.length, requestsBefore, 'the remote status page must not read local goods')

    await click('切换到本地数据')
    await waitFor(() => !!document.querySelector('.catalog-content'), 'explicit switch back to local')
    assert.equal(await persistence.loadActive(), 'local')
    assert.equal(await evaluate(() => window.dataSourceApi.getState().then((state) => state.active)), 'local')
  })

  await check('switch precheck blocks dirty windows without discarding drafts and remounts generation workspaces', async () => {
    const auxiliary = auxiliaryWindow && !auxiliaryWindow.isDestroyed() ? auxiliaryWindow : null
    assert.ok(auxiliary, 'auxiliary window available')

    const remoteGoods = [{
      id: 9001, version: '1', articleNumber: 'REMOTE-UI-ONLY', name: '远端专属货品', imageUrl: null,
      unitPrice: 12, cartonSize: '', volume: 0, capacity: 0, weight: 1, stock: 4,
      colors: [{ id: 1, code: 'R-1', colorName: '蓝', colorHex: '#0000FF', colorNameSource: 'input', colorHexSource: 'input', imageUrl: null, stock: 4, unitPrice: 12, weight: 1 }],
      createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z'
    }]
    const fakeRemote = {
      list: async () => remoteGoods,
      listPage: async (_context, query) => ({
        items: remoteGoods, total: 1, page: 1, pageSize: query.pageSize,
        overview: { total: 1, stock: 4, colors: 1, stockVolume: null, stockCartons: null, totalValueCents: '4800' }
      }),
      listCartonSizes: async () => [],
      create: async () => ({ ok: false, message: 'test only' }),
      update: async () => ({ ok: false, message: 'test only' }),
      updateStock: async () => ({ ok: false, message: 'test only' }),
      remove: async () => {},
      removeMany: async () => {},
      undo: async () => ({ ok: false, message: 'test only' })
    }
    let outcomeUnknownRemovals = 0
    fakeRemote.remove = async () => { outcomeUnknownRemovals += 1; throw Object.assign(new Error('写入结果未确认，请恢复连接后核对'), { code: 'OUTCOME_UNKNOWN' }) }
    const memoryPersistence = { value: 'local', loadActive() { return this.value }, saveActive(next) { this.value = next } }
    const precheckBroker = createWindowPrecheckBroker(700)
    const { DataSourceManager: TestDSManager } = await server.ssrLoadModule('/packages/adapter/src/router.ts')
    const switchManager = await TestDSManager.create({
      backends: { local: goodsModule.createLocalGoodsDataAccess(), remote: fakeRemote },
      transfer: { local: transferModule.createLocalGoodsImportTransfer() },
      persistence: memoryPersistence,
      precheck: (request) => precheckBroker.collect(request.target)
    })
    const { GOODS_CHANNELS } = await server.ssrLoadModule('/src/main/ipc/channels.ts')
    for (const channel of [...Object.values(GOODS_CHANNELS), 'dataSource:get-state', 'dataSource:switch', 'dataSource:acknowledge-unknown']) {
      ipcMain.removeHandler(channel)
    }
    goodsModule.registerGoodsHandlers(switchManager)
    registerDataSourceHandlers(switchManager, { precheckBroker })
    // WorkspaceGate 同时要求远端会话处于 authenticated：测试期间提供仅本会话有效的远端连接快照
    const { REMOTE_CHANNELS } = await server.ssrLoadModule('/src/main/ipc/channels.ts')
    const fakeRemoteState = {
      status: 'authenticated', serviceUrl: 'http://127.0.0.1:59999', username: 'ui-remote-tester',
      sessionExpiresAt: new Date(Date.now() + 3600_000).toISOString(), sessionPersistence: 'memory-only', warning: null, error: null
    }
    ipcMain.removeHandler(REMOTE_CHANNELS.getState)
    ipcMain.handle(REMOTE_CHANNELS.getState, () => ({ ok: true, value: fakeRemoteState }))
    for (const target of [window, auxiliary]) target.webContents.send(REMOTE_CHANNELS.stateChanged, fakeRemoteState)
    // 换入新的测试管理器后同时重挂载两个窗口，保证从同一世代快照开始且无旧管理器迟到广播
    await window.loadFile(resolve(__dirname, '../out/renderer/index.html'))
    await auxiliary.loadFile(resolve(__dirname, '../out/renderer/index.html'))
    await waitFor(() => !!document.querySelector('.catalog-content'), 'main window local catalog')
    await waitForOn(auxiliary, () => !!document.querySelector('.catalog-content'), 'auxiliary window local catalog')
    const switchAttempt = () => window.dataSourceApi.switch({ target: 'remote' }).then(
      (state) => ({ ok: true, generation: state.generation, active: state.active }),
      (error) => ({ ok: false, message: String(error?.message || error) })
    )

    // 1. 辅助窗口打开有脏输入的新增表单；主窗口输入搜索关键词
    await evaluateOn(auxiliary, () => {
      const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === '新增货品')
      button.click()
    })
    await waitForOn(auxiliary, () => !!document.querySelector('#goods-article-number'), 'auxiliary form open')
    await evaluateOn(auxiliary, () => {
      const input = document.querySelector('#goods-article-number')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'DIRTY-AUX-1')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await evaluate(() => {
      const input = document.querySelector('input[aria-label="搜索货品"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'local-filter')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const generationBefore = switchManager.getState().generation
    const blocked = await evaluate(switchAttempt)
    assert.equal(blocked.ok, false)
    assert.match(blocked.message, /未保存/)
    assert.equal(switchManager.getState().active, 'local')
    assert.equal(switchManager.getState().generation, generationBefore)
    assert.equal(memoryPersistence.value, 'local')
    // 草稿未被强制丢弃
    assert.equal(await evaluateOn(auxiliary, () => document.querySelector('#goods-article-number')?.value), 'DIRTY-AUX-1')

    // 2. 关闭脏表单后切换成功：两窗口按新 generation 重挂载并只显示远端货品，搜索条件被重置
    await evaluateOn(auxiliary, () => {
      [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === '取消').click()
    })
    await waitForOn(auxiliary, () => !document.querySelector('#goods-article-number'), 'auxiliary form closed')
    const committed = await evaluate(switchAttempt)
    assert.equal(committed.ok, true)
    assert.equal(committed.active, 'remote')
    await waitFor(() => document.querySelector('.catalog-content')?.textContent.includes('REMOTE-UI-ONLY'), 'main window remote goods')
    await waitForOn(auxiliary, () => document.querySelector('.catalog-content')?.textContent.includes('REMOTE-UI-ONLY'), 'auxiliary window remote goods')
    assert.equal(await evaluate(() => document.querySelector('input[aria-label="搜索货品"]').value), '')
    assert.equal(await evaluate(() => document.querySelector('.catalog-content')?.textContent.includes('LOCAL-') || document.body.textContent.includes('DIRTY-AUX-1')), false)

    // 2b. 写入结果未知（OUTCOME_UNKNOWN）：提示核对与手动刷新，绝不自动重试删除或把未知写成未发生
    await evaluate(() => {
      const row = [...document.querySelectorAll('.goods-table tbody tr')].find((item) => item.textContent.includes('REMOTE-UI-ONLY'))
      ;[...row.querySelectorAll('button')].find((button) => button.textContent.trim() === '删除').click()
    })
    await waitFor(() => !!document.querySelector('.confirm-dialog'), 'delete confirm dialog open')
    await evaluate(() => {
      [...document.querySelectorAll('.confirm-dialog button')].filter((button) => button.textContent.trim() === '删除').at(-1).click()
    })
    await waitFor(() => !!document.querySelector('.outcome-unknown-banner'), 'persistent outcome unknown banner shown')
    await waitFor(() => document.querySelector('.banner-error:not(.outcome-unknown-banner)')?.textContent.includes('确认前请勿重复提交'), 'specific outcome unknown message shown')
    assert.equal(outcomeUnknownRemovals, 1, 'must not automatically retry an outcome-unknown write')
    assert.equal(await evaluate(() => window.dataSourceApi.getState().then((state) => state.unknownOutcomeCount)), 1)

    // 点击刷新核对：只重查列表不重发写入；随后确认已知悉清除警告计数
    await click('刷新核对')
    await waitFor(() => !document.querySelector('.banner-error:not(.outcome-unknown-banner)'), 'refresh review dismisses write banner')
    assert.equal(outcomeUnknownRemovals, 1)
    await click('已核对')
    await waitFor(() => !document.querySelector('.outcome-unknown-banner'), 'acknowledging clears persistent warning')
    assert.equal(await evaluate(() => window.dataSourceApi.getState().then((state) => state.unknownOutcomeCount)), 0)

    // 切回本地恢复本地目录
    await evaluate(() => window.dataSourceApi.switch({ target: 'local' }))
    await waitFor(() => !document.querySelector('.catalog-content')?.textContent.includes('REMOTE-UI-ONLY'), 'back to local catalog')
    assert.equal(switchManager.getState().active, 'local')

    // 3. 不回复预检查的窗口触发超时取消切换，绝不默认视为无脏数据
    await auxiliary.loadURL('about:blank')
    const generationAtTimeout = switchManager.getState().generation
    const timedOut = await evaluate(switchAttempt)
    assert.equal(timedOut.ok, false)
    assert.match(timedOut.message, /窗口状态检查超时/)
    assert.equal(switchManager.getState().active, 'local')
    assert.equal(switchManager.getState().generation, generationAtTimeout)
    assert.equal(switchManager.getState().transitioning, false)

    if (auxiliary && !auxiliary.isDestroyed()) auxiliary.destroy()
    auxiliaryWindow = undefined
  })

  assert.deepEqual(rendererErrors, [])
  console.log(`PASS ${results.length} UI scenarios; screenshots: ${artifacts}`)
  await writeFile(join(artifacts, 'results.json'), JSON.stringify({ results, requests, expectedFailures, rendererErrors }, null, 2))
}

main().then(async () => {
  if (auxiliaryWindow && !auxiliaryWindow.isDestroyed()) auxiliaryWindow.destroy()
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
  if (auxiliaryWindow && !auxiliaryWindow.isDestroyed()) auxiliaryWindow.destroy()
  databaseModule?.closeDatabase()
  await server?.close()
  if (directory) await rm(directory, { recursive: true, force: true })
  app.exit(1)
})
