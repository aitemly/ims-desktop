import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createTestViteServer } from './helpers/test-server.mjs'
import { createLocalService } from '@ims/local-service'
import { registerSharedContract } from './helpers/remote-goods-contract.mjs'

const instances = []
const dirsToClean = []
function tmpDirSync() {
  const dir = mkdtempSync(join(tmpdir(), 'ims-ls-contract-'))
  dirsToClean.push(dir)
  return dir
}
let lastInstance = null

after(async () => {
  for (const service of instances) service.close()
})

registerSharedContract('LocalService (@ims/local-service GoodsDataAccess)', () => {
  const service = createLocalService({ dataDir: tmpDirSync() })
  service.initialize()
  instances.push(service)
  lastInstance = service
  return service.goods
}, {
  source: 'local',
  supportsUndo: true,
  listImageFiles: () => {
    try { return readdirSync(lastInstance.images.directory) } catch { return [] }
  }
})


after(async () => {
  for (const dir of dirsToClean) await rm(dir, { recursive: true, force: true })
})

test('host local adapter delegates to a single LocalService-owned DB connection (no competing SQLite writer)', async () => {
  const userData = await mkdtemp(join(tmpdir(), 'ims-ls-host-'))
  dirsToClean.push(userData)
  globalThis.__imsLocalServiceHostTest = { dir: userData }
  const vite = await createTestViteServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 't06-host-electron',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0t06-host-electron' : null },
      load(id) {
        if (id !== '\0t06-host-electron') return null
        return `
          const env = globalThis.__imsLocalServiceHostTest
          export const app = { getPath: () => env.dir }
          export const ipcMain = { handle: () => {} }
          export const BrowserWindow = { getAllWindows: () => [] }
          export const net = { fetch: async () => new Response(null, { status: 404 }) }
          export const protocol = { handle: () => {}, registerSchemesAsPrivileged: () => {} }
        `
      }
    }]
  })
  try {
    const dbModule = await vite.ssrLoadModule('/tests/helpers/in-process-local.ts')
    const hostModule = await vite.ssrLoadModule('/tests/helpers/in-process-local.ts')
    const goodsModule = await vite.ssrLoadModule('/tests/helpers/in-process-local.ts')

    assert.equal(dbModule.isBusinessDatabaseOpen(), false)
    const info = dbModule.initializeDatabase()
    assert.equal(info.schemaVersion, 14)
    const hostService = hostModule.getDefaultLocalService()
    assert.equal(dbModule.getDatabase(), hostService.database, 'getDatabase returns exact LocalService-owned DatabaseSync connection')

    const access = goodsModule.createLocalGoodsDataAccess()
    const created = await access.create({ source: 'local', generation: 0, undoContextId: 'host' }, {
      articleNumber: 'HOST-1', name: '宿主共享连接验证', unitPrice: 5.5, cartonSize: '', volume: 0, capacity: 0, weight: 0.1,
      image: { kind: 'keep' }, colors: [{ code: 'HOST-1-A', colorName: '红', colorHex: '#FF0000', stock: 6, unitPrice: 5.5, weight: 0.1 }]
    })
    assert.equal(created.ok, true)
    // 通过 database.getDatabase() 直接查询同一行，证明写入落在同一数据库连接上
    const rows = dbModule.getDatabase().prepare('SELECT article_number, unit_price_cents FROM goods').all()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].article_number, 'HOST-1')
    dbModule.closeDatabase()
    assert.equal(dbModule.isBusinessDatabaseOpen(), false)
  } finally {
    await vite.close()
    delete globalThis.__imsLocalServiceHostTest
  }
})
