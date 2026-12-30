import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { EventEmitter } from 'node:events'
import { after, before, test } from 'node:test'
import { createLocalService } from '@ims/local-service'
import { createTestViteServer } from './helpers/test-server.mjs'

const dirs = []
let vite
let bootstrapApplicationStorage
let AuthService

const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const fakeSender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, send() {} })

before(async () => {
  vite = await createTestViteServer({
    ssr: { noExternal: ['electron'] },
    plugins: [{
      name: 'rollback-drills-electron-stub',
      enforce: 'pre',
      resolveId(id) { return id === 'electron' ? '\0rollback-electron' : null },
      load(id) {
        if (id !== '\0rollback-electron') return null
        return [
          "export const app = { getPath: () => '/tmp', getVersion: () => '0.10.1-test' }",
          "export const ipcMain = { handle: () => {}, on: () => {} }",
          "export const BrowserWindow = { getAllWindows: () => [] }"
        ].join('\n')
      }
    }]
  })
  ;({ bootstrapApplicationStorage } = await vite.ssrLoadModule('/src/main/app-storage/bootstrap.ts'))
  ;({ AuthService } = await vite.ssrLoadModule('/src/main/auth.ts'))
})

after(async () => {
  if (vite) await vite.close()
  for (const d of dirs) {
    try { fs.chmodSync(d, 0o755) } catch { /* ignore */ }
    fs.rmSync(d, { recursive: true, force: true })
  }
})

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ims-rollback-${prefix}-`))
  dirs.push(dir)
  return dir
}

const { hashPasswordSync } = await import('../src/main/password.ts')

test('full-directory offline restore recovers consistent data and password without mixing partial snapshots', async () => {
  const root = tempDir('offline-backup')
  const userData = path.join(root, 'userData')
  fs.mkdirSync(userData, { recursive: true })

  const seed = createLocalService({ dataDir: userData })
  seed.initialize()
  await seed.goods.create(
    { source: 'local', generation: 1, undoContextId: 'b' },
    { articleNumber: 'AT-BACKUP', name: '备份时货品', image: { kind: 'keep' }, unitPrice: 10, cartonSize: '50*40*30', capacity: 10, weight: 1, colors: [{ code: 'BK-C1', colorHex: '#112233', stock: 5 }] }
  )
  seed.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  seed.close()

  let handle = bootstrapApplicationStorage({ userDataDir: userData })
  const backupHash = hashPasswordSync('BackupPass-111')
  handle.database.prepare("DELETE FROM auth_user").run()
  handle.database.prepare("INSERT INTO auth_user (id, username, password_hash, password_version, created_at, updated_at) VALUES (1, 'backup-admin', ?, 1, ?, ?)")
    .run(backupHash, new Date().toISOString(), new Date().toISOString())
  handle.database.prepare("INSERT INTO app_settings (section, key, value, updated_at) VALUES ('auth', 'loginEnabled', 'true', ?) ON CONFLICT(section, key) DO UPDATE SET value = 'true'")
    .run(new Date().toISOString())
  handle.close()

  // 全连接关闭后整目录离线备份（ims-app.db + 业务库 + 图片整体一致）
  const offlineBackup = path.join(root, 'offline-backup-copy')
  fs.cpSync(userData, offlineBackup, { recursive: true })

  // 备份后新增业务行并改密码，然后模拟停机
  const after = createLocalService({ dataDir: userData })
  after.initialize()
  await after.goods.create(
    { source: 'local', generation: 1, undoContextId: 'b2' },
    { articleNumber: 'AFTER-BACKUP', name: '备份后新增', image: { kind: 'keep' }, unitPrice: 5, cartonSize: '', capacity: 0, weight: 0, colors: [{ code: 'AB-C1', colorHex: '#334455', stock: 1 }] }
  )
  after.close()
  handle = bootstrapApplicationStorage({ userDataDir: userData })
  handle.database.prepare('UPDATE auth_user SET password_hash = ? WHERE id = 1').run(hashPasswordSync('ChangedPass-222'))
  handle.close()

  // 整目录离线恢复备份（绝不只拿旧业务库覆盖新配置库造成错配）
  const modifiedSaved = path.join(root, 'modified-for-audit')
  fs.cpSync(userData, modifiedSaved, { recursive: true })
  fs.rmSync(userData, { recursive: true, force: true })
  fs.cpSync(offlineBackup, userData, { recursive: true })

  handle = bootstrapApplicationStorage({ userDataDir: userData })
  try {
    assert.equal(handle.lockRecoveryMessage, null, 'full directory backup restores clean app-storage authority without lock recovery')
    assert.equal(handle.lockRecoveryMessage, null)
    const auth = new AuthService(handle.database, handle.lockRecoveryMessage)
    assert.equal((await auth.login(fakeSender, { username: 'backup-admin', password: 'BackupPass-111' })).ok, true, 'backup-time password works')
    assert.equal((await auth.login(fakeSender, { username: 'backup-admin', password: 'ChangedPass-222' })).ok, false, 'post-backup password not active after restore')
  } finally {
    handle.close()
  }

  const checkDb = createLocalService({ dataDir: userData })
  checkDb.initialize()
  const articles = checkDb.listGoods().map((g) => g.articleNumber).sort()
  checkDb.close()
  assert.deepEqual(articles, ['AT-BACKUP'], 'business data restored exactly to offline backup point')
})

test('business DB schema version newer than supported is rejected without downgrade writes', () => {
  const dir = tempDir('future-schema')
  const s = createLocalService({ dataDir: dir })
  s.initialize()
  s.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  s.close()

  const dbPath = path.join(dir, 'ims-local.db')
  const rw = new DatabaseSync(dbPath)
  rw.exec('PRAGMA user_version = 99')
  rw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  rw.close()
  const shaBefore = sha256(dbPath)

  const reopened = createLocalService({ dataDir: dir })
  assert.throws(() => reopened.initialize(), /版本|version|schema|支持/i)
  try { reopened.close() } catch { /* ignore */ }

  assert.equal(sha256(dbPath), shaBefore, 'future-schema DB file bytes unchanged (no destructive downgrade write)')
  const ro = new DatabaseSync(dbPath, { readOnly: true })
  const maxV = ro.prepare('PRAGMA user_version').get().user_version
  ro.close()
  assert.equal(maxV, 99)
})
