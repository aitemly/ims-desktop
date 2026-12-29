import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { after, before, test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createTestViteServer } from './helpers/test-server.mjs'

let server
let runMigrations
let readSettings
let writeSettings
let AuthService
let registerAuthHandlers
let protectedHandle
let SettingsService
let registerSettingsHandlers
let AUTH_CHANNELS
let SETTINGS_CHANNELS
let verifyPassword

const handlers = new Map()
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
  globalThis.__imsSettingsTest = { handlers, windows }
  server = await createTestViteServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'test-settings-electron',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0test-settings-electron' : null },
      load(id) {
        if (id !== '\0test-settings-electron') return null
        return `
          export const app = { getPath: () => '/tmp/ims-settings-test' };
          export const ipcMain = { handle: (name, handler) => globalThis.__imsSettingsTest.handlers.set(name, handler) };
          export const BrowserWindow = {
            getAllWindows: () => globalThis.__imsSettingsTest.windows.map((sender) => ({
              isDestroyed: () => sender.destroyed,
              webContents: sender
            }))
          };
        `
      }
    }]
  })
  ;({ runMigrations } = await import('@ims/local-service/migrations'))
  ;({ readSettings, writeSettings } = await server.ssrLoadModule('/src/main/settings/store.ts'))
  ;({ AuthService, registerAuthHandlers } = await server.ssrLoadModule('/src/main/auth.ts'))
  ;({ protectedHandle } = await server.ssrLoadModule('/src/main/auth-guard.ts'))
  ;({ SettingsService, registerSettingsHandlers } = await server.ssrLoadModule('/src/main/settings/index.ts'))
  ;({ AUTH_CHANNELS } = await server.ssrLoadModule('/src/main/ipc/channels.ts'))
  ;({ SETTINGS_CHANNELS } = await server.ssrLoadModule('/src/main/ipc/channels.ts'))
  ;({ verifyPassword } = await server.ssrLoadModule('/src/main/password.ts'))
})

after(async () => {
  await server?.close()
  delete globalThis.__imsSettingsTest
})

/** 每个用例独立的库与服务实例；窗口列表换成可控的假实现 */
function setup(database = new DatabaseSync(':memory:')) {
  assert.equal(runMigrations(database), 14)
  const auth = new AuthService(database)
  registerAuthHandlers(auth)
  const settings = new SettingsService(database, auth)
  registerSettingsHandlers(settings)
  windows.length = 0
  const call = (channel, sender, ...args) => handlers.get(channel)({ sender }, ...args)
  const track = (...senders) => {
    for (const sender of senders) if (!windows.includes(sender)) windows.push(sender)
  }
  return {
    database,
    auth,
    settings,
    track,
    call,
    get: (sender) => call(SETTINGS_CHANNELS.get, sender),
    update: (sender, patch) => call(SETTINGS_CHANNELS.update, sender, patch)
  }
}

/** 复刻 v12 的库状态：迁移 1–12 已应用，auth_user 中是 never-personalized 的种子行 */
async function v12Fixture({ personalized }) {
  const database = new DatabaseSync(':memory:')
  database.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)')
  const files = [
    '001-create-app-metadata', '002-create-products', '003-add-product-attributes', '004-rename-goods',
    '005-rename-colors', '006-add-color-images', '007-add-color-hex-source', '008-add-color-name-source',
    '009-round-measurements', '010-add-carton-sizes', '011-goods-packaging', '012-create-auth-user'
  ]
  for (const [index, file] of files.entries()) {
    const { up } = await import('@ims/local-service/migrations/' + `${file}`)
    up(database)
    database.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(index + 1, file, '')
  }
  database.exec(`
    INSERT INTO goods (id, name, article_number, created_at, updated_at)
    VALUES (7, '升级前货品', 'BEFORE-UPGRADE', '2026-10-01T00:00:00.000Z', '2026-10-02T00:00:00.000Z');
  `)
  if (personalized) {
    database.prepare('UPDATE auth_user SET must_change_password = 0, updated_at = ? WHERE id = 1').run('2026-10-03T00:00:00.000Z')
  }
  return database
}

function sentOn(sender, channel) {
  return sender.sent.filter((event) => event.channel === channel).map((event) => event.payload)
}

test('a fresh database migrates to v14 with no settings rows and no credentials', (t) => {
  const env = setup()
  try {
    const settings = readSettings(env.database)
    assert.deepEqual(settings, {
      auth: { loginEnabled: false, username: null, credentialConfigured: false },
      update: { autoCheck: true }
    })
    assert.equal(env.database.prepare('SELECT COUNT(*) AS count FROM app_settings').get().count, 0)
    assert.equal(env.database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count, 0)

    const sender = new FakeSender(1)
    env.track(sender)
    assert.deepEqual(env.get(sender), {
      ok: true,
      value: { auth: { loginEnabled: false, username: null, credentialConfigured: false }, update: { autoCheck: true } }
    })
  } finally {
    env.database.close()
  }
})

test('upgrading a personalized v12 account keeps the credential and enables login', async () => {
  const database = await v12Fixture({ personalized: true })
  try {
    const original = { ...database.prepare('SELECT * FROM auth_user').get() }
    assert.equal(runMigrations(database), 14)
    const row = database.prepare('SELECT * FROM auth_user').get()
    assert.equal(row.username, original.username)
    assert.equal(row.password_hash, original.password_hash)
    assert.equal(row.password_version, original.password_version)
    assert.equal(Object.hasOwn(row, 'must_change_password'), false)
    assert.deepEqual(readSettings(database).auth, {
      loginEnabled: true,
      username: original.username,
      credentialConfigured: true
    })
    assert.equal(database.prepare('SELECT article_number AS name FROM goods WHERE id = 7').get().name, 'BEFORE-UPGRADE')
  } finally {
    database.close()
  }
})

test('upgrading an untouched v12 seed discards it and stays passwordless', async () => {
  const database = await v12Fixture({ personalized: false })
  try {
    assert.equal(runMigrations(database), 14)
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count, 0)
    assert.deepEqual(readSettings(database).auth, {
      loginEnabled: false,
      username: null,
      credentialConfigured: false
    })
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM app_settings').get().count, 0)
  } finally {
    database.close()
  }
})

test('reopening the database or re-running migrations keeps settings and credentials', async () => {
  const env = setup()
  try {
    const sender = new FakeSender(2)
    env.track(sender)
    assert.equal((await env.call(AUTH_CHANNELS.setCredentials, sender, {
      username: 'alan', password: 'long-enough-password', confirmPassword: 'long-enough-password', enableLogin: true
    })).ok, true)
    const before = { settings: readSettings(env.database), row: { ...env.database.prepare('SELECT * FROM auth_user').get() } }
    assert.equal(runMigrations(env.database), 14)
    assert.equal(runMigrations(env.database), 14)
    assert.deepEqual(readSettings(env.database), before.settings)
    assert.deepEqual({ ...env.database.prepare('SELECT * FROM auth_user').get() }, before.row)
  } finally {
    env.database.close()
  }
})

test('settings:update rejects unknown, read-only and invalid fields atomically', async () => {
  const env = setup()
  try {
    const sender = new FakeSender(3)
    env.track(sender)
    assert.equal((await env.call(AUTH_CHANNELS.setCredentials, sender, {
      username: 'alan', password: 'long-enough-password', confirmPassword: 'long-enough-password'
    })).ok, true)

    const before = env.database.prepare('SELECT COUNT(*) AS count FROM app_settings').get().count
    const cases = [
      [{ ui: { loginEnabled: true } }, 'UNKNOWN_SECTION', 'ui'],
      [{ auth: { rememberMe: true } }, 'UNKNOWN_FIELD', 'auth.rememberMe'],
      [{ auth: { username: 'other' } }, 'READ_ONLY_FIELD', 'auth.username'],
      [{ auth: { credentialConfigured: true } }, 'READ_ONLY_FIELD', 'auth.credentialConfigured'],
      [{ auth: { loginEnabled: 'yes' } }, 'INVALID_INPUT', 'auth.loginEnabled'],
      [{ auth: { loginEnabled: true, rememberMe: true } }, 'UNKNOWN_FIELD', 'auth.rememberMe'],
      [null, 'INVALID_INPUT', undefined],
      [[], 'INVALID_INPUT', undefined]
    ]
    for (const [patch, code, path] of cases) {
      const result = env.update(sender, patch)
      assert.equal(result.ok, false, `${code} for ${JSON.stringify(patch)}`)
      assert.equal(result.error.code, code)
      assert.equal(result.error.path, path)
    }
    assert.equal(env.database.prepare('SELECT COUNT(*) AS count FROM app_settings').get().count, before)
    // 凭据写入时会把开关规范化为「本次操作后的有效值」
    assert.deepEqual({ ...env.database.prepare('SELECT value FROM app_settings WHERE section = ? AND "key" = ?').get('auth', 'loginEnabled') }, { value: 'false' })
  } finally {
    env.database.close()
  }
})

test('enabling login without credentials is refused with CREDENTIALS_NOT_SET', (t) => {
  const env = setup()
  try {
    const sender = new FakeSender(4)
    env.track(sender)
    const result = env.update(sender, { auth: { loginEnabled: true } })
    assert.deepEqual(result, {
      ok: false,
      error: { code: 'CREDENTIALS_NOT_SET', message: '请先设置登录用户名和密码', path: 'auth.loginEnabled' }
    })
    assert.equal(env.database.prepare('SELECT COUNT(*) AS count FROM app_settings').get().count, 0)
    assert.equal(sender.sent.length, 0)
  } finally {
    env.database.close()
  }
})

test('an empty or unchanged patch succeeds without writing or notifying', async () => {
  const env = setup()
  try {
    const sender = new FakeSender(5)
    env.track(sender)
    assert.equal((await env.call(AUTH_CHANNELS.setCredentials, sender, {
      username: 'alan', password: 'long-enough-password', confirmPassword: 'long-enough-password', enableLogin: true
    })).ok, true)

    const before = env.database.prepare('SELECT updated_at FROM app_settings').all()
    sender.sent.length = 0
    const empty = env.update(sender, {})
    assert.equal(empty.ok, true)
    assert.equal(empty.value.settings.auth.loginEnabled, true)
    const same = env.update(sender, { auth: { loginEnabled: true } })
    assert.equal(same.ok, true)
    assert.deepEqual(env.database.prepare('SELECT updated_at FROM app_settings').all(), before)
    assert.equal(sender.sent.length, 0)
    assert.equal(sentOn(sender, SETTINGS_CHANNELS.changed).length, 0)
  } finally {
    env.database.close()
  }
})

test('first credentials with enableLogin turns login on and signs the current window in', async () => {
  const env = setup()
  try {
    const current = new FakeSender(6)
    const other = new FakeSender(7)
    env.track(current, other)
    const result = await env.call(AUTH_CHANNELS.setCredentials, current, {
      username: '  alan  ',
      password: 'first-password',
      confirmPassword: 'first-password',
      enableLogin: true
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.value.settings.auth, {
      loginEnabled: true,
      username: 'alan',
      credentialConfigured: true
    })
    assert.deepEqual(result.value.auth, { loginEnabled: true, username: 'alan', signedIn: true })
    assert.deepEqual(env.call(AUTH_CHANNELS.getState, other), { loginEnabled: true, username: 'alan', signedIn: false })

    const row = env.database.prepare('SELECT * FROM auth_user').get()
    assert.equal(row.username, 'alan')
    assert.equal(row.password_version, 1)
    assert.match(row.password_hash, /^scrypt\$v=1\$/)
    assert.equal(await verifyPassword('first-password', row.password_hash), true)
    assert.equal(JSON.stringify(result).includes('first-password'), false)
    assert.equal(JSON.stringify(result).includes('scrypt$'), false)
    assert.equal(JSON.stringify(result).includes('password_version'), false)

    // 事件顺序：先 settings:changed，再 auth:state-changed
    const channels = current.sent.map((event) => event.channel)
    assert.ok(channels.indexOf(SETTINGS_CHANNELS.changed) >= 0)
    assert.ok(channels.indexOf(AUTH_CHANNELS.stateChanged) > channels.indexOf(SETTINGS_CHANNELS.changed))
    assert.equal(sentOn(current, SETTINGS_CHANNELS.changed).at(-1).auth.loginEnabled, true)
    assert.deepEqual(sentOn(other, AUTH_CHANNELS.stateChanged).at(-1), {
      loginEnabled: true, username: 'alan', signedIn: false
    })
  } finally {
    env.database.close()
  }
})

test('re-enabling login requires a new password but not the historical password', async () => {
  const env = setup()
  try {
    const current = new FakeSender(25)
    const other = new FakeSender(26)
    env.track(current, other)
    assert.equal((await env.call(AUTH_CHANNELS.setCredentials, current, {
      username: 'alan', password: 'first-password', confirmPassword: 'first-password'
    })).ok, true)
    const before = { ...env.database.prepare('SELECT * FROM auth_user').get() }

    const directEnable = env.update(current, { auth: { loginEnabled: true } })
    assert.deepEqual(directEnable, {
      ok: false,
      error: { code: 'INVALID_INPUT', message: '开启密码登录前请重新设置新密码', path: 'auth.loginEnabled' }
    })
    assert.deepEqual({ ...env.database.prepare('SELECT * FROM auth_user').get() }, before)
    assert.equal(readSettings(env.database).auth.loginEnabled, false)

    const missingPassword = await env.call(AUTH_CHANNELS.setCredentials, current, {
      username: 'renamed-alan', enableLogin: true
    })
    assert.deepEqual(missingPassword, {
      ok: false,
      error: { code: 'INVALID_INPUT', message: '开启密码登录前请设置新密码', path: 'password' }
    })
    assert.deepEqual({ ...env.database.prepare('SELECT * FROM auth_user').get() }, before)
    assert.equal(readSettings(env.database).auth.loginEnabled, false)

    const enabled = await env.call(AUTH_CHANNELS.setCredentials, current, {
      username: 'renamed-alan', password: 'replacement-password', confirmPassword: 'replacement-password', enableLogin: true
    })
    assert.equal(enabled.ok, true)
    assert.deepEqual(enabled.value.settings.auth, {
      loginEnabled: true, username: 'renamed-alan', credentialConfigured: true
    })
    assert.deepEqual(enabled.value.auth, { loginEnabled: true, username: 'renamed-alan', signedIn: true })
    const after = env.database.prepare('SELECT * FROM auth_user').get()
    assert.equal(after.username, 'renamed-alan')
    assert.equal(after.password_version, before.password_version + 1)
    assert.equal(await verifyPassword('replacement-password', after.password_hash), true)
    assert.equal(await verifyPassword('first-password', after.password_hash), false)
    assert.equal((await env.call(AUTH_CHANNELS.login, other, {
      username: 'renamed-alan', password: 'first-password'
    })).error.code, 'INVALID_CREDENTIALS')
    assert.equal((await env.call(AUTH_CHANNELS.login, other, {
      username: 'renamed-alan', password: 'replacement-password'
    })).ok, true)
  } finally {
    env.database.close()
  }
})

test('while login is enabled settings stay readable only for a signed-in window', async (t) => {
  const env = setup()
  try {
    const signed = new FakeSender(8)
    const anonymous = new FakeSender(9)
    env.track(signed, anonymous)
    await env.call(AUTH_CHANNELS.setCredentials, signed, {
      username: 'alan', password: 'long-enough-password', confirmPassword: 'long-enough-password', enableLogin: true
    })
    assert.equal(env.get(signed).ok, true)
    const denied = env.get(anonymous)
    assert.deepEqual(denied, {
      ok: false,
      error: { code: 'UNAUTHENTICATED', message: '登录状态已失效，请重新登录' }
    })
    assert.deepEqual(sentOn(anonymous, AUTH_CHANNELS.stateChanged).at(-1), {
      loginEnabled: true, username: 'alan', signedIn: false
    })
  } finally {
    env.database.close()
  }
})

test('stored settings and login responses never expose hashes or password versions', async (t) => {
  const env = setup()
  try {
    const sender = new FakeSender(10)
    env.track(sender)
    await env.call(AUTH_CHANNELS.setCredentials, sender, {
      username: 'alan', password: 'long-enough-password', confirmPassword: 'long-enough-password', enableLogin: true
    })
    const payload = JSON.stringify(env.get(sender))
    assert.equal(payload.includes('scrypt$'), false)
    assert.equal(payload.includes('long-enough-password'), false)
    assert.equal(payload.includes('password_version'), false)
    assert.equal(payload.includes('password_hash'), false)
  } finally {
    env.database.close()
  }
})

test('credential updates require the current password while login is enabled', async (t) => {
  const env = setup()
  try {
    const current = new FakeSender(11)
    const other = new FakeSender(12)
    env.track(current, other)
    await env.call(AUTH_CHANNELS.setCredentials, current, {
      username: 'alan', password: 'first-password', confirmPassword: 'first-password', enableLogin: true
    })
    await env.call(AUTH_CHANNELS.login, other, { username: 'alan', password: 'first-password' })
    assert.deepEqual(env.call(AUTH_CHANNELS.getState, other), { loginEnabled: true, username: 'alan', signedIn: true })

    const missing = await env.call(AUTH_CHANNELS.setCredentials, current, {
      username: 'alan', password: 'second-password', confirmPassword: 'second-password'
    })
    assert.equal(missing.error.code, 'INVALID_INPUT')
    assert.equal(missing.error.path, 'currentPassword')

    const wrong = await env.call(AUTH_CHANNELS.setCredentials, current, {
      username: 'alan', password: 'second-password', confirmPassword: 'second-password', currentPassword: 'not-the-password'
    })
    assert.deepEqual(wrong, {
      ok: false,
      error: { code: 'INVALID_CREDENTIALS', message: '当前密码错误', path: 'currentPassword' }
    })
    // 校验失败不注销当前会话
    assert.deepEqual(env.call(AUTH_CHANNELS.getState, current), { loginEnabled: true, username: 'alan', signedIn: true })

    const unchanged = await env.call(AUTH_CHANNELS.setCredentials, current, {
      username: 'alan', password: 'first-password', confirmPassword: 'first-password', currentPassword: 'first-password'
    })
    assert.deepEqual(unchanged, {
      ok: false,
      error: { code: 'PASSWORD_UNCHANGED', message: '新密码不能与当前密码相同', path: 'password' }
    })

    const withoutSession = await env.call(AUTH_CHANNELS.setCredentials, other, {
      username: 'alan', currentPassword: 'first-password'
    })
    assert.equal(withoutSession.ok, true)

    const changed = await env.call(AUTH_CHANNELS.setCredentials, current, {
      username: 'alan', password: 'second-password', confirmPassword: 'second-password', currentPassword: 'first-password'
    })
    assert.equal(changed.ok, true)
    assert.equal(changed.value.auth.signedIn, true)
    // 当前窗口保留会话，其他窗口被登出
    assert.deepEqual(env.call(AUTH_CHANNELS.getState, current), { loginEnabled: true, username: 'alan', signedIn: true })
    assert.deepEqual(env.call(AUTH_CHANNELS.getState, other), { loginEnabled: true, username: 'alan', signedIn: false })
    assert.deepEqual(sentOn(other, AUTH_CHANNELS.stateChanged).at(-1), {
      loginEnabled: true, username: 'alan', signedIn: false
    })

    const row = env.database.prepare('SELECT * FROM auth_user').get()
    assert.equal(row.password_version, 2)
    assert.equal(await verifyPassword('second-password', row.password_hash), true)
    assert.equal(await verifyPassword('first-password', row.password_hash), false)
    assert.equal((await env.call(AUTH_CHANNELS.login, new FakeSender(13), { username: 'alan', password: 'first-password' })).error.code, 'INVALID_CREDENTIALS')
  } finally {
    env.database.close()
  }
})

test('username and password boundaries follow the contract', async (t) => {
  const env = setup()
  try {
    const sender = new FakeSender(14)
    env.track(sender)
    const reject = async (input, code, path) => {
      const result = await env.call(AUTH_CHANNELS.setCredentials, sender, input)
      assert.equal(result.ok, false, JSON.stringify(input))
      assert.equal(result.error.code, code)
      assert.equal(result.error.path, path)
    }
    await reject({ username: 'alan' }, 'INVALID_INPUT', 'password')
    await reject({ username: '   ', password: 'long-enough-password', confirmPassword: 'long-enough-password' }, 'INVALID_INPUT', 'username')
    await reject({ username: 'a'.repeat(65), password: 'long-enough-password', confirmPassword: 'long-enough-password' }, 'INVALID_INPUT', 'username')
    await reject({ username: 'a\u0000b', password: 'long-enough-password', confirmPassword: 'long-enough-password' }, 'INVALID_INPUT', 'username')
    await reject({ username: 'alan', password: 'a'.repeat(7), confirmPassword: 'a'.repeat(7) }, 'INVALID_INPUT', 'password')
    await reject({ username: 'alan', password: 'a'.repeat(129), confirmPassword: 'a'.repeat(129) }, 'INVALID_INPUT', 'password')
    await reject({ username: 'alan', password: 'long-enough-password', confirmPassword: 'long-enough-passworD' }, 'PASSWORD_MISMATCH', 'confirmPassword')
    assert.equal(env.database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count, 0)

    const eight = 'b'.repeat(8)
    const created = await env.call(AUTH_CHANNELS.setCredentials, sender, { username: '张 三', password: eight, confirmPassword: eight })
    assert.equal(created.ok, true)
    assert.equal(created.value.settings.auth.username, '张 三')
    assert.equal(created.value.settings.auth.loginEnabled, false)
    assert.equal(created.value.auth.loginEnabled, false)
    await reject({ username: '张 三', password: null, confirmPassword: null }, 'INVALID_INPUT', 'password')

    const long = 'c'.repeat(128)
    const updated = await env.call(AUTH_CHANNELS.setCredentials, sender, { username: '张 三', password: long, confirmPassword: long })
    assert.equal(updated.ok, true)
    assert.equal(await verifyPassword(long, env.database.prepare('SELECT password_hash AS hash FROM auth_user').get().hash), true)

    // 只改用户名：不提交密码，哈希不变，但版本必须递增以使其他窗口会话失效
    const before = { ...env.database.prepare('SELECT * FROM auth_user').get() }
    const renamed = await env.call(AUTH_CHANNELS.setCredentials, sender, { username: 'alan' })
    assert.equal(renamed.ok, true)
    const after = env.database.prepare('SELECT * FROM auth_user').get()
    assert.equal(after.username, 'alan')
    assert.equal(after.password_hash, before.password_hash)
    assert.equal(after.password_version, before.password_version + 1)
  } finally {
    env.database.close()
  }
})

test('unchanged credentials stay idempotent while enabling login', async () => {
  const env = setup()
  try {
    const sender = new FakeSender(24)
    env.track(sender)
    const input = {
      username: 'alan', password: '{{SECRET_kq7c2lsu}}', confirmPassword: '{{SECRET_kq7c2lsu}}'
    }
    assert.equal((await env.call(AUTH_CHANNELS.setCredentials, sender, input)).ok, true)
    const before = { ...env.database.prepare('SELECT * FROM auth_user').get() }

    const repeated = await env.call(AUTH_CHANNELS.setCredentials, sender, input)
    assert.equal(repeated.ok, true)
    assert.deepEqual({ ...env.database.prepare('SELECT * FROM auth_user').get() }, before)

    const enabled = await env.call(AUTH_CHANNELS.setCredentials, sender, { ...input, enableLogin: true })
    assert.equal(enabled.ok, true)
    assert.equal(enabled.value.auth.signedIn, true)
    assert.deepEqual({ ...env.database.prepare('SELECT * FROM auth_user').get() }, before)
  } finally {
    env.database.close()
  }
})

test('login is refused while password login is disabled and stays generic otherwise', async (t) => {
  const env = setup()
  try {
    const sender = new FakeSender(15)
    env.track(sender)
    await env.call(AUTH_CHANNELS.setCredentials, sender, {
      username: 'alan', password: 'long-enough-password', confirmPassword: 'long-enough-password'
    })
    assert.deepEqual(await env.call(AUTH_CHANNELS.login, sender, { username: 'alan', password: 'long-enough-password' }), {
      ok: false,
      error: { code: 'LOGIN_DISABLED', message: '密码登录未开启' }
    })
    const enabled = await env.call(AUTH_CHANNELS.setCredentials, sender, {
      username: 'alan', password: 'long-enough-password', confirmPassword: 'long-enough-password', enableLogin: true
    })
    assert.equal(enabled.ok, true)
    assert.deepEqual(enabled.value.auth, { loginEnabled: true, username: 'alan', signedIn: true })

    const anonymous = new FakeSender(16)
    const failure = { ok: false, error: { code: 'INVALID_CREDENTIALS', message: '用户名或密码错误' } }
    assert.deepEqual(await env.call(AUTH_CHANNELS.login, anonymous, { username: 'alan', password: 'wrong-password' }), failure)
    assert.deepEqual(await env.call(AUTH_CHANNELS.login, anonymous, { username: 'nobody', password: 'long-enough-password' }), failure)
    assert.deepEqual(await env.call(AUTH_CHANNELS.login, anonymous, { username: 'alan', password: 'long-enough-password' }), {
      ok: true,
      value: { loginEnabled: true, username: 'alan', signedIn: true }
    })
    assert.equal((await env.call(AUTH_CHANNELS.login, anonymous, { username: 'alan', password: '' })).error.code, 'INVALID_INPUT')
  } finally {
    env.database.close()
  }
})

test('disabling login with the current password deletes persisted credentials', async () => {
  const env = setup()
  try {
    const sender = new FakeSender(25)
    env.track(sender)
    await env.call(AUTH_CHANNELS.setCredentials, sender, {
      username: 'alan', password: 'first-password', confirmPassword: 'first-password', enableLogin: true
    })

    const disabled = await env.call(AUTH_CHANNELS.disableLogin, sender, { currentPassword: 'first-password' })
    assert.equal(disabled.ok, true)
    assert.deepEqual(disabled.value, {
      settings: {
        auth: { loginEnabled: false, username: null, credentialConfigured: false },
        update: { autoCheck: true }
      },
      auth: { loginEnabled: false }
    })
    assert.equal(env.database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count, 0)
    assert.equal(env.database.prepare('SELECT value FROM app_settings WHERE section = ? AND "key" = ?').get('auth', 'loginEnabled').value, 'false')
    assert.deepEqual(env.call(AUTH_CHANNELS.getState, sender), { loginEnabled: false })
  } finally {
    env.database.close()
  }
})

test('wrong or missing current password leaves the account, switch and session unchanged', async () => {
  const env = setup()
  try {
    const sender = new FakeSender(27)
    env.track(sender)
    await env.call(AUTH_CHANNELS.setCredentials, sender, {
      username: 'alan', password: 'first-password', confirmPassword: 'first-password', enableLogin: true
    })
    const before = {
      account: { ...env.database.prepare('SELECT * FROM auth_user').get() },
      settings: readSettings(env.database)
    }

    const missing = await env.call(AUTH_CHANNELS.disableLogin, sender, {})
    assert.deepEqual(missing, {
      ok: false,
      error: { code: 'INVALID_INPUT', message: '请输入当前密码', path: 'currentPassword' }
    })
    const wrong = await env.call(AUTH_CHANNELS.disableLogin, sender, { currentPassword: 'not-the-password' })
    assert.deepEqual(wrong, {
      ok: false,
      error: { code: 'INVALID_CREDENTIALS', message: '当前密码错误', path: 'currentPassword' }
    })
    assert.deepEqual({ ...env.database.prepare('SELECT * FROM auth_user').get() }, before.account)
    assert.deepEqual(readSettings(env.database), before.settings)
    assert.deepEqual(env.call(AUTH_CHANNELS.getState, sender), {
      loginEnabled: true, username: 'alan', signedIn: true
    })
  } finally {
    env.database.close()
  }
})

test('settings:update cannot bypass password confirmation when disabling login', async () => {
  const env = setup()
  try {
    const sender = new FakeSender(26)
    env.track(sender)
    await env.call(AUTH_CHANNELS.setCredentials, sender, {
      username: 'alan', password: 'first-password', confirmPassword: 'first-password', enableLogin: true
    })
    const before = {
      account: { ...env.database.prepare('SELECT * FROM auth_user').get() },
      settings: readSettings(env.database)
    }

    const result = env.update(sender, { auth: { loginEnabled: false } })
    assert.deepEqual(result, {
      ok: false,
      error: { code: 'INVALID_INPUT', message: '请输入当前密码', path: 'auth.loginEnabled' }
    })
    assert.deepEqual({ ...env.database.prepare('SELECT * FROM auth_user').get() }, before.account)
    assert.deepEqual(readSettings(env.database), before.settings)
    assert.deepEqual(env.call(AUTH_CHANNELS.getState, sender), {
      loginEnabled: true, username: 'alan', signedIn: true
    })
  } finally {
    env.database.close()
  }
})

test('disabling login clears every session and reopens business channels', async (t) => {
  const env = setup()
  try {
    const sender = new FakeSender(17)
    const other = new FakeSender(18)
    env.track(sender, other)
    let sideEffects = 0
    protectedHandle('goods:list', () => { sideEffects += 1; return ['visible'] })
    const guarded = (target) => handlers.get('goods:list')({ sender: target })

    await env.call(AUTH_CHANNELS.setCredentials, sender, {
      username: 'alan', password: 'long-enough-password', confirmPassword: 'long-enough-password', enableLogin: true
    })
    await assert.rejects(async () => guarded(other), /UNAUTHENTICATED/)
    assert.equal(sideEffects, 0)
    assert.deepEqual(sentOn(other, AUTH_CHANNELS.stateChanged).at(-1), {
      loginEnabled: true, username: 'alan', signedIn: false
    })
    assert.deepEqual(guarded(sender), ['visible'])
    assert.equal(sideEffects, 1)

    other.sent.length = 0
    const disabled = await env.call(AUTH_CHANNELS.disableLogin, sender, { currentPassword: 'long-enough-password' })
    assert.equal(disabled.ok, true)
    assert.deepEqual(disabled.value.auth, { loginEnabled: false })
    assert.equal(env.database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count, 0)
    assert.deepEqual(env.call(AUTH_CHANNELS.getState, sender), { loginEnabled: false })
    assert.deepEqual(env.call(AUTH_CHANNELS.getState, other), { loginEnabled: false })
    assert.deepEqual(sentOn(other, AUTH_CHANNELS.stateChanged).at(-1), { loginEnabled: false })
    assert.equal(sentOn(other, SETTINGS_CHANNELS.changed).length, 1)
    // 关闭后业务通道对任何窗口放行
    assert.deepEqual(guarded(other), ['visible'])
    assert.equal(sideEffects, 2)
  } finally {
    env.database.close()
  }
})

test('logged-out windows fall back to the passwordless state after login is switched off', async () => {
  const env = setup()
  try {
    const sender = new FakeSender(19)
    env.track(sender)
    await env.call(AUTH_CHANNELS.setCredentials, sender, {
      username: 'alan', password: 'long-enough-password', confirmPassword: 'long-enough-password', enableLogin: true
    })
    assert.deepEqual(env.call(AUTH_CHANNELS.logout, sender), { loginEnabled: true, username: 'alan', signedIn: false })
    assert.deepEqual(env.call(AUTH_CHANNELS.logout, sender), { loginEnabled: true, username: 'alan', signedIn: false })
    assert.equal(env.auth.isAccessAllowed(), false)
    // 未登录窗口不能关闭密码登录
    assert.equal((await env.call(AUTH_CHANNELS.disableLogin, sender, { currentPassword: 'long-enough-password' })).error.code, 'UNAUTHENTICATED')
    await env.call(AUTH_CHANNELS.login, sender, { username: 'alan', password: 'long-enough-password' })
    assert.equal((await env.call(AUTH_CHANNELS.disableLogin, sender, { currentPassword: 'long-enough-password' })).ok, true)
    assert.equal(env.auth.isAccessAllowed(), true)
  } finally {
    env.database.close()
  }
})

test('concurrent credential writes keep the password version monotonic', async (t) => {
  const env = setup()
  try {
    const first = new FakeSender(20)
    const second = new FakeSender(21)
    env.track(first, second)
    const results = await Promise.all([
      env.call(AUTH_CHANNELS.setCredentials, first, { username: 'alan', password: 'first-password-1', confirmPassword: 'first-password-1' }),
      env.call(AUTH_CHANNELS.setCredentials, second, { username: 'alan', password: 'second-password-2', confirmPassword: 'second-password-2' })
    ])
    assert.equal(results.filter((result) => result.ok).length, 2)
    const row = env.database.prepare('SELECT * FROM auth_user').get()
    assert.equal(row.password_version, 2)
    assert.equal(await verifyPassword('second-password-2', row.password_hash), true)
    assert.equal(await verifyPassword('first-password-1', row.password_hash), false)
  } finally {
    env.database.close()
  }
})

test('a stored switch without credentials degrades to passwordless instead of locking the app', (t) => {
  const env = setup()
  try {
    env.database
      .prepare('INSERT INTO app_settings (section, "key", value, updated_at) VALUES (?, ?, ?, ?)')
      .run('auth', 'loginEnabled', 'true', new Date().toISOString())
    const sender = new FakeSender(22)
    env.track(sender)
    assert.deepEqual(readSettings(env.database).auth, {
      loginEnabled: false,
      username: null,
      credentialConfigured: false
    })
    assert.deepEqual(env.call(AUTH_CHANNELS.getState, sender), { loginEnabled: false })
    assert.equal(env.auth.isAccessAllowed(), true)
  } finally {
    env.database.close()
  }
})

test('writeSettings reports the keys it really changed', async () => {
  const env = setup()
  try {
    assert.equal((await env.call(AUTH_CHANNELS.setCredentials, new FakeSender(23), {
      username: 'alan', password: 'long-enough-password', confirmPassword: 'long-enough-password', enableLogin: true
    })).ok, true)
    const first = writeSettings(env.database, { auth: { loginEnabled: false } })
    assert.equal(first.ok, true)
    assert.deepEqual(first.changedKeys, ['auth.loginEnabled'])
    const second = writeSettings(env.database, { auth: { loginEnabled: false } })
    assert.equal(second.ok, true)
    assert.deepEqual(second.changedKeys, [])
  } finally {
    env.database.close()
  }
})

test('update.autoCheck can be toggled and validated like other stored settings', () => {
  const env = setup()
  try {
    const sender = new FakeSender(99)
    env.track(sender)
    const updated = env.update(sender, { update: { autoCheck: false } })
    assert.equal(updated.ok, true)
    assert.equal(updated.value.settings.update.autoCheck, false)
    assert.equal(readSettings(env.database).update.autoCheck, false)

    const bad = env.update(sender, { update: { autoCheck: 'no' } })
    assert.equal(bad.ok, false)
    assert.equal(bad.error.path, 'update.autoCheck')
    assert.equal(readSettings(env.database).update.autoCheck, false)
  } finally {
    env.database.close()
  }
})
