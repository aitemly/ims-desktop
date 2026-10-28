import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { after, before, test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'vite'

let server
let runMigrations
let createAuthUser
let hashPasswordSync
let verifyPassword
let AuthService
let AUTH_CHANNELS
let registerAuthHandlers
let protectedHandle
const handlers = new Map()
const exposed = new Map()
const listeners = new Map()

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
  globalThis.__imsAuthTest = { handlers, exposed, listeners, sender: null }
  server = await createServer({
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
          export const ipcMain = { handle: (name, handler) => globalThis.__imsAuthTest.handlers.set(name, handler) };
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
  ;({ runMigrations } = await server.ssrLoadModule('/src/main/migrations/index.ts'))
  ;({ up: createAuthUser } = await server.ssrLoadModule('/src/main/migrations/012-create-auth-user.ts'))
  ;({ hashPasswordSync, verifyPassword } = await server.ssrLoadModule('/src/main/password.ts'))
  ;({ AuthService, registerAuthHandlers } = await server.ssrLoadModule('/src/main/auth.ts'))
  ;({ protectedHandle } = await server.ssrLoadModule('/src/main/auth-guard.ts'))
  ;({ AUTH_CHANNELS } = await server.ssrLoadModule('/src/shared/auth.ts'))
  await server.ssrLoadModule('/src/preload/index.ts')
})

after(async () => {
  await server?.close()
  delete globalThis.__imsAuthTest
})

function migratedDatabase() {
  const database = new DatabaseSync(':memory:')
  assert.equal(runMigrations(database), 12)
  return database
}

test('migration 12 creates one salted admin and never resets it when repeated', async () => {
  const database = migratedDatabase()
  try {
    const original = { ...database.prepare('SELECT * FROM auth_user').get() }
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count, 1)
    assert.equal(original.id, 1)
    assert.equal(original.username, 'admin')
    assert.equal(original.must_change_password, 1)
    assert.equal(original.password_version, 1)
    assert.match(original.password_hash, /^scrypt\$v=1\$N=32768\$r=8\$p=1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{86}$/)
    assert.ok(!original.password_hash.includes('1234546'))
    assert.equal(await verifyPassword('1234546', original.password_hash), true)
    assert.equal(await verifyPassword('incorrect', original.password_hash), false)

    database.prepare('UPDATE auth_user SET must_change_password = 0, password_version = 4, updated_at = ? WHERE id = 1').run('changed-at')
    const changed = { ...database.prepare('SELECT * FROM auth_user').get() }
    createAuthUser(database)
    assert.deepEqual({ ...database.prepare('SELECT * FROM auth_user').get() }, changed)
    assert.equal(runMigrations(database), 12)
    assert.deepEqual({ ...database.prepare('SELECT * FROM auth_user').get() }, changed)
    assert.throws(() => database.prepare("INSERT INTO auth_user (id, username, password_hash, created_at, updated_at) VALUES (2, 'other', 'x', '', '')").run())
  } finally {
    database.close()
  }
})

test('default admin hashes use independent random salts', () => {
  const first = migratedDatabase()
  const second = migratedDatabase()
  try {
    const firstHash = first.prepare('SELECT password_hash AS hash FROM auth_user').get().hash
    const secondHash = second.prepare('SELECT password_hash AS hash FROM auth_user').get().hash
    assert.notEqual(firstHash, secondHash)
  } finally {
    first.close()
    second.close()
  }
})

test('password hashes reject malformed or unsupported encodings without authenticating', async () => {
  const valid = hashPasswordSync('a-long-enough-password')
  assert.equal(await verifyPassword('a-long-enough-password', valid), true)
  assert.equal(await verifyPassword('wrong-password', valid), false)
  for (const encoded of ['', 'plaintext', valid.replace('v=1', 'v=2'), valid.replace('N=32768', 'N=2'), valid.slice(0, -1)]) {
    assert.equal(await verifyPassword('a-long-enough-password', encoded), false)
  }
})

test('login uses generic credential failures and requires password change on first success', async () => {
  const database = migratedDatabase()
  try {
    const service = new AuthService(database)
    const sender = new FakeSender(1)
    assert.deepEqual(service.getSession(sender), { status: 'unauthenticated' })
    const failure = { ok: false, error: { code: 'INVALID_CREDENTIALS', message: '用户名或密码错误' } }
    assert.deepEqual(await service.login(sender, { username: 'nobody', password: '1234546' }), failure)
    assert.deepEqual(await service.login(sender, { username: 'admin', password: 'incorrect' }), failure)
    for (const input of [null, {}, { username: '', password: '1234546' }, { username: 'admin', password: '' }, { username: 'admin', password: 1234546 }]) {
      assert.equal((await service.login(sender, input)).error.code, 'INVALID_INPUT')
    }
    assert.deepEqual(await service.login(sender, { username: ' admin ', password: '1234546' }), {
      ok: true,
      value: { status: 'password-change-required', username: 'admin' }
    })
    assert.deepEqual(service.getSession(sender), { status: 'password-change-required', username: 'admin' })
    assert.deepEqual(sender.sent.at(-1), {
      channel: AUTH_CHANNELS.sessionChanged,
      payload: { status: 'password-change-required', username: 'admin' }
    })
  } finally {
    database.close()
  }
})

test('password validation failures leave the stored account unchanged', async () => {
  const database = migratedDatabase()
  try {
    const service = new AuthService(database)
    const sender = new FakeSender(2)
    const original = { ...database.prepare('SELECT * FROM auth_user').get() }
    assert.equal((await service.changePassword(sender, { currentPassword: '1234546', newPassword: 'new-password', confirmPassword: 'new-password' })).error.code, 'UNAUTHENTICATED')
    await service.login(sender, { username: 'admin', password: '1234546' })
    const cases = [
      [{ currentPassword: 'wrong', newPassword: 'new-password', confirmPassword: 'new-password' }, 'INVALID_CREDENTIALS'],
      [{ currentPassword: '1234546', newPassword: 'short', confirmPassword: 'short' }, 'INVALID_INPUT'],
      [{ currentPassword: '1234546', newPassword: 'x'.repeat(129), confirmPassword: 'x'.repeat(129) }, 'INVALID_INPUT'],
      [{ currentPassword: '1234546', newPassword: 'new-password', confirmPassword: 'different-password' }, 'PASSWORD_MISMATCH'],
      [{ currentPassword: '', newPassword: 'new-password', confirmPassword: 'new-password' }, 'INVALID_INPUT'],
      [{ currentPassword: '1234546', newPassword: 12345678, confirmPassword: 12345678 }, 'INVALID_INPUT']
    ]
    for (const [input, code] of cases) {
      const result = await service.changePassword(sender, input)
      assert.equal(result.ok, false)
      assert.equal(result.error.code, code)
      assert.deepEqual({ ...database.prepare('SELECT * FROM auth_user').get() }, original)
      assert.equal(service.getSession(sender).status, 'password-change-required')
    }
    assert.equal((await service.changePassword(sender, {
      currentPassword: '1234546', newPassword: 'password-one', confirmPassword: 'password-one'
    })).ok, true)
    const unchanged = await service.changePassword(sender, {
      currentPassword: 'password-one', newPassword: 'password-one', confirmPassword: 'password-one'
    })
    assert.equal(unchanged.error.code, 'PASSWORD_UNCHANGED')
    assert.equal(unchanged.error.field, 'newPassword')
  } finally {
    database.close()
  }
})

test('successful password change keeps the current session, revokes others and survives reinitialization', async () => {
  const database = migratedDatabase()
  try {
    const service = new AuthService(database)
    const current = new FakeSender(3)
    const other = new FakeSender(4)
    await service.login(current, { username: 'admin', password: '1234546' })
    await service.login(other, { username: 'admin', password: '1234546' })
    const result = await service.changePassword(current, {
      currentPassword: '1234546', newPassword: 'new-password-2026', confirmPassword: 'new-password-2026'
    })
    assert.deepEqual(result, { ok: true, value: { status: 'authenticated', username: 'admin' } })
    assert.deepEqual(service.getSession(current), { status: 'authenticated', username: 'admin' })
    assert.deepEqual(service.getSession(other), { status: 'unauthenticated' })
    assert.deepEqual(other.sent.at(-1), { channel: AUTH_CHANNELS.sessionChanged, payload: { status: 'unauthenticated' } })
    const row = database.prepare('SELECT * FROM auth_user').get()
    assert.equal(row.must_change_password, 0)
    assert.equal(row.password_version, 2)
    assert.equal(await verifyPassword('new-password-2026', row.password_hash), true)
    assert.equal(await verifyPassword('1234546', row.password_hash), false)
    const changed = { ...row }
    createAuthUser(database)
    assert.equal(runMigrations(database), 12)
    assert.deepEqual({ ...database.prepare('SELECT * FROM auth_user').get() }, changed)

    const retry = new FakeSender(5)
    assert.equal((await service.login(retry, { username: 'admin', password: '1234546' })).error.code, 'INVALID_CREDENTIALS')
    assert.deepEqual(await service.login(retry, { username: 'admin', password: 'new-password-2026' }), {
      ok: true,
      value: { status: 'authenticated', username: 'admin' }
    })
  } finally {
    database.close()
  }
})

test('logout is idempotent, destroyed senders lose sessions, and image access requires full authentication', async () => {
  const database = migratedDatabase()
  try {
    const service = new AuthService(database)
    const sender = new FakeSender(6)
    assert.equal(service.hasAuthenticatedSession(), false)
    await service.login(sender, { username: 'admin', password: '1234546' })
    assert.equal(service.hasAuthenticatedSession(), false)
    await service.changePassword(sender, { currentPassword: '1234546', newPassword: 'new-password', confirmPassword: 'new-password' })
    assert.equal(service.hasAuthenticatedSession(), true)
    assert.deepEqual(service.logout(sender), { status: 'unauthenticated' })
    assert.deepEqual(service.logout(sender), { status: 'unauthenticated' })
    assert.equal(service.hasAuthenticatedSession(), false)

    await service.login(sender, { username: 'admin', password: 'new-password' })
    sender.destroyed = true
    sender.emit('destroyed')
    assert.deepEqual(service.getSession(sender), { status: 'unauthenticated' })
    assert.equal(service.hasAuthenticatedSession(), false)
  } finally {
    database.close()
  }
})

test('interleaved password changes cannot overwrite a newer password version', async () => {
  const database = migratedDatabase()
  try {
    const service = new AuthService(database)
    const first = new FakeSender(7)
    const second = new FakeSender(8)
    await service.login(first, { username: 'admin', password: '1234546' })
    await service.login(second, { username: 'admin', password: '1234546' })
    const results = await Promise.all([
      service.changePassword(first, { currentPassword: '1234546', newPassword: 'first-new-password', confirmPassword: 'first-new-password' }),
      service.changePassword(second, { currentPassword: '1234546', newPassword: 'second-new-password', confirmPassword: 'second-new-password' })
    ])
    assert.equal(results.filter((result) => result.ok).length, 1)
    assert.equal(results.filter((result) => !result.ok && result.error.code === 'UNAUTHENTICATED').length, 1)
    const row = database.prepare('SELECT * FROM auth_user').get()
    assert.equal(row.password_version, 2)
    const winner = results[0].ok ? 'first-new-password' : 'second-new-password'
    const loser = results[0].ok ? 'second-new-password' : 'first-new-password'
    assert.equal(await verifyPassword(winner, row.password_hash), true)
    assert.equal(await verifyPassword(loser, row.password_hash), false)
  } finally {
    database.close()
  }
})

test('IPC guard rejects unauthenticated and password-change-required calls before business side effects', async () => {
  const database = migratedDatabase()
  try {
    const service = new AuthService(database)
    registerAuthHandlers(service)
    const sender = new FakeSender(9)
    const event = { sender }
    let sideEffects = 0
    protectedHandle('goods:list', () => { sideEffects += 1; return ['visible'] })
    const call = (channel, ...args) => handlers.get(channel)(event, ...args)

    await assert.rejects(async () => call('goods:list'), /UNAUTHENTICATED/)
    assert.equal(sideEffects, 0)
    assert.deepEqual(sender.sent.at(-1).payload, { status: 'unauthenticated' })
    assert.deepEqual(await call(AUTH_CHANNELS.login, { username: 'admin', password: '1234546' }), {
      ok: true,
      value: { status: 'password-change-required', username: 'admin' }
    })
    await assert.rejects(async () => call('goods:list'), /PASSWORD_CHANGE_REQUIRED/)
    assert.equal(sideEffects, 0)
    assert.deepEqual(sender.sent.at(-1).payload, { status: 'password-change-required', username: 'admin' })
    assert.equal((await call(AUTH_CHANNELS.changePassword, {
      currentPassword: '1234546', newPassword: 'new-password', confirmPassword: 'new-password'
    })).ok, true)
    assert.deepEqual(call('goods:list'), ['visible'])
    assert.equal(sideEffects, 1)
    assert.deepEqual(call(AUTH_CHANNELS.logout), { status: 'unauthenticated' })
    await assert.rejects(async () => call('goods:list'), /UNAUTHENTICATED/)
    assert.equal(sideEffects, 1)
  } finally {
    database.close()
  }
})

test('preload exposes only the frozen auth bridge and unsubscribes the same session listener', async () => {
  const database = migratedDatabase()
  try {
    const service = new AuthService(database)
    registerAuthHandlers(service)
    const sender = new FakeSender(10)
    globalThis.__imsAuthTest.sender = sender
    const api = exposed.get('authApi')
    assert.ok(api)
    assert.deepEqual(await api.getSession(), { status: 'unauthenticated' })
    let received
    const unsubscribe = api.onSessionChanged((session) => { received = session })
    listeners.get(AUTH_CHANNELS.sessionChanged)({}, { status: 'authenticated', username: 'admin' })
    assert.deepEqual(received, { status: 'authenticated', username: 'admin' })
    unsubscribe()
    assert.equal(listeners.has(AUTH_CHANNELS.sessionChanged), false)
    const result = await api.login({ username: 'admin', password: '1234546' })
    assert.equal(result.ok, true)
    assert.equal(JSON.stringify(result).includes('sessionId'), false)
    assert.equal(JSON.stringify(result).includes('password_hash'), false)
  } finally {
    globalThis.__imsAuthTest.sender = null
    database.close()
  }
})
