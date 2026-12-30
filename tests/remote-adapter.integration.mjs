import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer as createNetServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { createServer } from 'vite'

const serviceDirectory = resolve(fileURLToPath(new URL('../..', import.meta.url)), 'ims-service')
const binary = join(serviceDirectory, 'target/debug/ims-service')
const container = process.env.IMS_POSTGRES_CONTAINER ?? 'ims-infra-postgres'
const databaseName = `ims_t05_adapter_${process.pid}_${Date.now()}`
const postgresUrl = `postgres://ims:ims-local-dev@127.0.0.1:55432/${databaseName}`
const initialUsername = 'adapter-admin'
const initialPassword = 'adapter-' + 'pass-12345'

let tempDir
let serverProcess
let serverUrl
let vite
let remoteService
let RemoteConnectionService, RemoteSessionStore, createRemoteSessionGoodsBackend, createRemoteImportTransfer
let sessions
let manager
let localAccess
let localModule

function runDocker(args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

async function freePort() {
  return new Promise((resolvePromise, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolvePromise(port))
    })
  })
}

async function waitForService(url) {
  for (let i = 0; i < 120; i += 1) {
    try { if ((await fetch(`${url}/up`)).ok) return } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('ims-service did not start')
}

async function setupEnvironment() {
  tempDir = await mkdtemp(join(tmpdir(), 'ims-real-remote-adapter-'))
  execFileSync('cargo', ['build'], { cwd: serviceDirectory, stdio: 'pipe' })
  runDocker(['exec', container, 'createdb', '-U', 'ims', databaseName])

  const baseEnv = {
    APP_NAME: 'IMS T05 Adapter Test',
    APP_ENV: 'local',
    APP_DEBUG: 'false',
    APP_KEY: `base64:${randomBytes(32).toString('base64')}`,
    DATABASE_URL: postgresUrl,
    IMS_INITIAL_USERNAME: initialUsername,
    IMS_INITIAL_PASSWORD: initialPassword,
    FILESYSTEM_DISK: 'local'
  }
  const commandEnv = { ...process.env, ...baseEnv }
  execFileSync(binary, ['migrate', '--force'], { cwd: tempDir, env: commandEnv, stdio: 'pipe' })
  execFileSync(binary, ['ims:user:create'], { cwd: tempDir, env: commandEnv, stdio: 'pipe' })

  const port = await freePort()
  serverUrl = `http://127.0.0.1:${port}`
  serverProcess = spawn(binary, [], {
    cwd: tempDir,
    env: { ...commandEnv, APP_URL: serverUrl, SERVER_PORT: String(port), SERVER_HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  serverProcess.stdout.on('data', () => {})
  serverProcess.stderr.on('data', () => {})
  await waitForService(serverUrl)

  globalThis.__imsRealAdapterEnv = { directory: tempDir, fetch: globalThis.fetch }
  vite = await createServer({
    root: resolve(fileURLToPath(new URL('..', import.meta.url))),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'real-remote-adapter-electron',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0real-remote-adapter-electron' : null },
      load(id) {
        if (id !== '\0real-remote-adapter-electron') return null
        return `
          export const app = { getPath: () => globalThis.__imsRealAdapterEnv.directory };
          export const ipcMain = { handle: () => {} };
          export const net = { fetch: (url, init) => globalThis.__imsRealAdapterEnv.fetch(url, init) };
          export const safeStorage = {
            isEncryptionAvailable: () => true,
            encryptString: (v) => Buffer.from('XOR:' + v),
            decryptString: (b) => b.toString().replace(/^XOR:/, '')
          };
          export const BrowserWindow = { getAllWindows: () => [] };
          export const protocol = { handle: () => {} };
        `
      }
    }]
  })

  ;({ RemoteConnectionService } = await vite.ssrLoadModule('/src/main/remote/service.ts'))
  ;({ RemoteSessionStore } = await vite.ssrLoadModule('/src/main/remote/session-store.ts'))
  ;({ createRemoteSessionGoodsBackend } = await vite.ssrLoadModule('/packages/adapter/src/remote.ts'))
  ;({ createRemoteImportTransfer } = await vite.ssrLoadModule('/packages/adapter/src/remote-import.ts'))
  const goodsModule = await vite.ssrLoadModule('/tests/helpers/in-process-local.ts')
  localAccess = goodsModule.createLocalGoodsDataAccess()
  localModule = await vite.ssrLoadModule('/tests/helpers/in-process-local.ts')
  localModule.initializeDatabase()

  sessions = new RemoteSessionStore({
    directory: tempDir,
    platform: 'linux',
    secureStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (v) => Buffer.from('XOR:' + v),
      decryptString: (b) => b.toString().replace(/^XOR:/, '')
    }
  })
  const configStore = {
    value: { serviceUrl: serverUrl, username: '' },
    load() { return this.value },
    save(input) { this.value = { serviceUrl: input.serviceUrl, username: input.username ?? '' }; return this.value }
  }
  remoteService = new RemoteConnectionService({ config: configStore, sessions, now: () => Date.now() })
  await remoteService.start()
  const loggedIn = await remoteService.login({ username: initialUsername, password: initialPassword })
  assert.equal(loggedIn.ok, true, JSON.stringify(loggedIn))

  const { DataSourceManager } = await vite.ssrLoadModule('/packages/adapter/src/router.ts')
  manager = await DataSourceManager.create({
    backends: {
      local: localAccess,
      remote: createRemoteSessionGoodsBackend({ remoteService })
    },
    transfer: { remote: createRemoteImportTransfer({ remoteService }) },
    defaultSource: 'local',
    persistence: { loadActive: () => 'local', saveActive: () => {} },
    precheck: async () => ({ ok: true }),
    validateTarget: async (target) => {
      if (target === 'remote') {
        const check = await remoteService.check()
        assert.ok(check.ok && check.value.status === 'authenticated')
      }
    }
  })

  const localCreated = await localAccess.create(localContext(), {
    articleNumber: 'SHARED-001', name: '本地真实库内容', unitPrice: 10, cartonSize: '', volume: 0, capacity: 0, weight: 0.1,
    image: { kind: 'keep' }, colors: [{ code: 'SHARED-001-L', colorName: '黑', colorHex: '#000000', stock: 3, unitPrice: 10, weight: 0.1 }]
  })
  assert.equal(localCreated.ok, true, localCreated.message)

  const remoteBackend = createRemoteSessionGoodsBackend({ remoteService })
  const remoteCreated = await remoteBackend.create(remoteContext(), {
    articleNumber: 'SHARED-001', name: '远端真实服务内容', unitPrice: 20, cartonSize: '', volume: 0, capacity: 0, weight: 0.2,
    image: { kind: 'keep' }, colors: [{ code: 'SHARED-001-R', colorName: '白', colorHex: '#FFFFFF', stock: 7, unitPrice: 20, weight: 0.2 }]
  })
  assert.equal(remoteCreated.ok, true, remoteCreated.message)
}

await setupEnvironment()

function localContext() {
  return { source: 'local', generation: 0, undoContextId: 'local-init' }
}

function remoteContext() {
  return { source: 'remote', generation: manager.getState().generation, undoContextId: manager.getState().undoContextId }
}

after(async () => {
  if (localModule) localModule.closeDatabase()
  await vite?.close()
  delete globalThis.__imsRealAdapterEnv
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill('SIGTERM')
    await Promise.race([new Promise((r) => serverProcess.once('exit', r)), new Promise((r) => setTimeout(r, 3000))])
  }
  try { runDocker(['exec', container, 'dropdb', '-U', 'ims', '--if-exists', databaseName]) } catch { /* ignore */ }
  if (tempDir) await rm(tempDir, { recursive: true, force: true })
})

test('real ims-service session adapter: encrypted session file, dual-source isolation and capability guards', async () => {
  assert.equal(existsSync(join(tempDir, 'remote-session.enc')), true)
  assert.equal((await stat(join(tempDir, 'remote-session.enc'))).mode & 0o777, 0o600)
  assert.ok(!sessions.getAccessToken().includes(' ') && sessions.getAccessToken().length > 5)

  // 默认本地：local 内容，undo/import 可用
  const localRows = await manager.list()
  assert.equal(localRows.length, 1)
  assert.equal(localRows[0].name, '本地真实库内容')
  assert.equal(manager.getState().capabilities.undo, true)

  // 显式切换到真实远端：远端内容，同标识不同内容不串源；能力与后台硬拒绝同步受限
  await manager.switchSource('remote')
  assert.equal(manager.getState().active, 'remote')
  const remoteRows = await manager.list()
  assert.equal(remoteRows.length, 1)
  assert.equal(remoteRows[0].name, '远端真实服务内容')
  assert.equal(remoteRows[0].articleNumber, localRows[0].articleNumber)
  assert.notEqual(remoteRows[0].id, undefined)
  assert.equal(manager.getState().capabilities.undo, true)
  assert.equal(manager.getState().capabilities.importExcel, true)
  const emptyUndo = await manager.undo()
  assert.equal(emptyUndo.ok, false)
  assert.equal(manager.supportsImport(), true)
  await assert.rejects(() => manager.previewImport(new Uint8Array([1])), (error) => error.code !== 'REMOTE_IMPORT_UNAVAILABLE')
  await assert.rejects(() => manager.confirmImport('00000000-0000-4000-8000-000000000001'), (error) => error.code === 'PREVIEW_EXPIRED')

  // 更新远端真实服务并通过远端列表确认持久化
  const target = remoteRows[0]
  const updated = await manager.update(target.id, {
    name: '远端修改后', articleNumber: target.articleNumber, unitPrice: 20, cartonSize: '', volume: 0, capacity: 0, weight: 0.2,
    image: { kind: 'keep' }, colors: target.colors.map((c) => ({ ...c, image: { kind: 'keep' } }))
  })
  assert.equal(updated.ok, true, updated.message)
  assert.equal((await manager.list())[0].name, '远端修改后')
  // 本地数据库完全未被远端操作影响
  assert.equal((await localAccess.list(localContext()))[0].name, '本地真实库内容')
})

test('real server-side token revocation returns 401, keeps remote selected, bumps generation and never falls back local', async () => {
  await manager.switchSource('remote')
  const token = sessions.getAccessToken()
  assert.ok(token)
  let invalidationSeen = false
  const off = remoteService.subscribe((state) => {
    if (state.status === 'unauthenticated') {
      invalidationSeen = true
      manager.handleRemoteSessionInvalidated()
    }
  })

  // 服务端直接吊销当前会话 Token
  const revoke = await fetch(`${serverUrl}/api/v1/auth/session`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token}` }
  })
  assert.ok(revoke.status === 200 || revoke.status === 204, `revoke status ${revoke.status}`)

  const genBefore = manager.getState().generation
  await assert.rejects(() => manager.listPage({ page: 1, pageSize: 20 }), (e) => (e.code === 'STALE_DATA_SOURCE' && e.cause?.code === 'UNAUTHENTICATED') || e.code === 'UNAUTHENTICATED')
  assert.equal(invalidationSeen, true, 'real client onUnauthenticated callback published unauthenticated')
  assert.equal((await remoteService.getState()).status, 'unauthenticated')
  assert.equal(manager.getState().active, 'remote', 'active source remains remote on 401')
  assert.ok(manager.getState().generation > genBefore, 'generation advanced to invalidate stale remote reads')
  // 会话已失效后再次业务调用在 adapter 层直接拒绝（不发带失效 token 请求、不回退本地）
  await assert.rejects(() => manager.list(), (e) => e.code === 'UNAUTHENTICATED')
  assert.equal((await localAccess.list(localContext()))[0].name, '本地真实库内容', 'local catalog untouched')
  off()
})
