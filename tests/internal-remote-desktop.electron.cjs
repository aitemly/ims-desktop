// Runs inside Electron child spawned by scripts/test-internal-remote-desktop.mjs.
const { utilityProcess, app, BrowserWindow, ipcMain, net, protocol, nativeImage, dialog, shell, safeStorage } = require('electron')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const { EventEmitter } = require('node:events')

const repoRoot = path.resolve(__dirname, '..')
const serverUrl = process.env.IMS_T05_SERVER_URL
const username = process.env.IMS_T05_USERNAME
const password = process.env.IMS_T05_PASSWORD
const userData = process.env.IMS_T05_USER_DATA

app.setPath('userData', userData)
app.setPath('sessionData', userData)
app.setPath('logs', userData)
app.setPath('crashDumps', userData)
app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})
protocol.registerSchemesAsPrivileged([{ scheme: 'ims-image', privileges: { standard: true, secure: true } }])

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitForWindow(window, fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  const src = `(${fn.toString()})()`
  while (Date.now() < deadline) {
    if (await window.webContents.executeJavaScript(src)) return
    await delay(40)
  }
  const body = await window.webContents.executeJavaScript('document.body.innerText.slice(0, 700)')
  throw new Error(`Timed out: ${label}\nBody: ${body}`)
}

async function main() {
  await app.whenReady()
  globalThis.__imsT05DesktopElectron = { utilityProcess, app, BrowserWindow, ipcMain, net, protocol, nativeImage, dialog, shell, safeStorage }
  const { createServer } = await import('vite')
  const vite = await createServer({
    root: repoRoot, configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 't05-desktop-electron', enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0t05-desktop-electron' : null },
      load(id) {
        if (id !== '\0t05-desktop-electron') return null
        return 'export const { utilityProcess, app, BrowserWindow, ipcMain, net, protocol, nativeImage, dialog, shell, safeStorage } = globalThis.__imsT05DesktopElectron'
      }
    }]
  })

  const comp = await (async () => {
    const { bootstrapMainServices } = await vite.ssrLoadModule('/src/main/bootstrap.ts')
    return bootstrapMainServices({
      userDataDir: userData, enableLocalService: true, enableRemoteDataBackend: true,
      updater: new EventEmitter(), appVersion: '0.10.1', isPackaged: false
    })
  })()

  try {
    assert.deepEqual(comp.dataSourceManager.getState().availableSources, { local: true, remote: true })

    // 预置本地业务数据（与稍后创建的远端同名不同内容）
    const goodsModule = await vite.ssrLoadModule('/tests/helpers/in-process-local.ts')
    const localAccess = goodsModule.createLocalGoodsDataAccess()
    const localCreated = await localAccess.create(
      { source: 'local', generation: 0, undoContextId: 'seed' },
      {
        articleNumber: 'DUAL-001', name: '桌面本地业务行', unitPrice: 10, cartonSize: '', volume: 0, capacity: 0, weight: 0.1,
        image: { kind: 'keep' }, colors: [{ code: 'DUAL-001-L', colorName: '黑', colorHex: '#000000', stock: 3, unitPrice: 10, weight: 0.1 }]
      }
    )
    assert.equal(localCreated.ok, true, localCreated.message)

    const window = new BrowserWindow({
      width: 1200, height: 820, show: false,
      webPreferences: {
        preload: path.join(repoRoot, 'out/preload/index.js'),
        contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false
      }
    })
    try {
      await window.loadFile(path.join(repoRoot, 'out/renderer/index.html'))
      await waitForWindow(window, () => document.body.textContent.includes('桌面本地业务行') && document.querySelector('.catalog-content')?.getAttribute('aria-busy') === 'false', 'local catalog rendered')
      assert.match(await window.webContents.executeJavaScript(`document.querySelector('.data-source-current').textContent`), /本地数据/)
      assert.equal(await window.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '批量导入').disabled`), false)

      // 经真实 Preload IPC 配置并登录真实 ims-service 远端
      const configured = await window.webContents.executeJavaScript(
        `window.remoteApi.configure({ serviceUrl: ${JSON.stringify(serverUrl)}, username: ${JSON.stringify(username)} })`
      )
      assert.equal(configured.ok, true, JSON.stringify(configured))
      const loggedIn = await window.webContents.executeJavaScript(
        `window.remoteApi.login({ username: ${JSON.stringify(username)}, password: ${JSON.stringify(password)} })`
      )
      assert.equal(loggedIn.ok, true, JSON.stringify(loggedIn))

      // 在远端真实服务创建同名不同内容的业务行（直接通过服务端 HTTP 写入测试数据，随后由桌面 UI 经适配器读取）
      const remoteToken = await vite.ssrLoadModule('/src/main/remote/electron-session-store.ts').then(() => null).catch(() => null)
      void remoteToken
      const tokenSession = comp.remoteService.getImageSession()
      assert.ok(tokenSession, 'remote image session token exists in main')
      const createResp = await net.fetch(`${serverUrl}/api/v1/goods`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenSession.token}` },
        body: JSON.stringify({
          articleNumber: 'DUAL-001', name: '远端服务业务行', unitPrice: '20', cartonSize: '', capacity: 0, weight: '0.2',
          image: { kind: 'keep' },
          colors: [{ code: 'DUAL-001-R', colorName: '白', colorHex: '#FFFFFF', stock: 9, unitPrice: '20', weight: '0.2' }]
        })
      })
      assert.equal(createResp.status, 201, await createResp.clone().text())

      // 点击顶栏数据源切换器的远端按钮 → 真实切换屏障 → 远端工作区挂载
      await window.webContents.executeJavaScript(`(() => {
        const btn = [...document.querySelectorAll('.data-source-option')].find((b) => b.textContent.includes('远端'))
        btn.click()
      })()`)
      await waitForWindow(window, () => document.querySelector('.catalog-content')?.textContent.includes('远端服务业务行'), 'switched to remote catalog with real ims-service data', 20000)
      await waitForWindow(window, () => document.querySelector('.catalog-content')?.getAttribute('aria-busy') === 'false', 'remote catalog idle')

      assert.equal(await window.webContents.executeJavaScript(`document.querySelector('.data-source-current').textContent.includes('远端数据')`), true)
      assert.equal(await window.webContents.executeJavaScript(`document.querySelector('.catalog-content').textContent.includes('桌面本地业务行')`), false, 'local row not shown on remote source')
      assert.equal(await window.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '批量导入').disabled`), false, 'remote import enabled in real desktop UI')
      const stateOnRemote = await window.webContents.executeJavaScript(`window.dataSourceApi.getState()`)
      assert.equal(stateOnRemote.capabilities.undo, true)
      assert.equal(stateOnRemote.capabilities.importExcel, true)
      const remoteUndoProof = await window.webContents.executeJavaScript(`(async () => {
        const rows = await window.goodsApi.list()
        const target = rows.find((item) => item.articleNumber === 'DUAL-001')
        const initialStock = target.stock
        const colorId = target.colors[0].id
        const changed = await window.goodsApi.updateStock(target.id, [{ id: colorId, stock: initialStock + 6 }])
        if (!changed.ok) throw new Error(changed.message)
        const undone = await window.goodsApi.undo()
        const after = (await window.goodsApi.list()).find((item) => item.id === target.id)
        return { undone, initialStock, finalStock: after.stock }
      })()`)
      assert.equal(remoteUndoProof.undone.ok, true, JSON.stringify(remoteUndoProof))
      assert.equal(remoteUndoProof.finalStock, remoteUndoProof.initialStock)
      assert.equal(stateOnRemote.active, 'remote')

      // 切回本地 → 本地数据恢复、导入能力恢复
      await window.webContents.executeJavaScript(`(() => {
        const btn = [...document.querySelectorAll('.data-source-option')].find((b) => b.textContent.trim() === '本地')
        btn.click()
      })()`)
      await waitForWindow(window, () => document.querySelector('.catalog-content')?.textContent.includes('桌面本地业务行') && document.querySelector('.catalog-content')?.getAttribute('aria-busy') === 'false', 'switched back to local catalog')
      assert.equal(await window.webContents.executeJavaScript(`document.querySelector('.catalog-content').textContent.includes('远端服务业务行')`), false)
      assert.equal(await window.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '批量导入').disabled`), false)
      // 已选源已持久化到 ims-app.db（纯配置库）
      assert.equal(fs.existsSync(path.join(userData, 'ims-app.db')), true)
      console.log('PASS internal-remote-enabled desktop E2E: dual source switching, real ims-service data, capability guards and isolation')
    } finally {
      window.destroy()
      await comp.closeAll()
      await vite.close()
    }
    app.exit(0)
  } catch (error) {
    await comp.closeAll()
    try { await vite.close() } catch { /* ignore */ }
    throw error
  }
}

main().catch((error) => {
  console.error(error)
  app.exit(1)
})
