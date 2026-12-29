// Task 04 Electron boot acceptance: real BrowserWindow + real Preload IPC + production bootstrapMainServices.
// Parent spawns isolated child Electron processes so each scenario gets a clean module/handler state.
const { app, BrowserWindow, ipcMain, net, protocol, nativeImage, dialog, shell, safeStorage, utilityProcess } = require('electron')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { createHash, randomFillSync } = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

const repoRoot = path.resolve(__dirname, '..')

if (process.argv[2] !== 'child') {
  // Parent orchestrator (runs inside Electron main)
  app.disableHardwareAcceleration()
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'ims-t04-parent-userdata-')))
  app.whenReady().then(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ims-t04-boot-suite-'))
    const dirPure = path.join(root, 'pure-remote')
    const dirLocked = path.join(root, 'legacy-locked')
    const dirRecovery = path.join(root, 'locked-recovery')
    fs.mkdirSync(dirPure, { recursive: true })
    fs.mkdirSync(dirLocked, { recursive: true })
    fs.mkdirSync(dirRecovery, { recursive: true })
    const results = []
    const steps = [
      ['pure-remote', dirPure],
      ['legacy-locked-seed', dirLocked],
      ['corrupt-business-after-migration', dirLocked],
      ['seed-recovery', dirRecovery],
      ['locked-recovery', dirRecovery]
    ]
    const finish = (code) => {
      fs.rmSync(root, { recursive: true, force: true })
      try { fs.rmSync(app.getPath('userData'), { recursive: true, force: true }) } catch { /* ignore */ }
      app.exit(code)
    }
    for (const [name, dir] of steps) {
      if (name === 'corrupt-business-after-migration') {
        const legacyPath = path.join(dir, 'ims-local.db')
        fs.rmSync(legacyPath + '-wal', { force: true })
        fs.rmSync(legacyPath + '-shm', { force: true })
        fs.writeFileSync(legacyPath, Buffer.from('NOT-A-SQLITE-DATABASE-HEADER'.repeat(200)))
      }
      const child = spawnSync(process.execPath, [__filename, 'child', name, dir], {
        encoding: 'utf8',
        env: { ...process.env },
        timeout: 90_000,
        maxBuffer: 16 * 1024 * 1024
      })
      const line = child.stdout.split('\n').find((l) => l.startsWith('CHILD_OK ')) || ''
      if (child.status !== 0 || !line.slice('CHILD_OK '.length).trim()) {
        process.stderr.write(`CHILD ${name} FAILED (exit ${child.status}, signal ${child.signal})\n${child.stdout}\n${child.stderr}\n`)
        finish(1)
        return
      }
      console.log(`PASS ${name}: ${line.slice('CHILD_OK '.length)}`)
      results.push(name)
    }
    console.log(`PASS ${results.length} Task 04 Electron app-storage boot child scenarios`)
    finish(0)
    return
  })
} else {
  runChild(process.argv[3], process.argv[4]).catch((error) => {
    console.error(error)
    app.exit(1)
  })
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

function sha256Path(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex')
}

async function runChild(scenario, userData) {
  app.disableHardwareAcceleration()
  app.setPath('userData', userData)
  app.setPath('sessionData', userData)
  app.setPath('logs', userData)
  app.setPath('crashDumps', userData)
  app.on('window-all-closed', () => {})
  protocol.registerSchemesAsPrivileged([{ scheme: 'ims-image', privileges: { standard: true, secure: true } }])

  await app.whenReady()

  const { EventEmitter } = require('node:events')
  globalThis.__imsT04Electron = { app, BrowserWindow, ipcMain, net, protocol, nativeImage, dialog, shell, safeStorage, utilityProcess }
  const { createServer } = await import('vite')
  const vite = await createServer({
    root: repoRoot, configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 't04-real-electron', enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0t04-real-electron' : null },
      load(id) {
        if (id !== '\0t04-real-electron') return null
        return 'export const { app, BrowserWindow, ipcMain, net, protocol, nativeImage, dialog, shell, safeStorage, utilityProcess } = globalThis.__imsT04Electron'
      }
    }]
  })

  const composition = null
  try {
    const { DatabaseSync } = require('node:sqlite')
    const { bootstrapMainServices } = await vite.ssrLoadModule('/src/main/bootstrap.ts')
    const { isBusinessDatabaseOpen } = await vite.ssrLoadModule('/src/main/database.ts')
    const updaterStub = new EventEmitter()

    let summary = ''

    if (scenario === 'pure-remote') {
      const comp = await bootstrapMainServices({
        userDataDir: userData, enableLocalService: false, updater: updaterStub,
        appVersion: '0.10.1', isPackaged: false
      })
      assert.equal(comp.appStorage.status, 'fresh')
      assert.equal(comp.dataSourceManager.getState().active, 'remote', 'pure-remote composition starts in remote mode')
      assert.deepEqual(comp.dataSourceManager.getState().availableSources, { local: false, remote: false })

      const window = await openWindow()
      try {
        await waitForWindow(window, () => !!document.querySelector('.remote-workspace-page'), 'remote connection page shown without local backend')
        // 设置页在工作区未挂载时可达
        await window.webContents.executeJavaScript(`(() => { document.querySelector('[aria-label="打开全局设置"]').click() })()`)
        await waitForWindow(window, () => !!document.querySelector('.settings-page'), 'settings page opens while workspace unmounted')
        await window.webContents.executeJavaScript(`(() => { document.querySelector('[aria-label="关闭设置"]').click() })()`)
        await waitForWindow(window, () => !document.querySelector('.settings-page'), 'settings closed back to remote page')

        // 远端配置写入 ims-app.db（经真实 Preload IPC）
        const configured = await window.webContents.executeJavaScript(
          `window.remoteApi.configure({ serviceUrl: 'http://127.0.0.1:55432', username: 'pure-remote-user' })`
        )
        assert.equal(configured.ok, true, JSON.stringify(configured))

        // 业务查询显式失败且不创建本地业务库
        const businessError = await window.webContents.executeJavaScript(
          `window.goodsApi.listPage({ page: 1, pageSize: 20 }).then(() => null).catch((e) => String(e.message || e))`
        )
        assert.match(businessError, /远端数据暂未开放|REMOTE_DATA_UNAVAILABLE/)
        // 显式尝试切回本地：本地后端未注册被拒绝，活动源保持 remote，本地库不被创建
        const switchLocalError = await window.webContents.executeJavaScript(
          `window.dataSourceApi.switch({ target: 'local' }).then(() => null).catch((e) => String(e.message || e))`
        )
        assert.match(switchLocalError, /本地数据暂不可用|LOCAL_DATA_UNAVAILABLE/)
        assert.equal(await window.webContents.executeJavaScript(`window.dataSourceApi.getState().then(s => s.active)`), 'remote')

        assert.equal(isBusinessDatabaseOpen(), false, 'business DB connection never opened')
      } finally {
        window.destroy()
        await comp.closeAll()
      }

      assert.equal(comp.localServiceProcess, null, 'pure remote assembly never spawns local utility process')
      assert.equal(fs.existsSync(path.join(userData, 'ims-app.db')), true)
      assert.equal(fs.existsSync(path.join(userData, 'ims-local.db')), false, 'ims-local.db must NOT exist')
      assert.equal(fs.existsSync(path.join(userData, 'goods-images')), false, 'goods-images must NOT exist')
      assert.equal(fs.existsSync(path.join(userData, 'migration-staging')), false, 'migration-staging must NOT exist')
      // 远端 URL 已落盘到 ims-app.db
      const verifyDb = new DatabaseSync(path.join(userData, 'ims-app.db'), { readOnly: true })
      const storedUrl = verifyDb.prepare(`SELECT value FROM app_settings WHERE section = 'remote' AND "key" = 'serviceUrl'`).get()
      verifyDb.close()
      assert.equal(JSON.parse(storedUrl.value), 'http://127.0.0.1:55432')
      summary = 'pure remote boot uses ims-app.db only; zero ims-local.db/goods-images/staging created'
    } else if (scenario === 'legacy-locked-seed') {
      // 构造真实 014 业务库：含密码保护、版本 3、已选远端、偏好与货品数据
      const legacyPath = path.join(userData, 'ims-local.db')
      const { runMigrations } = await vite.ssrLoadModule('/src/main/migrations/index.ts')
      const { hashPasswordSync } = await vite.ssrLoadModule('/src/main/password.ts')
      const db = new DatabaseSync(legacyPath)
      runMigrations(db)
      db.prepare(`INSERT INTO auth_user (id, username, password_hash, password_version, created_at, updated_at)
        VALUES (1, 'keeper', ?, 3, '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z')`).run(hashPasswordSync('KeeperPass-99'))
      db.prepare(`INSERT INTO app_settings (section, "key", value, updated_at) VALUES ('auth', 'loginEnabled', 'true', '2026-06-01'), ('update', 'autoCheck', 'false', '2026-06-01')`).run()
      db.prepare(`INSERT INTO app_metadata (key, value) VALUES ('active_data_source', 'remote'), ('migration_source_instance_id', '123e4567-e89b-42d3-a456-426614174000')`).run()
      db.prepare(`INSERT INTO goods (name, article_number, unit_price_cents, created_at, updated_at) VALUES ('保留业务货品', 'KEEP-BIZ-1', 2500, '2026-01-01', '2026-01-01')`).run()
      db.close()

      const comp = await bootstrapMainServices({
        userDataDir: userData, enableLocalService: true, updater: updaterStub, appVersion: '0.10.1', isPackaged: false
      })
      assert.equal(comp.appStorage.status, 'migrated-legacy')
      const row = comp.appStorage.database.prepare('SELECT username, password_version FROM auth_user').get()
      assert.equal(row.username, 'keeper')
      assert.equal(row.password_version, 3)
      assert.equal(isBusinessDatabaseOpen(), false, 'legacy business DB opened read-only only by compat reader and never left open')
      await comp.closeAll()

      // 确认业务行还在 ims-local.db 中且 ims-local.db 未被修改业务
      const legacyCheck = new DatabaseSync(legacyPath, { readOnly: true })
      assert.equal(legacyCheck.prepare('SELECT article_number FROM goods').get().article_number, 'KEEP-BIZ-1')
      legacyCheck.close()
      summary = 'legacy 014 lock migrated to ims-app.db with password_version=3, goods untouched'
    } else if (scenario === 'corrupt-business-after-migration') {
      // 由测试主进程在调用本场景前破坏 ims-local.db；此处只做验证
      const legacyPath = path.join(userData, 'ims-local.db')
      const corruptedHash = sha256Path(legacyPath)
      assert.equal(isBusinessDatabaseOpen(), false)

      const comp = await bootstrapMainServices({
        userDataDir: userData, enableLocalService: true, updater: updaterStub, appVersion: '0.10.1', isPackaged: false
      })
      assert.equal(comp.appStorage.status, 'already-migrated')
      const window = await openWindow()
      try {
        await waitForWindow(window, () => !!document.querySelector('input[name="password"]'), 'lock screen shown from ims-app.db')
        assert.equal(await window.webContents.executeJavaScript(`document.querySelector('input[name="username"]').value`), 'keeper')
        assert.equal(await window.webContents.executeJavaScript(`!!document.querySelector('.catalog-content')`), false)

        // 未登录时保护资源全部被拒
        assert.equal(await window.webContents.executeJavaScript(`window.settingsApi.get().then(r => r.ok)`), false)
        assert.equal(await window.webContents.executeJavaScript(`window.remoteApi.getState().then(r => r.ok)`), false)
        assert.equal(await window.webContents.executeJavaScript(`window.goodsApi.list().then(() => 'resolved').catch(() => 'rejected')`), 'rejected')

        // 用旧密码通过真实 Preload IPC 与应用锁登录
        await window.webContents.executeJavaScript(`(() => {
          const setVal = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })) }
          setVal(document.querySelector('input[name="username"]'), 'keeper')
          setVal(document.querySelector('input[name="password"]'), 'KeeperPass-99')
          document.querySelector('form.auth-form').requestSubmit()
        })()`)
        await waitForWindow(window, () => !!document.querySelector('.remote-workspace-page'), 'logged in to remote workspace page despite corrupt local DB')
        assert.equal(await window.webContents.executeJavaScript(`!!document.querySelector('.catalog-content')`), false)

        // 工作区未挂载时打开全局设置并读写设置与远端配置
        await window.webContents.executeJavaScript(`document.querySelector('[aria-label="打开全局设置"]').click()`)
        await waitForWindow(window, () => !!document.querySelector('.settings-page'), 'settings opened from remote page')
        assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#settings-login-toggle').getAttribute('aria-checked')`), 'true')

        const updatedSettings = await window.webContents.executeJavaScript(`window.settingsApi.update({ update: { autoCheck: true } })`)
        assert.equal(updatedSettings.ok, true, JSON.stringify(updatedSettings))
        await window.webContents.executeJavaScript(`document.querySelector('[aria-label="关闭设置"]').click()`)
        await waitForWindow(window, () => !document.querySelector('.settings-page'), 'settings closed')
        const configured = await window.webContents.executeJavaScript(`window.remoteApi.configure({ serviceUrl: 'http://127.0.0.1:55433', username: 'keeper-remote' })`)
        assert.equal(configured.ok, true, JSON.stringify(configured))
        assert.equal(isBusinessDatabaseOpen(), false, 'ims-local.db connection never opened even when local-enabled app runs settings/remote')
        assert.ok(comp.localServiceProcess, 'local-enabled assembly exposes supervised utility process client')
        const childStat = await comp.localServiceProcess.request('control.status')
        assert.equal(childStat.businessDatabaseOpen, false, 'child process never opened business DB during settings/remote-only session')
        assert.equal(comp.localServiceProcess.getStatus().pid !== process.pid, true)
      } finally {
        window.destroy()
        await comp.closeAll()
      }
      assert.equal(sha256Path(legacyPath), corruptedHash, 'corrupted ims-local.db bytes unchanged by all settings/remote operations')
      summary = 'corrupted ims-local.db ignored; app lock (ims-app.db) + settings + remote config work via real UI/IPC'
    } else if (scenario === 'seed-recovery') {
      // 在 ims-app.db 与标记已存在的基础上删除 ims-app.db（模拟升级后配置库丢失），并放一份可免登录的旧业务库作为错误回退诱饵
      const legacyPath = path.join(userData, 'ims-local.db')
      const { runMigrations } = await vite.ssrLoadModule('/src/main/migrations/index.ts')
      const legacy = new DatabaseSync(legacyPath)
      runMigrations(legacy) // loginEnabled 默认 false（免登录诱饵）
      legacy.close()

      const { bootstrapApplicationStorage } = await vite.ssrLoadModule('/src/main/app-storage/bootstrap.ts')
      const first = bootstrapApplicationStorage({ userDataDir: userData })
      first.close()
      for (const suffix of ['', '-wal', '-shm']) { try { fs.rmSync(path.join(userData, 'ims-app.db' + suffix)) } catch { /* ignore */ } }
      assert.equal(fs.existsSync(path.join(userData, 'ims-app.migration.json')), true)
      summary = 'seeded marker without ims-app.db and passwordless legacy bait'
    } else if (scenario === 'locked-recovery') {
      const legacyPath = path.join(userData, 'ims-local.db')
      const legacyHash = sha256Path(legacyPath)
      const comp = await bootstrapMainServices({
        userDataDir: userData, enableLocalService: true, updater: updaterStub, appVersion: '0.10.1', isPackaged: false
      })
      assert.equal(comp.appStorage.status, 'locked-recovery-required')
      const window = await openWindow()
      try {
        await waitForWindow(window, () => !!document.querySelector('input[name="password"]'), 'recovery mode shows lock screen instead of passwordless catalog')
        const notice = await window.webContents.executeJavaScript(`document.querySelector('.auth-page [role="alert"]')?.textContent ?? ''`)
        assert.match(notice, /保持锁定|ims-app\.db/)
        assert.equal(await window.webContents.executeJavaScript(`!!document.querySelector('.catalog-content')`), false)

        // 尝试任意密码也不能绕过锁定
        const loginAttempt = await window.webContents.executeJavaScript(
          `window.authApi.login({ username: 'keeper', password: 'KeeperPass-99' })`
        )
        assert.equal(loginAttempt.ok, false)
        assert.equal(loginAttempt.error.code, 'UNAUTHENTICATED')
        assert.equal(await window.webContents.executeJavaScript(`window.settingsApi.get().then(r => r.error.code)`), 'UNAUTHENTICATED')
      } finally {
        window.destroy()
        await comp.closeAll()
      }
      assert.equal(fs.existsSync(path.join(userData, 'ims-app.db')), false, 'ims-app.db not recreated from legacy while completion marker present')
      assert.equal(sha256Path(legacyPath), legacyHash, 'legacy bait DB untouched')
      summary = 'missing ims-app.db with marker stays locked with recovery notice, never falls back to passwordless legacy'
    }

    await vite.close()
    console.log(`CHILD_OK ${summary}`)
    app.exit(0)
  } catch (error) {
    try { await vite.close() } catch { /* ignore */ }
    throw error
  }
}

async function openWindow() {
  const window = new BrowserWindow({
    width: 1100, height: 800, show: false,
    webPreferences: {
      preload: path.join(repoRoot, 'out/preload/index.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false
    }
  })
  await window.loadFile(path.join(repoRoot, 'out/renderer/index.html'))
  return window
}

async function waitForWindow(window, fn, label) {
  const deadline = Date.now() + 8000
  const source = `(${fn.toString()})()`
  while (Date.now() < deadline) {
    if (await window.webContents.executeJavaScript(source)) return
    await delay(30)
  }
  const body = await window.webContents.executeJavaScript('document.body.innerText.slice(0, 500)')
  throw new Error(`Timed out: ${label}\nBody: ${body}`)
}
