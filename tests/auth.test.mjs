import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { after, before, test } from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createTestViteServer } from './helpers/test-server.mjs'

let server
let runMigrations
let hashPasswordSync
let verifyPassword
let AuthService
let registerAuthHandlers
let protectedHandle
let SettingsService
let registerSettingsHandlers
let AUTH_CHANNELS
let SETTINGS_CHANNELS
const handlers = new Map()
const exposed = new Map()
const listeners = new Map()
const windows = []

class FakeSender extends EventEmitter {
  constructor(id) {
    super()
    this.id = id
    this.sent = []
    this.destroyed = false
  }

  send(channel, payload) {
    if (!this.destroyed) this.sent.push({ channel, payload })
  }

  isDestroyed() {
    return this.destroyed
  }
}

before(async () => {
  globalThis.__imsAuthTest = { handlers, exposed, listeners, windows, sender: null }
  server = await createTestViteServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'test-auth-electron',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0test-auth-electron' : null },
      load(id) {
        if (id !== '\0test-auth-electron') return null
        return `
          export const app = { getPath: () => '/tmp/ims-auth-test' };
          export const ipcMain = { handle: (name, handler) => globalThis.__imsAuthTest.handlers.set(name, handler) };
          export const BrowserWindow = {
            getAllWindows: () => globalThis.__imsAuthTest.windows.map((sender) => ({
              isDestroyed: () => sender.destroyed,
              webContents: sender
            }))
          };
          export const ipcRenderer = {
            invoke: (name, ...args) => globalThis.__imsAuthTest.handlers.get(name)({ sender: globalThis.__imsAuthTest.sender }, ...args),
            on: (name, listener) => globalThis.__imsAuthTest.listeners.set(name, listener),
            removeListener: (name, listener) => {
              if (globalThis.__imsAuthTest.listeners.get(name) === listener) globalThis.__imsAuthTest.listeners.delete(name)
            }
          };
          export const contextBridge = { exposeInMainWorld: (name, value) => globalThis.__imsAuthTest.exposed.set(name, value) };
        `
      }
    }]
  })
  ;({ runMigrations } = await import('@ims/local-service/migrations'))
  ;({ hashPasswordSync, verifyPassword } = await server.ssrLoadModule('/src/main/password.ts'))
  ;({ AuthService, registerAuthHandlers } = await server.ssrLoadModule('/src/main/auth.ts'))
  ;({ protectedHandle } = await server.ssrLoadModule('/src/main/auth-guard.ts'))
  ;({ SettingsService, registerSettingsHandlers } = await server.ssrLoadModule('/src/main/settings/index.ts'))
  ;({ AUTH_CHANNELS } = await server.ssrLoadModule('/src/main/ipc/channels.ts'))
  ;({ SETTINGS_CHANNELS } = await server.ssrLoadModule('/src/main/ipc/channels.ts'))
  await server.ssrLoadModule('/src/preload/index.ts')
})

after(async () => {
  await server?.close()
  delete globalThis.__imsAuthTest
})

function migratedDatabase() {
  const database = new DatabaseSync(':memory:')
  assert.equal(runMigrations(database), 14)
  return database
}

/** 注册真实服务并把窗口列表换成可控的假实现 */
function setup(database = migratedDatabase()) {
  const service = new AuthService(database)
  registerAuthHandlers(service)
  registerSettingsHandlers(new SettingsService(database, service))
  windows.length = 0
  const track = (...senders) => {
    for (const sender of senders) if (!windows.includes(sender)) windows.push(sender)
  }
  const call = (channel, sender, ...args) => handlers.get(channel)({ sender }, ...args)
  return { database, service, track, call }
}

async function enableLogin(env, sender, password = '{{SECRET_kq7c2lsu}}') {
  const result = await env.call(AUTH_CHANNELS.setCredentials, sender, {
    username: 'admin',
    password,
    confirmPassword: password,
    enableLogin: true
  })
  assert.equal(result.ok, true)
  return result
}

test('password hashes use a self-describing format and reject malformed encodings', async () => {
  const valid = hashPasswordSync('a-long-enough-password')
  assert.match(valid, /^scrypt\$v=1\$N=32768\$r=8\$p=1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{86}$/)
  assert.equal(await verifyPassword('a-long-enough-password', valid), true)
  assert.equal(await verifyPassword('wrong-password', valid), false)
  for (const encoded of ['', 'plaintext', valid.replace('v=1', 'v=2'), valid.replace('N=32768', 'N=2'), valid.slice(0, -1)]) {
    assert.equal(await verifyPassword('a-long-enough-password', encoded), false)
  }
  assert.notEqual(hashPasswordSync('a-long-enough-password'), valid)
})

test('a fresh database starts passwordless and keeps initial password hashes salted', () => {
  const database = migratedDatabase()
  try {
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count, 0)
    const service = new AuthService(database)
    const sender = new FakeSender(1)
    assert.deepEqual(service.getAuthState(sender), { loginEnabled: false })
    assert.equal(service.isLoginEnabled(), false)
    assert.equal(service.isAccessAllowed(), true)
  } finally {
    database.close()
  }
})

test('login is refused while login is disabled and generic once enabled', async () => {
  const env = setup()
  try {
    const sender = new FakeSender(2)
    const anonymous = new FakeSender(3)
    env.track(sender, anonymous)

    assert.deepEqual(await env.call(AUTH_CHANNELS.login, sender, { username: 'admin', password: '{{SECRET_kq7c2lsu}}' }), {
      ok: false,
      error: { code: 'LOGIN_DISABLED', message: '密码登录未开启' }
    })
    await enableLogin(env, sender)
    assert.deepEqual(env.call(AUTH_CHANNELS.getState, sender), { loginEnabled: true, username: 'admin', signedIn: true })
    assert.deepEqual(env.call(AUTH_CHANNELS.getState, anonymous), { loginEnabled: true, username: 'admin', signedIn: false })

    const failure = { ok: false, error: { code: 'INVALID_CREDENTIALS', message: '用户名或密码错误' } }
    assert.deepEqual(await env.call(AUTH_CHANNELS.login, anonymous, { username: 'nobody', password: '{{SECRET_kq7c2lsu}}' }), failure)
    assert.deepEqual(await env.call(AUTH_CHANNELS.login, anonymous, { username: 'admin', password: 'incorrect' }), failure)
    for (const input of [null, {}, { username: '', password: '{{SECRET_kq7c2lsu}}' }, { username: 'admin', password: '' }, { username: 'admin', password: 123456 }, { username: 'admin', password: 'x'.repeat(129) }]) {
      assert.equal((await env.call(AUTH_CHANNELS.login, anonymous, input)).error.code, 'INVALID_INPUT', JSON.stringify(input))
    }
    assert.deepEqual(await env.call(AUTH_CHANNELS.login, anonymous, { username: ' admin ', password: '{{SECRET_kq7c2lsu}}' }), {
      ok: true,
      value: { loginEnabled: true, username: 'admin', signedIn: true }
    })
    assert.deepEqual(anonymous.sent.at(-1), {
      channel: AUTH_CHANNELS.stateChanged,
      payload: { loginEnabled: true, username: 'admin', signedIn: true }
    })
  } finally {
    env.database.close()
  }
})

test('logout is idempotent and destroyed windows lose their sessions', async () => {
  const env = setup()
  try {
    const sender = new FakeSender(4)
    env.track(sender)
    await enableLogin(env, sender)
    assert.equal(env.service.isAccessAllowed(), true)
    assert.deepEqual(env.call(AUTH_CHANNELS.logout, sender), { loginEnabled: true, username: 'admin', signedIn: false })
    assert.deepEqual(env.call(AUTH_CHANNELS.logout, sender), { loginEnabled: true, username: 'admin', signedIn: false })
    assert.equal(env.service.isAccessAllowed(), false)

    await env.call(AUTH_CHANNELS.login, sender, { username: 'admin', password: '{{SECRET_kq7c2lsu}}' })
    sender.destroyed = true
    sender.emit('destroyed')
    assert.deepEqual(env.service.getAuthState(sender), { loginEnabled: true, username: 'admin', signedIn: false })
    assert.equal(env.service.isAccessAllowed(), false)
  } finally {
    env.database.close()
  }
})

test('guarded IPC rejects unauthenticated callers before any side effect', async () => {
  const env = setup()
  try {
    const owner = new FakeSender(5)
    const stranger = new FakeSender(6)
    env.track(owner, stranger)
    let sideEffects = 0
    protectedHandle('goods:list', () => { sideEffects += 1; return ['visible'] })
    const guarded = (sender) => handlers.get('goods:list')({ sender })

    // 免登录时任何窗口都能调用
    assert.deepEqual(guarded(stranger), ['visible'])
    assert.equal(sideEffects, 1)

    await enableLogin(env, owner)
    stranger.sent.length = 0
    await assert.rejects(async () => guarded(stranger), /UNAUTHENTICATED/)
    assert.equal(sideEffects, 1)
    assert.deepEqual(stranger.sent.at(-1), {
      channel: AUTH_CHANNELS.stateChanged,
      payload: { loginEnabled: true, username: 'admin', signedIn: false }
    })
    assert.deepEqual(guarded(owner), ['visible'])
    assert.equal(sideEffects, 2)
  } finally {
    env.database.close()
  }
})

test('settings channels answer with ApiFailure instead of throwing when a session is missing', async () => {
  const env = setup()
  try {
    const owner = new FakeSender(7)
    const stranger = new FakeSender(8)
    env.track(owner, stranger)
    await enableLogin(env, owner)
    assert.equal(env.call(SETTINGS_CHANNELS.get, owner).ok, true)
    assert.deepEqual(env.call(SETTINGS_CHANNELS.get, stranger), {
      ok: false,
      error: { code: 'UNAUTHENTICATED', message: '登录状态已失效，请重新登录' }
    })
    assert.deepEqual(stranger.sent.at(-1), {
      channel: AUTH_CHANNELS.stateChanged,
      payload: { loginEnabled: true, username: 'admin', signedIn: false }
    })
  } finally {
    env.database.close()
  }
})

test('auth sources never log passwords, session ids or the legacy initial password', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const extensions = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])
  const files = []
  const walk = (directory) => {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const relative = join(directory, entry.name)
      if (entry.isDirectory()) walk(relative)
      else if (extensions.has(entry.name.slice(entry.name.lastIndexOf('.')))) files.push(relative)
    }
  }
  walk('src')

  const sensitiveLog = /console\.(log|info|warn|error|debug)\s*\((?:[^()]|\([^()]*\))*\b(password|password_hash|passwordHash|sessionId|session_id|currentPassword|newPassword)\b/i
  for (const file of files) {
    const content = readFileSync(join(root, file), 'utf8')
    assert.equal(sensitiveLog.test(content), false, `${file} logs sensitive auth data`)
    if (!file.endsWith('migrations/012-create-auth-user.ts')) {
      assert.equal(content.includes('123456'), false, `${file} embeds the legacy initial password`)
    }
  }
})

test('preload exposes the frozen auth and settings bridges and unsubscribes the same listener', async () => {
  const env = setup()
  try {
    const sender = new FakeSender(9)
    env.track(sender)
    globalThis.__imsAuthTest.sender = sender
    const api = exposed.get('authApi')
    assert.ok(api)
    assert.deepEqual(Object.keys(api).sort(), ['disableLogin', 'getState', 'login', 'logout', 'onStateChanged', 'setCredentials'])
    assert.deepEqual(await api.getState(), { loginEnabled: false })

    let received
    const unsubscribe = api.onStateChanged((state) => { received = state })
    listeners.get(AUTH_CHANNELS.stateChanged)({}, { loginEnabled: false })
    assert.deepEqual(received, { loginEnabled: false })
    unsubscribe()
    assert.equal(listeners.has(AUTH_CHANNELS.stateChanged), false)

    const result = await api.setCredentials({
      username: 'admin', password: '{{SECRET_kq7c2lsu}}', confirmPassword: '{{SECRET_kq7c2lsu}}', enableLogin: true
    })
    assert.equal(result.ok, true)
    assert.equal(JSON.stringify(result).includes('sessionId'), false)
    assert.equal(JSON.stringify(result).includes('password_hash'), false)

    const settingsApi = exposed.get('settingsApi')
    assert.ok(settingsApi)
    assert.deepEqual(Object.keys(settingsApi).sort(), ['get', 'onChanged', 'update'])
    assert.deepEqual((await settingsApi.get()).value.auth, {
      loginEnabled: true,
      username: 'admin',
      credentialConfigured: true
    })
    let settingsPush
    const stop = settingsApi.onChanged((settings) => { settingsPush = settings })
    listeners.get(SETTINGS_CHANNELS.changed)({}, { auth: { loginEnabled: false, username: null, credentialConfigured: false } })
    assert.deepEqual(settingsPush.auth.loginEnabled, false)
    stop()
    assert.equal(listeners.has(SETTINGS_CHANNELS.changed), false)
  } finally {
    globalThis.__imsAuthTest.sender = null
    env.database.close()
  }
})
