import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { after, before, test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createNetServer } from 'node:net'
import { createServer } from 'vite'
import zlib from 'node:zlib'
import { registerSharedContract } from './helpers/remote-goods-contract.mjs'

const serviceDirectory = resolve(fileURLToPath(new URL('../..', import.meta.url)), 'ims-service')
const binary = join(serviceDirectory, 'target/debug/ims-service')
const container = process.env.IMS_POSTGRES_CONTAINER ?? 'ims-infra-postgres'
const databaseName = `ims_contract_${process.pid}_${Date.now()}`
const postgresUrl = `postgres://ims:ims-local-dev@127.0.0.1:55432/${databaseName}`
const initialUsername = 'contract-admin'
const initialPassword = 'contract-' + 'value-12345'
const baseEnv = {
  APP_NAME: 'IMS Contract Test',
  APP_ENV: 'local',
  APP_DEBUG: 'false',
  APP_KEY: `base64:${randomBytes(32).toString('base64')}`,
  DATABASE_URL: postgresUrl,
  IMS_INITIAL_USERNAME: initialUsername,
  IMS_INITIAL_PASSWORD: initialPassword,
  FILESYSTEM_DISK: 'local'
}

let temporaryDirectory
let port
let serverProcess
let serverLogs = ''
let viteServer
let RemoteHttpClient
let RemoteGoodsDataAccess
let RemoteImageResolver
let access

function runDocker(args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

async function freePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolvePromise(address.port))
    })
  })
}

async function waitForService(url) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`${url}/up`)
      if (response.ok) return
    } catch {
      // The process may still be starting.
    }
    await new Promise((done) => setTimeout(done, 100))
  }
  throw new Error(`Remote service did not start:\n${serverLogs}`)
}

before(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), 'ims-remote-contract-'))
  execFileSync('cargo', ['build'], { cwd: serviceDirectory, stdio: 'pipe' })
  runDocker(['exec', container, 'createdb', '-U', 'ims', databaseName])

  const commandEnv = { ...process.env, ...baseEnv }
  execFileSync(binary, ['migrate', '--force'], { cwd: temporaryDirectory, env: commandEnv, stdio: 'pipe' })
  execFileSync(binary, ['ims:user:create'], { cwd: temporaryDirectory, env: commandEnv, stdio: 'pipe' })

  port = await freePort()
  const serverUrl = `http://127.0.0.1:${port}`
  const serverEnv = { ...commandEnv, APP_URL: serverUrl, SERVER_PORT: String(port), SERVER_HOST: '127.0.0.1' }
  serverProcess = spawn(binary, [], { cwd: temporaryDirectory, env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  const collect = (chunk) => {
    serverLogs = (serverLogs + chunk.toString()).slice(-20000)
  }
  serverProcess.stdout.on('data', collect)
  serverProcess.stderr.on('data', collect)
  await waitForService(serverUrl)

  const login = await fetch(`${serverUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: initialUsername, password: initialPassword })
  })
  assert.equal(login.status, 200, await login.clone().text())
  const loginBody = await login.json()
  const token = loginBody.value.token

  globalThis.__imsRealContract = { directory: temporaryDirectory, fetch: globalThis.fetch }
  viteServer = await createServer({
    root: resolve(fileURLToPath(new URL('..', import.meta.url))),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'real-remote-contract-electron',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0real-remote-contract-electron' : null },
      load(id) {
        if (id !== '\0real-remote-contract-electron') return null
        return `
          export const app = { getPath: () => globalThis.__imsRealContract.directory };
          export const ipcMain = { handle: () => {} };
          export const net = { fetch: (...args) => globalThis.__imsRealContract.fetch(...args) };
          export const safeStorage = {};
          export const BrowserWindow = { getAllWindows: () => [] };
          export const protocol = { handle: () => {} };
        `
      }
    }]
  })
  ;({ RemoteHttpClient } = await viteServer.ssrLoadModule('/src/main/remote/client.ts'))
  ;({ RemoteGoodsDataAccess } = await viteServer.ssrLoadModule('/src/main/data-access/remote-goods.ts'))
  ;({ RemoteImageResolver } = await viteServer.ssrLoadModule('/src/main/remote/image-resolver.ts'))
  const client = new RemoteHttpClient({
    serviceUrl: serverUrl,
    session: { getAccessToken: () => token, clear: async () => {} },
    fetch: globalThis.fetch
  })
  globalThis.__imsRealContract.client = client
  globalThis.__imsRealContract.serverUrl = serverUrl
  globalThis.__imsRealContract.token = token
  access = new RemoteGoodsDataAccess(client)
})

after(async () => {
  await viteServer?.close()
  delete globalThis.__imsRealContract
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill('SIGTERM')
    await Promise.race([
      new Promise((done) => serverProcess.once('exit', done)),
      new Promise((done) => setTimeout(done, 5000))
    ])
    if (serverProcess.exitCode === null) serverProcess.kill('SIGKILL')
  }
  try {
    runDocker(['exec', container, 'dropdb', '-U', 'ims', '--if-exists', databaseName])
  } finally {
    if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true })
  }
})

function resetRemoteData() {
  runDocker([
    'exec', container, 'psql', '-U', 'ims', '-d', databaseName, '-v', 'ON_ERROR_STOP=1',
    '-c', 'TRUNCATE goods_colors, goods, image_objects RESTART IDENTITY CASCADE'
  ])
}

registerSharedContract('Real ims-service RemoteGoodsDataAccess', async () => {
  resetRemoteData()
  return new RemoteGoodsDataAccess(globalThis.__imsRealContract.client)
})

test('real service handles two-adapter optimistic conflicts and real image upload/read', async () => {
  resetRemoteData()
  const url = globalThis.__imsRealContract.serverUrl
  const token = globalThis.__imsRealContract.token
  const first = new RemoteGoodsDataAccess(globalThis.__imsRealContract.client)
  const second = new RemoteGoodsDataAccess(globalThis.__imsRealContract.client)
  const context = { source: 'remote', generation: 0, undoContextId: '11111111-1111-4111-8111-111111111111' }
  const input = {
    articleNumber: 'REAL-1',
    name: 'Real goods',
    image: { kind: 'replace', extension: 'png', data: makePng(2, 2) },
    unitPrice: 19.9,
    cartonSize: '10*20*30',
    capacity: 10,
    weight: 0.25,
    colors: [{ code: 'REAL-1-A', colorName: 'Red', colorHex: '#ff0000', stock: 4, unitPrice: 19.9, weight: 0.25 }]
  }

  const created = await first.create(context, input)
  assert.equal(created.ok, true, created.message)
  assert.equal(created.goods.imageUrl.startsWith('ims-image://remote/'), true)
  assert.equal(created.goods.version, '1')

  const imageId = created.goods.imageUrl.slice('ims-image://remote/'.length)
  const imageDownload = await fetch(`${url}/api/v1/images/${imageId}`, { headers: { authorization: `Bearer ${token}` } })
  assert.equal(imageDownload.status, 200)
  assert.equal(imageDownload.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await imageDownload.arrayBuffer()), input.image.data)

  const both = await Promise.all([first.listPage(context, { page: 1, pageSize: 10 }), second.listPage(context, { page: 1, pageSize: 10 })])
  assert.equal(both[0].items.length, 1)
  const firstUpdate = await first.update(context, created.goods.id, { ...input, image: { kind: 'keep' }, name: 'First' })
  assert.equal(firstUpdate.ok, true)
  const staleUpdate = await second.update(context, created.goods.id, { ...input, image: { kind: 'keep' }, name: 'Second' })
  assert.equal(staleUpdate.ok, false)

  const page = await first.listPage(context, { page: 1, pageSize: 10 })
  assert.equal(page.items[0].name, 'First')
})

test('RemoteImageResolver reads private images with session auth and rejects stale or missing sessions', async () => {
  resetRemoteData()
  const url = globalThis.__imsRealContract.serverUrl
  const token = globalThis.__imsRealContract.token
  const client = new RemoteHttpClient({
    serviceUrl: url,
    session: { getAccessToken: () => token, clear: async () => {} },
    fetch: globalThis.fetch
  })
  const adapter = new RemoteGoodsDataAccess(client)
  const context = { source: 'remote', generation: 4, undoContextId: '11111111-1111-4111-8111-111111111111' }
  const bytes = makePng(3, 2)
  const created = await adapter.create(context, {
    articleNumber: 'IMG-PROTO',
    name: 'Image protocol goods',
    image: { kind: 'replace', extension: 'png', data: bytes },
    unitPrice: 8,
    cartonSize: '',
    capacity: 4,
    weight: 0.1,
    colors: [{ code: 'IMG-PROTO-A', colorName: '', colorHex: '#00FF00', stock: 1, unitPrice: 8, weight: 0.1 }]
  })
  assert.equal(created.ok, true, created.message)
  const imageId = created.goods.imageUrl.slice('ims-image://remote/'.length)

  let activeContext = { origin: url, token, generation: 4 }
  const resolver = new RemoteImageResolver({
    getContext: () => activeContext,
    fetch: globalThis.fetch
  })
  const response = await resolver.load(imageId)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)

  // 退出/切走后拒绝读取，不回退本地；generation 改变后旧世代上下文也不可用
  activeContext = { ...activeContext, generation: 5 }
  assert.equal((await resolver.load(imageId)).status, 200)
  activeContext = null
  assert.equal((await resolver.load(imageId)).status, 401)
  activeContext = { origin: url, token: 'invalid-' + token.slice(0, 20), generation: 6 }
  assert.equal((await resolver.load(imageId)).status, 401)
  resolver.dispose()
})

function makePng(width, height) {
  const rowLength = width * 3 + 1
  const raw = Buffer.alloc(rowLength * height, 0)
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const offset = row * rowLength + 1 + col * 3
      raw[offset] = 255
      raw[offset + 1] = 128
      raw[offset + 2] = 0
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(pngCrc32(Buffer.concat([typeBytes, data])))
  return Buffer.concat([length, typeBytes, data, crc])
}

function pngCrc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
  }
  return (crc ^ 0xffffffff) >>> 0
}
