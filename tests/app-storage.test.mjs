import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { createTestViteServer } from './helpers/test-server.mjs'

const FUTURE = '2027-01-20T00:00:00.000Z'
const NOW = Date.parse('2026-12-29T00:00:00Z')
const CUSTOM_PASSWORD = 'KeeperPass-99'
const NEW_PASSWORD = 'RotatedPass-77'

let vite
let mods
let tempRoot
const opened = []

before(async () => {
  globalThis.__imsAppStorageTest = { userData: null }
  vite = await createTestViteServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'ims-app-storage-electron-double',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0ims-app-storage-electron-double' : null },
      load(id) {
        if (id !== '\0ims-app-storage-electron-double') return null
        return `
          const env = globalThis.__imsAppStorageTest
          export const app = { getPath: () => env.userData, getVersion: () => '0.10.1-test', isPackaged: false }
          export const ipcMain = { handle: (name, fn) => { env.handlers ??= new Map(); env.handlers.set(name, fn) }, removeHandler: () => {} }
          export const BrowserWindow = { getAllWindows: () => (env.windows ?? []).map((w) => ({ isDestroyed: () => false, webContents: w })) }
          export const net = { fetch: (...args) => env.fetch(...args) }
          export const safeStorage = { isEncryptionAvailable: () => true, encryptString: (v) => Buffer.from(v), decryptString: (b) => b.toString() }
        `
      }
    }]
  })

  const load = (p) => vite.ssrLoadModule(p)
  mods = {
    bootstrap: (await load('/src/main/app-storage/bootstrap.ts')).bootstrapApplicationStorage,
    AuthService: (await load('/src/main/auth.ts')).AuthService,
    SettingsService: (await load('/src/main/settings/index.ts')).SettingsService,
    RemoteConnectionConfigStore: (await load('/src/main/remote/config-store.ts')).RemoteConnectionConfigStore,
    RemoteConnectionService: (await load('/src/main/remote/service.ts')).RemoteConnectionService,
    RemoteHttpError: (await load('/src/main/remote/errors.ts')).RemoteHttpError,
    RemoteSessionStore: (await load('/src/main/remote/session-store.ts')).RemoteSessionStore,
    REMOTE_SESSION_FILE_NAME: (await load('/src/main/remote/session-store.ts')).REMOTE_SESSION_FILE_NAME,
  }
  tempRoot = await mkdtemp(join(tmpdir(), 'ims-app-storage-tests-'))
})

after(async () => {
  for (const close of opened.splice(0)) { try { close() } catch { /* ignore */ } }
  await vite?.close()
  delete globalThis.__imsAppStorageTest
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
})

async function makeDir(name) {
  const dir = join(tempRoot, `${name}-${Math.random().toString(36).slice(2, 8)}`)
  await rm(dir, { recursive: true, force: true })
  await mkdirRecursive(dir)
  return dir
}

async function mkdirRecursive(dir) {
  const { mkdir } = await import('node:fs/promises')
  await mkdir(dir, { recursive: true })
}

function track(handle) {
  opened.push(() => handle.close())
  return handle
}

test('fresh settings persist independently of the business database', async () => {
  const userDataDir = await makeDir('settings')
  const handle = mods.bootstrap({ userDataDir })
  assert.equal(handle.lockRecoveryMessage, null)
  assert.equal(existsSync(join(userDataDir, 'ims-local.db')), false)
  assert.deepEqual(handle.database.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
    .map((row) => row.name), ['app_metadata', 'app_settings', 'auth_user'])
  await handle.dataSourcePersistence.saveActive('remote')
  handle.close()
  const reopened = track(mods.bootstrap({ userDataDir }))
  assert.equal(await reopened.dataSourcePersistence.loadActive(), 'remote')
})

test('corrupt application storage fails closed and keeps the original file', async () => {
  const userDataDir = await makeDir('corrupt')
  const file = join(userDataDir, 'ims-app.db')
  await writeFile(file, 'unreadable')
  const handle = track(mods.bootstrap({ userDataDir }))
  assert.ok(handle.lockRecoveryMessage)
  assert.equal(await readFile(file, 'utf8'), 'unreadable')
})

function fakeSender(id) {
  const sender = new EventEmitter()
  sender.id = id
  sender.sent = []
  sender.isDestroyed = () => false
  sender.send = (channel, payload) => { sender.sent.push({ channel, payload }) }
  return sender
}

test('application lock (ims-app.db) and remote session (remote-session.enc) lifecycles are independent across multi-window logout, password change, disable and 401', async () => {
  const dir = await makeDir('auth-remote-life')
  const handle = track(mods.bootstrap({ userDataDir: dir }))

  // 真实加密会话文件存储（使用测试 secureStorage 在临时目录写 remote-session.enc）
  const magic = Buffer.from('IMS')
  const secureStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (v) => Buffer.concat([magic, Buffer.from(v).map((b) => b ^ 0x5a)]),
    decryptString: (b) => b.subarray(magic.length).map((x) => x ^ 0x5a).toString('utf8')
  }
  const sessions = new mods.RemoteSessionStore({ directory: dir, secureStorage, now: () => NOW })
  let requestHandler = (options) => {
    if (options.path === '/api/v1/meta') return remoteOk({ service: 'ims-service', apiVersion: 'v1', clientContractVersion: 1, authRequired: true })
    if (options.path === '/api/v1/auth/login') return remoteOk({ token: 'remote-secret-token-xyz', tokenType: 'Bearer', expiresAt: FUTURE, user: { username: 'remote-user' } })
    if (options.path === '/api/v1/auth/session') return { ...remoteOk({}), status: 204, value: null }
    throw new Error('unexpected remote path ' + options.path)
  }
  const remote = new mods.RemoteConnectionService({
    config: new mods.RemoteConnectionConfigStore(handle.database),
    sessions,
    createClient: (clientOpts) => ({
      async request(options) {
        const result = await requestHandler(options)
        if (!result.ok) {
          if (result.status === 401) await clientOpts.onUnauthenticated?.()
          throw new mods.RemoteHttpError(result.error.code, result.error.message, { requestId: result.requestId })
        }
        return result
      }
    }),
    now: () => NOW
  })
  await remote.start()
  assert.equal((await remote.configure({ serviceUrl: 'https://ims.example/ims', username: 'remote-user' })).ok, true)
  assert.equal((await remote.login({ username: 'remote-user', password: 'remote-login-pass' })).ok, true)
  assert.equal((await remote.getState()).status, 'authenticated')

  // 本地应用锁存于 ims-app.db
  const auth = new mods.AuthService(handle.database)
  const s1 = fakeSender(101), s2 = fakeSender(102)
  const w = (sender) => ({ isDestroyed: () => false, webContents: sender })
  globalThis.__imsAppStorageTest.windows = [s1, s2]
  globalThis.__imsAppStorageTest.handlers = new Map()
  globalThis.__imsAppStorageTest.userData = dir

  await auth.setCredentials(s1, { username: 'local-admin', password: CUSTOM_PASSWORD, confirmPassword: CUSTOM_PASSWORD, enableLogin: true })
  // s1 会话已建立，s2 需要单独登录
  assert.equal(auth.getAuthState(s1).signedIn, true)
  assert.equal((await auth.login(s2, { username: 'local-admin', password: CUSTOM_PASSWORD })).ok, true)
  assert.equal(auth.getAuthState(s2).signedIn, true)

  // 1) 单窗口本地退出不影响另一窗口本地会话，也不影响远端会话
  auth.logout(s1)
  assert.equal(auth.getAuthState(s1).signedIn, false)
  assert.equal(auth.getAuthState(s2).signedIn, true)
  assert.equal((await remote.getState()).status, 'authenticated')

  // 2) 改密使其他窗口本地会话失效并提升 password_version，但远端会话保持有效
  await auth.login(s1, { username: 'local-admin', password: CUSTOM_PASSWORD })
  const changed = await auth.setCredentials(s1, { username: 'local-admin', password: NEW_PASSWORD, confirmPassword: NEW_PASSWORD, currentPassword: CUSTOM_PASSWORD })
  assert.equal(changed.ok, true)
  assert.equal(auth.getAuthState(s1).signedIn, true)
  assert.equal(auth.getAuthState(s2).signedIn, false, 'other window local session revoked on password change')
  assert.equal(handle.database.prepare('SELECT password_version FROM auth_user').get().password_version, 2)
  assert.equal((await remote.getState()).status, 'authenticated', 'local password change does not touch remote session')

  // 3) 关闭本地登录清空本地会话与凭据，但远端会话仍在
  const disabled = await auth.disableLogin(s1, { currentPassword: NEW_PASSWORD })
  assert.equal(disabled.ok, true)
  assert.equal(handle.database.prepare('SELECT COUNT(*) c FROM auth_user').get().c, 0)
  assert.deepEqual(auth.getAuthState(s1), { loginEnabled: false })
  assert.equal((await remote.getState()).status, 'authenticated')

  // 4) 远端 401 会话失效只清理远端会话，不影响本地锁或本地重新开启登录
  await auth.setCredentials(s1, { username: 'local-admin', password: CUSTOM_PASSWORD, confirmPassword: CUSTOM_PASSWORD, enableLogin: true })
  assert.equal(auth.getAuthState(s1).signedIn, true)
  // 触发真实 401 响应：会话检查端点返回 401 并触发客户端 onUnauthenticated 回调
  requestHandler = () => ({ ok: false, error: { code: 'UNAUTHENTICATED', message: 'token expired', requestId: 'r401' }, status: 401, requestId: 'r401', etag: null })
  await remote.check()
  assert.equal((await remote.getState()).status, 'unauthenticated')
  assert.equal(auth.getAuthState(s1).signedIn, true, 'remote 401 does not clear local app lock session')

  // Token 永不进入 ims-app.db 设置或元数据表，仅保存在 remote-session.enc
  const settingsText = JSON.stringify(handle.database.prepare('SELECT * FROM app_settings').all())
  const metaText = JSON.stringify(handle.database.prepare('SELECT * FROM app_metadata').all())
  assert.ok(!settingsText.includes('remote-secret-token-xyz'))
  assert.ok(!metaText.includes('remote-secret-token-xyz'))
  const encFile = join(dir, mods.REMOTE_SESSION_FILE_NAME)
  assert.equal(existsSync(encFile), true)
  assert.ok(!readFileSync(encFile).includes('remote-secret-token-xyz'), 'encrypted file does not contain plaintext token')

  // 5) 禁止通过通用设置写入远端连接配置（防止绕过 URL 校验）
  const settingsService = new mods.SettingsService(handle.database, auth)
  const bypass = settingsService.update(s1, { remote: { serviceUrl: 'http://not-allowed.example' } })
  assert.equal(bypass.ok, false)
  assert.equal(bypass.error.code, 'UNKNOWN_SECTION')
  assert.equal(new mods.RemoteConnectionConfigStore(handle.database).load().serviceUrl, 'https://ims.example/ims')
  handle.close()
  opened.pop()
})

function remoteOk(value) {
  return { ok: true, value, status: 200, requestId: 'req-1', etag: null }
}
