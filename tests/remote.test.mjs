import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createTestViteServer } from './helpers/test-server.mjs'

let server
let normalizeRemoteServiceUrl
let RemoteConfigurationError
let RemoteHttpError
let RemoteHttpClient
let RemoteConnectionConfigStore
let RemoteSessionStore
let RemoteConnectionService
let AuthService
let registerAuthHandlers
let registerRemoteHandlers
let REMOTE_SESSION_FILE_NAME
let initializeAppSchema
let writeSettings

const NOW = Date.parse('2026-12-24T00:00:00Z')
const FUTURE = '2027-01-20T00:00:00.000Z'

before(async () => {
  globalThis.__imsRemoteTest = {
    fetch: async () => new Response(null, { status: 503 }),
    handlers: new Map(),
    windows: []
  }
  server = await createTestViteServer({
    root: resolve(fileURLToPath(new URL('..', import.meta.url))),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'test-remote-electron',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0test-remote-electron' : null },
      load(id) {
        if (id !== '\0test-remote-electron') return null
        return `
          export const app = { getPath: () => '/tmp/ims-remote-test' };
          export const net = { fetch: (...args) => globalThis.__imsRemoteTest.fetch(...args) };
          export const safeStorage = {};
          export const ipcMain = { handle: (name, handler) => globalThis.__imsRemoteTest.handlers.set(name, handler) };
          export const BrowserWindow = {
            getAllWindows: () => globalThis.__imsRemoteTest.windows.map((sender) => ({
              isDestroyed: () => sender.destroyed,
              webContents: sender
            }))
          };
        `
      }
    }]
  })

  ;({ normalizeRemoteServiceUrl } = await server.ssrLoadModule('/src/main/remote/url.ts'))
  ;({ RemoteConfigurationError, RemoteHttpError } = await server.ssrLoadModule('/src/main/remote/errors.ts'))
  ;({ RemoteHttpClient } = await server.ssrLoadModule('/src/main/remote/client.ts'))
  ;({ RemoteConnectionConfigStore } = await server.ssrLoadModule('/src/main/remote/config-store.ts'))
  ;({ RemoteSessionStore, REMOTE_SESSION_FILE_NAME } = await server.ssrLoadModule('/src/main/remote/session-store.ts'))
  ;({ RemoteConnectionService } = await server.ssrLoadModule('/src/main/remote/service.ts'))
  ;({ AuthService, registerAuthHandlers } = await server.ssrLoadModule('/src/main/auth.ts'))
  ;({ registerRemoteHandlers } = await server.ssrLoadModule('/src/main/remote/ipc.ts'))
  ;({ initializeAppSchema } = await server.ssrLoadModule('/src/main/app-storage/schema.ts'))
  ;({ writeSettings } = await server.ssrLoadModule('/src/main/settings/store.ts'))
})

after(async () => {
  await server?.close()
  delete globalThis.__imsRemoteTest
})

async function temporaryDirectory() {
  return mkdtemp(join(tmpdir(), 'ims-remote-'))
}

function createSecureStorage({ available = true, backend = 'gnome_libsecret', failEncryption = false } = {}) {
  const magic = Buffer.from('IMS')
  const transform = (value) => Buffer.from(value).map((byte) => byte ^ 0x5a)
  return {
    available,
    backend,
    isEncryptionAvailable() { return this.available },
    getSelectedStorageBackend() { return this.backend },
    encryptString(plainText) {
      if (failEncryption) throw new Error('encryption failed')
      return Buffer.concat([magic, transform(Buffer.from(plainText))])
    },
    decryptString(encrypted) {
      if (!encrypted.subarray(0, magic.length).equals(magic)) throw new Error('not encrypted')
      return transform(encrypted.subarray(magic.length)).toString('utf8')
    }
  }
}

function createSession(overrides = {}) {
  return {
    serviceUrl: 'https://ims.example/ims',
    username: 'admin',
    token: 'opaque-' + 'session',
    expiresAt: FUTURE,
    ...overrides
  }
}

function createSessionStore(directory, options = {}) {
  return new RemoteSessionStore({
    directory,
    secureStorage: options.secureStorage ?? createSecureStorage(),
    now: options.now ?? (() => NOW),
    platform: options.platform ?? 'darwin'
  })
}

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers }
  })
}

function errorResponse(code, message, status, headers = {}) {
  return jsonResponse({ ok: false, error: { code, message, requestId: 'server-request-id' } }, status, headers)
}

function createClient(fetchImpl, options = {}) {
  return new RemoteHttpClient({
    serviceUrl: options.serviceUrl ?? 'https://ims.example/ims',
    session: options.session,
    fetch: fetchImpl,
    requestId: options.requestId ?? (() => 'client-request-id'),
    maxResponseBytes: options.maxResponseBytes
  })
}

function createSessionClient(token = 'remote-token') {
  const session = {
    token,
    clears: 0,
    getAccessToken() { return this.token },
    async clear() {
      this.clears += 1
      this.token = null
    }
  }
  return session
}

function abortingFetch() {
  return (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
}

test('service URLs are normalized and only secure or loopback origins are accepted', () => {
  assert.equal(normalizeRemoteServiceUrl(' https://IMS.Example/ims/ '), 'https://ims.example/ims')
  assert.equal(normalizeRemoteServiceUrl('https://ims.example'), 'https://ims.example')
  assert.equal(normalizeRemoteServiceUrl('http://localhost:8000/'), 'http://localhost:8000')
  assert.equal(normalizeRemoteServiceUrl('http://127.0.0.1:8000'), 'http://127.0.0.1:8000')
  assert.equal(normalizeRemoteServiceUrl('http://[::1]:8000'), 'http://[::1]:8000')

  for (const value of [
    '', '   ', null, 42, 'ims.example', 'ftp://ims.example', 'http://ims.example',
    'https://user:secret@ims.example', 'https://ims.example/ims?token=1',
    'https://ims.example/ims#fragment', 'https://ims.example\\ims', 'https://ims.example/ims//v1'
  ]) {
    assert.throws(
      () => normalizeRemoteServiceUrl(value),
      (error) => error instanceof RemoteConfigurationError && error.code === 'INVALID_REMOTE_URL',
      JSON.stringify(value)
    )
  }
})

test('connection config is validated, persisted atomically and never accepts tokens', () => {
  const database = new DatabaseSync(':memory:')
  initializeAppSchema(database)
  const store = new RemoteConnectionConfigStore(database)
  assert.deepEqual(store.load(), { serviceUrl: '', username: '' })

  assert.deepEqual(
    store.save({ serviceUrl: ' HTTPS://IMS.Example/ims/ ', username: ' admin ' }),
    { serviceUrl: 'https://ims.example/ims', username: 'admin' }
  )
  assert.deepEqual(store.load(), { serviceUrl: 'https://ims.example/ims', username: 'admin' })
  assert.deepEqual(
    database.prepare('SELECT section, "key" AS key, value FROM app_settings ORDER BY "key"').all()
      .map((row) => ({ ...row })),
    [
      { section: 'remote', key: 'serviceUrl', value: '"https://ims.example/ims"' },
      { section: 'remote', key: 'username', value: '"admin"' }
    ]
  )

  for (const input of [
    null,
    [],
    { serviceUrl: 'http://ims.example' },
    { serviceUrl: 'https://ims.example', username: 42 },
    { serviceUrl: 'https://ims.example', username: 'admin\nroot' },
    { serviceUrl: 'https://ims.example', username: 'x'.repeat(129) }
  ]) {
    assert.throws(() => store.save(input), RemoteConfigurationError)
  }
  assert.deepEqual(store.load(), { serviceUrl: 'https://ims.example/ims', username: 'admin' })

  assert.deepEqual(store.save({ serviceUrl: '', username: 'ignored' }), { serviceUrl: '', username: '' })
  assert.deepEqual(store.load(), { serviceUrl: '', username: '' })

  const bypass = writeSettings(database, { remote: { serviceUrl: 'https://attacker.example' } })
  assert.equal(bypass.ok, false)
  assert.equal(bypass.error.code, 'UNKNOWN_SECTION')
  assert.deepEqual(store.load(), { serviceUrl: '', username: '' })
  database.close()
})

test('invalid stored connection values are ignored without exposing them', () => {
  const database = new DatabaseSync(':memory:')
  initializeAppSchema(database)
  const now = new Date().toISOString()
  database.prepare('INSERT INTO app_settings VALUES (?, ?, ?, ?)').run('remote', 'serviceUrl', '"http://ims.example"', now)
  database.prepare('INSERT INTO app_settings VALUES (?, ?, ?, ?)').run('remote', 'username', '"admin"', now)

  const warnings = []
  const originalWarn = console.warn
  console.warn = (message) => warnings.push(message)
  try {
    assert.deepEqual(new RemoteConnectionConfigStore(database).load(), { serviceUrl: '', username: '' })
  } finally {
    console.warn = originalWarn
    database.close()
  }
  assert.deepEqual(warnings, ['Ignoring invalid stored remote setting remote.serviceUrl'])
})

test('sessions persist through safeStorage with atomic 0600 files and no plaintext token', async () => {
  const directory = await temporaryDirectory()
  try {
    const store = createSessionStore(directory)
    assert.deepEqual(await store.save(createSession()), { persisted: true })
    assert.equal(store.getAccessToken(), 'opaque-session')

    const file = join(directory, REMOTE_SESSION_FILE_NAME)
    const metadata = await stat(file)
    assert.equal(metadata.mode & 0o777, 0o600)
    const encrypted = await readFile(file)
    assert.equal(encrypted.includes(Buffer.from('opaque-session')), false)
    assert.deepEqual((await readdir(directory)).filter((name) => name.endsWith('.tmp')), [])

    const restored = createSessionStore(directory)
    assert.deepEqual(await restored.restore('https://ims.example/ims'), createSession())
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('session restore rejects origin mismatches, expiry, corruption and permissive modes', async () => {
  const directory = await temporaryDirectory()
  const file = join(directory, REMOTE_SESSION_FILE_NAME)
  try {
    const store = createSessionStore(directory)
    await store.save(createSession())

    const mismatch = createSessionStore(directory)
    assert.equal(await mismatch.restore('https://other.example'), null)
    await assert.rejects(stat(file), { code: 'ENOENT' })

    await store.save(createSession())
    const expired = createSessionStore(directory, { now: () => Date.parse('2027-02-01T00:00:00Z') })
    assert.equal(await expired.restore('https://ims.example/ims'), null)
    await assert.rejects(stat(file), { code: 'ENOENT' })

    await store.save(createSession())
    await writeFile(file, Buffer.from('not an encrypted session'), { mode: 0o600 })
    const corrupted = createSessionStore(directory)
    assert.equal(await corrupted.restore('https://ims.example/ims'), null)
    await assert.rejects(stat(file), { code: 'ENOENT' })

    await store.save(createSession())
    await writeFile(file, await readFile(file))
    await chmod(file, 0o644)
    const permissive = createSessionStore(directory)
    assert.equal(await permissive.restore('https://ims.example/ims'), null)
    await assert.rejects(stat(file), { code: 'ENOENT' })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('unsafe persistence degrades to memory only and stale encrypted files are removed', async () => {
  const directory = await temporaryDirectory()
  const file = join(directory, REMOTE_SESSION_FILE_NAME)
  try {
    const available = createSessionStore(directory)
    await available.save(createSession())
    assert.equal((await stat(file)).isFile(), true)

    for (const [secureStorage, reason] of [
      [createSecureStorage({ available: false }), 'UNAVAILABLE'],
      [createSecureStorage({ backend: 'basic_text' }), 'UNAVAILABLE'],
      [createSecureStorage({ backend: 'unknown' }), 'UNAVAILABLE']
    ]) {
      const store = createSessionStore(directory, { secureStorage, platform: 'linux' })
      assert.equal(store.getPersistenceStatus().available, false)
      assert.deepEqual(await store.save(createSession({ token: `${reason}-token` })), { persisted: false, reason })
      assert.equal(store.getAccessToken(), `${reason}-token`)
      await assert.rejects(stat(file), { code: 'ENOENT' })
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('invalid sessions are rejected and persistence failures keep only the new memory session', async () => {
  const directory = await temporaryDirectory()
  try {
    const store = createSessionStore(directory)
    for (const session of [
      null,
      {},
      createSession({ serviceUrl: 'http://ims.example' }),
      createSession({ token: '' }),
      createSession({ token: 'line\nbreak' }),
      createSession({ username: '' }),
      createSession({ expiresAt: 'not-a-date' }),
      createSession({ expiresAt: '2020-01-01T00:00:00Z' })
    ]) {
      await assert.rejects(
        () => store.save(session),
        (error) => error instanceof RemoteConfigurationError && error.code === 'INVALID_REMOTE_SESSION'
      )
    }
    assert.equal(store.get(), null)

    const blockedDirectory = join(directory, 'blocked')
    await writeFile(blockedDirectory, 'not a directory')
    const blocked = createSessionStore(blockedDirectory)
    assert.deepEqual(await blocked.save(createSession()), { persisted: false, reason: 'WRITE_FAILED' })
    assert.equal(blocked.getAccessToken(), 'opaque-session')

    await blocked.clear()
    assert.equal(blocked.get(), null)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('requests preserve the base path and attach contract, auth and concurrency headers', async () => {
  const calls = []
  const session = createSessionClient()
  const client = createClient(async (url, init) => {
    calls.push({ url, init })
    return jsonResponse({ ok: true, value: { id: '1' } }, 200, { etag: '"7"', 'x-request-id': 'server-id' })
  }, { session })

  const result = await client.request({
    path: '/api/v1/goods',
    query: { page: 2, keyword: null, exact: true },
    ifMatch: '"42"',
    undoContext: 'undo-context-id'
  })

  assert.deepEqual(result, {
    ok: true,
    value: { id: '1' },
    status: 200,
    requestId: 'server-id',
    etag: '"7"'
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://ims.example/ims/api/v1/goods?page=2&exact=true')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(calls[0].init.cache, 'no-store')
  assert.equal(calls[0].init.credentials, 'omit')
  assert.equal(calls[0].init.headers.get('accept'), 'application/json')
  assert.equal(calls[0].init.headers.get('authorization'), 'Bearer remote-token')
  assert.equal(calls[0].init.headers.get('x-client-contract-version'), '1')
  assert.equal(calls[0].init.headers.get('x-request-id'), 'client-request-id')
  assert.equal(calls[0].init.headers.get('if-match'), '"42"')
  assert.equal(calls[0].init.headers.get('x-undo-context'), 'undo-context-id')
})

test('JSON bodies, public requests and 204 responses are handled without auth leakage', async () => {
  const calls = []
  const session = createSessionClient()
  const client = createClient(async (url, init) => {
    calls.push({ url, init })
    return calls.length === 1
      ? jsonResponse({ ok: true, value: { token: 'issued' } })
      : new Response(null, { status: 204 })
  }, { session })

  const login = await client.request({
    method: 'POST',
    path: '/api/v1/auth/login',
    authenticated: false,
    body: { username: 'admin', credential: 'secret' }
  })
  assert.deepEqual(login, { ok: true, value: { token: 'issued' }, status: 200, requestId: 'client-request-id', etag: null })
  assert.equal(calls[0].init.headers.get('authorization'), null)
  assert.equal(calls[0].init.headers.get('content-type'), 'application/json')
  assert.deepEqual(JSON.parse(calls[0].init.body), { username: 'admin', credential: 'secret' })

  const logout = await client.request({ method: 'DELETE', path: '/api/v1/auth/session' })
  assert.deepEqual(logout, { ok: true, value: undefined, status: 204, requestId: 'client-request-id', etag: null })
})

test('business failures keep the API envelope and request id', async () => {
  const client = createClient(
    async () => errorResponse('CONFLICT', '数据已被修改', 409, { 'x-request-id': 'header-id' }),
    { session: createSessionClient() }
  )
  const result = await client.request({ path: '/api/v1/goods/1' })
  assert.deepEqual(result, {
    ok: false,
    error: { code: 'CONFLICT', message: '数据已被修改', requestId: 'server-request-id' },
    status: 409,
    requestId: 'header-id',
    etag: null
  })
})

test('only UNAUTHENTICATED 401 responses invalidate an authenticated session', async () => {
  const expired = createSessionClient()
  const expiredClient = createClient(async () => errorResponse('UNAUTHENTICATED', '令牌已失效', 401), { session: expired })
  await assert.rejects(
    () => expiredClient.request({ path: '/api/v1/goods' }),
    (error) => error instanceof RemoteHttpError && error.code === 'UNAUTHENTICATED' && error.status === 401
  )
  assert.equal(expired.clears, 1)
  assert.equal(expired.token, null)

  const login = createSessionClient()
  const loginClient = createClient(async () => errorResponse('INVALID_CREDENTIALS', '账号或密码错误', 401), { session: login })
  const loginResult = await loginClient.request({ method: 'POST', path: '/api/v1/auth/login', authenticated: false })
  assert.equal(loginResult.ok, false)
  assert.equal(login.clears, 0)

  const credentials = createSessionClient()
  const credentialsClient = createClient(
    async () => errorResponse('INVALID_CREDENTIALS', '当前密码错误', 401),
    { session: credentials }
  )
  const credentialsResult = await credentialsClient.request({ method: 'PATCH', path: '/api/v1/auth/credentials' })
  assert.equal(credentialsResult.ok, false)
  assert.equal(credentials.clears, 0)

  const malformed = createSessionClient()
  const malformedClient = createClient(
    async () => new Response('<html>login</html>', { status: 401, headers: { 'content-type': 'text/html' } }),
    { session: malformed }
  )
  await assert.rejects(
    () => malformedClient.request({ path: '/api/v1/goods' }),
    (error) => error instanceof RemoteHttpError && error.code === 'INVALID_SERVER_RESPONSE'
  )
  assert.equal(malformed.clears, 1)
})

test('missing tokens and unsafe request paths fail before any network request', async () => {
  let calls = 0
  const client = createClient(async () => {
    calls += 1
    return jsonResponse({ ok: true, value: null })
  })

  await assert.rejects(
    () => client.request({ path: '/api/v1/goods' }),
    (error) => error instanceof RemoteHttpError && error.code === 'UNAUTHENTICATED'
  )
  for (const path of [
    'https://evil.example/api',
    '//evil.example/api',
    '/api/v1?x=1',
    '/api/../up',
    '/api/%2e%2e/up',
    '/api\\v1'
  ]) {
    await assert.rejects(() => client.request({ path, authenticated: false }), TypeError)
  }
  assert.equal(calls, 0)
})

test('malformed, oversized and status-inconsistent responses are rejected', async () => {
  const invalidBodies = [
    new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }),
    jsonResponse({ value: {} }),
    jsonResponse({ ok: false, error: { code: 'CONFLICT', message: 'x' } }, 200),
    jsonResponse({ ok: true, value: {} }, 409),
    jsonResponse({ ok: false, error: { code: 'CONFLICT', message: 'x' } }, 409),
    new Response('{}', { status: 200, headers: { 'content-type': 'application/json', 'content-length': '999999' } })
  ]

  for (const response of invalidBodies) {
    const client = createClient(async () => response.clone())
    await assert.rejects(
      () => client.request({ path: '/api/v1/goods', authenticated: false }),
      (error) => error instanceof RemoteHttpError && error.code === 'INVALID_SERVER_RESPONSE'
    )
  }

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"ok":true,"value":"'))
      controller.enqueue(new TextEncoder().encode('x'.repeat(64)))
      controller.close()
    }
  })
  const limited = createClient(
    async () => new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }),
    { maxResponseBytes: 16 }
  )
  await assert.rejects(
    () => limited.request({ path: '/api/v1/goods', authenticated: false }),
    (error) => error instanceof RemoteHttpError && error.code === 'INVALID_SERVER_RESPONSE'
  )
})

test('unsupported API contract versions are typed protocol errors', async () => {
  const client = createClient(async () => errorResponse('API_VERSION_UNSUPPORTED', '客户端版本过旧', 426))
  await assert.rejects(
    () => client.request({ path: '/api/v1/goods', authenticated: false }),
    (error) => error instanceof RemoteHttpError && error.code === 'API_VERSION_UNSUPPORTED' && error.status === 426
  )
})

test('timeouts distinguish reads from writes with unknown outcomes', async () => {
  const readClient = createClient(abortingFetch())
  await assert.rejects(
    () => readClient.request({ path: '/api/v1/goods', authenticated: false, timeoutMs: 5 }),
    (error) => error instanceof RemoteHttpError && error.code === 'TIMEOUT'
  )

  const writeClient = createClient(abortingFetch())
  await assert.rejects(
    () => writeClient.request({ method: 'POST', path: '/api/v1/goods', authenticated: false, timeoutMs: 5 }),
    (error) => error instanceof RemoteHttpError && error.code === 'OUTCOME_UNKNOWN'
  )
})

test('caller cancellation aborts reads and never claims an in-flight write was cancelled', async () => {
  const readController = new AbortController()
  const readClient = createClient(abortingFetch())
  const read = readClient.request({ path: '/api/v1/goods', authenticated: false, signal: readController.signal })
  readController.abort()
  await assert.rejects(read, (error) => error instanceof RemoteHttpError && error.code === 'REQUEST_ABORTED')

  const writeController = new AbortController()
  const writeClient = createClient(abortingFetch())
  const write = writeClient.request({
    method: 'DELETE',
    path: '/api/v1/goods/1',
    authenticated: false,
    signal: writeController.signal
  })
  writeController.abort()
  await assert.rejects(write, (error) => error instanceof RemoteHttpError && error.code === 'OUTCOME_UNKNOWN')

  let calls = 0
  const preAborted = createClient(async () => {
    calls += 1
    return jsonResponse({ ok: true, value: null })
  })
  await assert.rejects(
    () => preAborted.request({ path: '/api/v1/goods', authenticated: false, signal: AbortSignal.abort() }),
    (error) => error instanceof RemoteHttpError && error.code === 'REQUEST_ABORTED'
  )
  assert.equal(calls, 0)
})

test('network failures distinguish TLS, definite connection failures and unknown writes', async () => {
  const cases = [
    [Object.assign(new Error('certificate'), { code: 'ERR_CERT_DATE_INVALID' }), 'GET', 'TLS_ERROR'],
    [Object.assign(new Error('refused'), { code: 'ERR_CONNECTION_REFUSED' }), 'POST', 'CONNECTION_FAILED'],
    [Object.assign(new Error('reset'), { code: 'ERR_CONNECTION_RESET' }), 'GET', 'CONNECTION_FAILED'],
    [Object.assign(new Error('reset'), { code: 'ERR_CONNECTION_RESET' }), 'POST', 'OUTCOME_UNKNOWN']
  ]

  for (const [failure, method, code] of cases) {
    const client = createClient(async () => { throw failure })
    await assert.rejects(
      () => client.request({ method, path: '/api/v1/goods', authenticated: false }),
      (error) => error instanceof RemoteHttpError && error.code === code && error.requestId === 'client-request-id',
      `${method} ${code}`
    )
  }

  const brokenBody = createClient(async () => new Response(new ReadableStream({
    start(controller) { controller.error(Object.assign(new Error('reset'), { code: 'ERR_CONNECTION_RESET' })) }
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
  await assert.rejects(
    () => brokenBody.request({ method: 'PUT', path: '/api/v1/goods/1', authenticated: false }),
    (error) => error instanceof RemoteHttpError && error.code === 'OUTCOME_UNKNOWN' && error.status === 200
  )
})

function remoteSuccess(value, status = 200) {
  return { ok: true, value, status, requestId: 'server-request-id', etag: null }
}

function remoteFailure(code, message, status) {
  return { ok: false, error: { code, message, requestId: 'server-request-id' }, status, requestId: 'server-request-id', etag: null }
}

function createRequester(handler) {
  const calls = []
  return {
    calls,
    async request(options) {
      calls.push(options)
      return handler(options, calls.length)
    }
  }
}

function createRemoteService({ directory, database, createClient, secureStorage, now = () => NOW }) {
  const sessions = createSessionStore(directory, { secureStorage, now })
  const config = new RemoteConnectionConfigStore(database)
  const service = new RemoteConnectionService({ config, sessions, createClient, now })
  return { service, sessions, config }
}

async function waitForState(service, predicate) {
  let last
  for (let attempt = 0; attempt < 200; attempt += 1) {
    last = await service.getState()
    if (predicate(last)) return
    await new Promise((done) => setTimeout(done, 5))
  }
  throw new Error(`Remote state did not converge: ${JSON.stringify(last)}`)
}

function migratedDatabase() {
  const database = new DatabaseSync(':memory:')
  initializeAppSchema(database)
  return database
}

function metaValue(overrides = {}) {
  return { service: 'ims-service', apiVersion: 'v1', clientContractVersion: 1, authRequired: true, ...overrides }
}

function loginValue(username = 'remote-admin', token = 'opaque-' + 'login') {
  return { token, tokenType: 'Bearer', expiresAt: FUTURE, user: { username } }
}

test('remote service starts unconfigured without making a network request', async () => {
  const directory = await temporaryDirectory()
  const database = migratedDatabase()
  try {
    const requester = createRequester(() => { throw new Error('unexpected request') })
    const { service } = createRemoteService({ directory, database, createClient: () => requester })
    await service.start()
    assert.deepEqual(await service.getState(), {
      status: 'unconfigured',
      serviceUrl: '',
      username: '',
      sessionExpiresAt: null,
      sessionPersistence: 'none',
      warning: null,
      error: null
    })
    assert.deepEqual(requester.calls, [])
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('configure and login persist an encrypted session without exposing its token', async () => {
  const directory = await temporaryDirectory()
  const database = migratedDatabase()
  try {
    const requester = createRequester((options) => {
      if (options.path === '/api/v1/meta') return remoteSuccess(metaValue())
      if (options.path === '/api/v1/auth/login') return remoteSuccess(loginValue())
      throw new Error(`unexpected path ${options.path}`)
    })
    const { service, sessions, config } = createRemoteService({ directory, database, createClient: () => requester })

    const configured = await service.configure({ serviceUrl: 'https://ims.example/ims/' })
    assert.equal(configured.ok, true)
    assert.equal(configured.value.status, 'unauthenticated')
    assert.equal(configured.value.serviceUrl, 'https://ims.example/ims')

    const loggedIn = await service.login({ username: ' remote-admin ', password: 'login-' + 'value' })
    assert.equal(loggedIn.ok, true)
    assert.deepEqual(loggedIn.value, {
      status: 'authenticated',
      serviceUrl: 'https://ims.example/ims',
      username: 'remote-admin',
      sessionExpiresAt: FUTURE,
      sessionPersistence: 'persistent',
      warning: null,
      error: null
    })
    assert.equal(JSON.stringify(loggedIn.value).includes('opaque-login'), false)
    assert.equal(sessions.getAccessToken(), 'opaque-login')
    assert.deepEqual(config.load(), { serviceUrl: 'https://ims.example/ims', username: 'remote-admin' })
    assert.equal((await stat(join(directory, REMOTE_SESSION_FILE_NAME))).mode & 0o777, 0o600)

    const loginCall = requester.calls.find((call) => call.path === '/api/v1/auth/login')
    assert.equal(loginCall.authenticated, false)
    assert.deepEqual(loginCall.body, { username: 'remote-admin', password: ['login', 'value'].join('-') })
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('a rejected login preserves an existing valid session', async () => {
  const directory = await temporaryDirectory()
  const database = migratedDatabase()
  try {
    let attempts = 0
    const requester = createRequester((options) => {
      if (options.path === '/api/v1/meta') return remoteSuccess(metaValue())
      if (options.path === '/api/v1/auth/login') {
        attempts += 1
        return attempts === 1
          ? remoteSuccess(loginValue())
          : remoteFailure('INVALID_CREDENTIALS', '用户名或密码错误', 401)
      }
      throw new Error(`unexpected path ${options.path}`)
    })
    const { service, sessions } = createRemoteService({ directory, database, createClient: () => requester })
    await service.configure({ serviceUrl: 'https://ims.example' })
    assert.equal((await service.login({ username: 'remote-admin', password: 'first-' + 'value' })).ok, true)

    const rejected = await service.login({ username: 'remote-admin', password: 'wrong-' + 'value' })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.code, 'INVALID_CREDENTIALS')
    assert.equal((await service.getState()).status, 'authenticated')
    assert.equal(sessions.getAccessToken(), 'opaque-login')
    assert.equal((await stat(join(directory, REMOTE_SESSION_FILE_NAME))).isFile(), true)
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('logout always clears the local token and reports an unconfirmed server revocation', async () => {
  const directory = await temporaryDirectory()
  const database = migratedDatabase()
  try {
    let loggedIn = false
    const requester = createRequester((options) => {
      if (options.path === '/api/v1/meta') return remoteSuccess(metaValue())
      if (options.path === '/api/v1/auth/login') {
        loggedIn = true
        return remoteSuccess(loginValue())
      }
      if (options.path === '/api/v1/auth/session' && options.method === 'DELETE') {
        throw new RemoteHttpError('CONNECTION_FAILED', '无法连接远端服务')
      }
      throw new Error(`unexpected path ${options.path}`)
    })
    const { service, sessions } = createRemoteService({ directory, database, createClient: () => requester })
    await service.configure({ serviceUrl: 'https://ims.example' })
    await service.login({ username: 'remote-admin', password: 'login-' + 'value' })
    assert.equal(loggedIn, true)

    const loggedOut = await service.logout()
    assert.equal(loggedOut.ok, true)
    assert.equal(loggedOut.value.status, 'unauthenticated')
    assert.equal(loggedOut.value.warning, '本机已退出，服务端会话撤销未确认')
    assert.equal(loggedOut.value.sessionPersistence, 'none')
    assert.equal(sessions.get(), null)
    await assert.rejects(stat(join(directory, REMOTE_SESSION_FILE_NAME)), { code: 'ENOENT' })
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('credential updates keep the current token and persist the new username', async () => {
  const directory = await temporaryDirectory()
  const database = migratedDatabase()
  try {
    const requester = createRequester((options) => {
      if (options.path === '/api/v1/meta') return remoteSuccess(metaValue())
      if (options.path === '/api/v1/auth/login') return remoteSuccess(loginValue())
      if (options.path === '/api/v1/auth/credentials') {
        return remoteSuccess({ user: { username: 'renamed-admin' }, revokedOtherTokens: true })
      }
      throw new Error(`unexpected path ${options.path}`)
    })
    const { service, sessions, config } = createRemoteService({ directory, database, createClient: () => requester })
    await service.configure({ serviceUrl: 'https://ims.example' })
    await service.login({ username: 'remote-admin', password: 'login-' + 'value' })

    const updated = await service.updateCredentials({
      username: ' renamed-admin ',
      currentPassword: 'login-' + 'value',
      password: 'new-' + 'value-123',
      confirmPassword: 'new-' + 'value-123'
    })
    assert.equal(updated.ok, true)
    assert.equal(updated.value.status, 'authenticated')
    assert.equal(updated.value.username, 'renamed-admin')
    assert.equal(sessions.getAccessToken(), 'opaque-login')
    assert.deepEqual(config.load(), { serviceUrl: 'https://ims.example', username: 'renamed-admin' })

    const credentialsCall = requester.calls.find((call) => call.path === '/api/v1/auth/credentials')
    assert.deepEqual(credentialsCall.body, {
      username: 'renamed-admin',
      currentPassword: ['login', 'value'].join('-'),
      password: ['new', 'value', '123'].join('-'),
      confirmPassword: ['new', 'value', '123'].join('-')
    })

    const invalid = await service.updateCredentials({
      username: 'renamed-admin',
      currentPassword: ['login', 'value'].join('-'),
      password: 'x'.repeat(73),
      confirmPassword: 'x'.repeat(73)
    })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.error.path, 'password')
    assert.equal(requester.calls.filter((call) => call.path === '/api/v1/auth/credentials').length, 1)
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('startup restores locally, then validates meta and the session in the background', async () => {
  const directory = await temporaryDirectory()
  const database = migratedDatabase()
  try {
    const config = new RemoteConnectionConfigStore(database)
    config.save({ serviceUrl: 'https://ims.example/ims', username: 'hint' })
    const stored = createSessionStore(directory)
    await stored.save(createSession({ serviceUrl: 'https://ims.example/ims', username: 'stored-admin', token: 'opaque-' + 'stored' }))

    let releaseMeta
    const metaGate = new Promise((done) => { releaseMeta = done })
    const requester = createRequester(async (options) => {
      if (options.path === '/api/v1/meta') {
        await metaGate
        return remoteSuccess(metaValue())
      }
      if (options.path === '/api/v1/auth/session') {
        return remoteSuccess({ expiresAt: '2027-01-21T00:00:00Z', user: { username: 'verified-admin' } })
      }
      throw new Error(`unexpected path ${options.path}`)
    })
    const { service, sessions } = createRemoteService({ directory, database, createClient: () => requester })

    // 启动只等待本地恢复；网络校验仍在进行时已经可以返回状态。
    await service.start()
    assert.equal((await service.getState()).status, 'checking')
    releaseMeta()
    await waitForState(service, (state) => state.status === 'authenticated')
    const state = await service.getState()
    assert.equal(state.username, 'verified-admin')
    assert.equal(state.sessionExpiresAt, '2027-01-21T00:00:00.000Z')
    assert.equal(sessions.getAccessToken(), 'opaque-stored')
    assert.deepEqual(requester.calls.map((call) => call.path), ['/api/v1/meta', '/api/v1/auth/session'])
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('startup authentication failure clears the session while network failure retains it', async () => {
  for (const scenario of ['unauthenticated', 'network']) {
    const directory = await temporaryDirectory()
    const database = migratedDatabase()
    try {
      const config = new RemoteConnectionConfigStore(database)
      config.save({ serviceUrl: 'https://ims.example' })
      const stored = createSessionStore(directory)
      await stored.save(createSession({ serviceUrl: 'https://ims.example', token: 'opaque-' + 'stored' }))

      const { service, sessions } = createRemoteService({
        directory,
        database,
        createClient: (clientOptions) => createRequester(async (options) => {
          if (options.path === '/api/v1/meta') return remoteSuccess(metaValue())
          if (scenario === 'network') throw new RemoteHttpError('CONNECTION_FAILED', '无法连接远端服务')
          await clientOptions.session.clear()
          await clientOptions.onUnauthenticated?.()
          throw new RemoteHttpError('UNAUTHENTICATED', '令牌已失效')
        })
      })

      await service.start()
      await waitForState(service, (state) => state.status !== 'checking')
      const state = await service.getState()
      if (scenario === 'network') {
        assert.equal(state.status, 'unavailable')
        assert.equal(sessions.getAccessToken(), 'opaque-stored')
        assert.equal((await stat(join(directory, REMOTE_SESSION_FILE_NAME))).isFile(), true)
      } else {
        assert.equal(state.status, 'unauthenticated')
        assert.equal(state.error.code, 'UNAUTHENTICATED')
        assert.equal(sessions.get(), null)
        await assert.rejects(stat(join(directory, REMOTE_SESSION_FILE_NAME)), { code: 'ENOENT' })
      }
    } finally {
      database.close()
      await rm(directory, { recursive: true, force: true })
    }
  }
})

test('changing the service URL clears the old session and memory-only login stays usable', async () => {
  const directory = await temporaryDirectory()
  const database = migratedDatabase()
  try {
    const requester = createRequester((options) => {
      if (options.path === '/api/v1/meta') return remoteSuccess(metaValue())
      if (options.path === '/api/v1/auth/login') return remoteSuccess(loginValue())
      throw new Error(`unexpected path ${options.path}`)
    })
    const { service, sessions, config } = createRemoteService({ directory, database, createClient: () => requester })
    await service.configure({ serviceUrl: 'https://ims.example' })
    await service.login({ username: 'remote-admin', password: 'login-' + 'value' })

    const changed = await service.configure({ serviceUrl: 'https://other.example/ims' })
    assert.equal(changed.ok, true)
    assert.equal(changed.value.status, 'unauthenticated')
    assert.equal(sessions.get(), null)
    assert.deepEqual(config.load(), { serviceUrl: 'https://other.example/ims', username: 'remote-admin' })

    const memoryOnly = createRemoteService({
      directory,
      database,
      secureStorage: createSecureStorage({ available: false }),
      createClient: () => requester
    })
    const loggedIn = await memoryOnly.service.login({ username: 'remote-admin', password: 'login-' + 'value' })
    assert.equal(loggedIn.ok, true)
    assert.equal(loggedIn.value.sessionPersistence, 'memory-only')
    assert.equal(loggedIn.value.warning, '此设备无法安全保存远端会话，重启后需重新登录')
    assert.equal(memoryOnly.sessions.getAccessToken(), 'opaque-login')
    await assert.rejects(stat(join(directory, REMOTE_SESSION_FILE_NAME)), { code: 'ENOENT' })
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('connection checks validate the contract and distinguish reachable from logged in', async () => {
  const directory = await temporaryDirectory()
  const database = migratedDatabase()
  try {
    const incompatible = createRequester(() => remoteSuccess(metaValue({ clientContractVersion: 2 })))
    const incompatibleService = createRemoteService({ directory, database, createClient: () => incompatible })
    await incompatibleService.service.configure({ serviceUrl: 'https://ims.example' })
    const rejected = await incompatibleService.service.check()
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.code, 'API_VERSION_UNSUPPORTED')
    assert.equal((await incompatibleService.service.getState()).status, 'unavailable')

    const reachable = createRequester(() => remoteSuccess(metaValue()))
    const reachableService = createRemoteService({ directory, database, createClient: () => reachable })
    const checked = await reachableService.service.check()
    assert.equal(checked.ok, true)
    assert.equal(checked.value.status, 'unauthenticated')
    assert.deepEqual(reachable.calls.map((call) => call.path), ['/api/v1/meta'])
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('a late 401 from an old token cannot clear a newer session', async () => {
  const session = createSessionClient('old-token')
  let resolveResponse
  const client = createClient(() => new Promise((done) => { resolveResponse = done }), { session })
  const pending = client.request({ path: '/api/v1/goods' })
  await new Promise((done) => setImmediate(done))

  session.token = 'new-token'
  resolveResponse(errorResponse('UNAUTHENTICATED', '旧令牌已失效', 401))
  await assert.rejects(pending, (error) => error instanceof RemoteHttpError && error.code === 'UNAUTHENTICATED')
  assert.equal(session.clears, 0)
  assert.equal(session.token, 'new-token')
})

test('remote IPC returns the bridge result envelope and forwards request arguments', async () => {
  const directory = await temporaryDirectory()
  const database = migratedDatabase()
  const handlers = globalThis.__imsRemoteTest.handlers
  handlers.clear()
  try {
    registerAuthHandlers(new AuthService(database))
    const { service } = createRemoteService({
      directory,
      database,
      createClient: () => createRequester(() => { throw new Error('unexpected request') })
    })
    registerRemoteHandlers(service)
    const sender = { id: 1, destroyed: false, isDestroyed: () => false, send() {} }

    const state = await handlers.get('remote:get-state')({ sender })
    assert.deepEqual(state, {
      ok: true,
      value: {
        status: 'unconfigured',
        serviceUrl: '',
        username: '',
        sessionExpiresAt: null,
        sessionPersistence: 'none',
        warning: null,
        error: null
      }
    })

    const configured = await handlers.get('remote:configure')({ sender }, { serviceUrl: 'https://ims.example/ims' })
    assert.equal(configured.ok, true)
    assert.equal(configured.value.serviceUrl, 'https://ims.example/ims')
  } finally {
    handlers.clear()
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('RemoteHttpClient rawBody sends exact bytes with explicit Content-Type and validates body exclusivity', async () => {
  const requests = []
  globalThis.__imsRemoteTest.fetch = async (url, init) => {
    requests.push({ url, init })
    return new Response(JSON.stringify({ ok: true, value: { accepted: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }
  const client = new RemoteHttpClient({
    serviceUrl: 'https://ims.example.test/ims',
    session: { getAccessToken: () => 'opaque-token-raw', clear: () => {} }
  })
  const body = new Uint8Array(Buffer.from('{"articleNumber":"A"}\n'))
  const result = await client.request({
    method: 'PUT',
    path: '/api/v1/migrations/11111111-1111-4111-8111-111111111111/chunks/0',
    rawBody: body,
    contentType: 'application/x-ndjson',
    timeoutMs: 120_000
  })
  assert.equal(result.ok, true)
  assert.equal(requests[0].url, 'https://ims.example.test/ims/api/v1/migrations/11111111-1111-4111-8111-111111111111/chunks/0')
  assert.equal(requests[0].init.headers.get('Content-Type'), 'application/x-ndjson')
  assert.equal(requests[0].init.headers.get('Authorization'), 'Bearer opaque-token-raw')
  assert.deepEqual(Buffer.from(await requests[0].init.body.arrayBuffer()), Buffer.from(body))

  await assert.rejects(() => client.request({ method: 'POST', path: '/api/v1/migrations', body: {}, rawBody: body }), TypeError)
  await assert.rejects(() => client.request({ method: 'POST', path: '/api/v1/migrations', body: {} , contentType: 'text/plain' }), TypeError)
  await assert.rejects(() => client.request({ method: 'GET', path: '/api/v1/meta', rawBody: body }), TypeError)
  assert.equal(requests.length, 1, 'invalid combinations fail before any network fetch')
})
