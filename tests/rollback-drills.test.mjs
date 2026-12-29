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

async function seedLegacyV14WithLock(dir) {
  const service = createLocalService({ dataDir: dir })
  service.initialize()
  const res = await service.goods.create(
    { source: 'local', generation: 1, undoContextId: 'seed' },
    {
      articleNumber: 'ROLLBACK-G1', name: '迁移前已有货品', image: { kind: 'keep' },
      unitPrice: 19.9, cartonSize: '50*40*30', capacity: 20, weight: 1.2,
      colors: [{ code: 'RB-C1', colorName: '蓝', colorHex: '#0044AA', stock: 15 }]
    }
  )
  assert.equal(res.ok, true)
  const legacyHash = hashPasswordSync('LegacyPass-123')
  const now = new Date().toISOString()
  service.database.prepare('DELETE FROM auth_user').run()
  service.database.prepare(
    'INSERT INTO auth_user (id, username, password_hash, password_version, created_at, updated_at) VALUES (1, ?, ?, 3, ?, ?)'
  ).run('legacy-admin', legacyHash, now, now)
  service.database.prepare('INSERT INTO app_settings (section, key, value, updated_at) VALUES (?, ?, ?, ?)')
    .run('auth', 'loginEnabled', 'true', now)
  service.database.prepare('INSERT INTO app_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run('active_data_source', 'local')
  service.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  service.close()
  return { legacyHash }
}

test('drill 1 (Task 04 failure rollback): unwritable config-migration target leaves legacy DB untouched, retry recovers and lock password/version survives', async (t) => {
  const dir = tempDir('fail-rollback')
  const { legacyHash } = await seedLegacyV14WithLock(dir)
  const legacyDbPath = path.join(dir, 'ims-local.db')
  const legacyShaBefore = sha256(legacyDbPath)

  // 使目标目录只读，阻止新应用库文件落盘 → 模拟首次提交前环境写入失败
  fs.chmodSync(dir, 0o555)
  let failedHandle = null
  let threw = false
  try {
    failedHandle = bootstrapApplicationStorage({ userDataDir: dir, setAsDefault: false })
  } catch {
    threw = true
  } finally {
    fs.chmodSync(dir, 0o755)
  }
  if (failedHandle) {
    assert.equal(failedHandle.status, 'locked-recovery-required', 'failed initial commit yields non-authoritative locked fallback')
    assert.ok(failedHandle.lockRecoveryMessage)
    failedHandle.close()
  } else {
    assert.equal(threw, true, 'or throws before creating authoritative store')
  }

  assert.equal(fs.existsSync(path.join(dir, 'ims-app.migration.json')), false, 'no completion marker written on failed commit')
  assert.equal(fs.existsSync(path.join(dir, 'ims-app.db')), false, 'no authoritative ims-app.db left behind on unwritable target')
  assert.equal(sha256(legacyDbPath), legacyShaBefore, 'legacy business DB SHA-256 byte-identical after failed migration')

  // 恢复正常权限后重试 → 迁移成功、应用锁密码哈希与版本保留、旧密码可登录错误密码拒绝、业务货品仍在
  const handle = bootstrapApplicationStorage({ userDataDir: dir, setAsDefault: false })
  try {
    assert.equal(handle.status, 'migrated-legacy')
    assert.ok(fs.existsSync(path.join(dir, 'ims-app.migration.json')))
    const auth = new AuthService(handle.database, handle.lockRecoveryMessage)
    const wrong = await auth.login(fakeSender, { username: 'legacy-admin', password: 'Wrong-Pass-999' })
    assert.equal(wrong.ok, false, 'wrong password rejected')
    const ok = await auth.login(fakeSender, { username: 'legacy-admin', password: 'LegacyPass-123' })
    assert.equal(ok.ok, true, 'original legacy password logs in after recovery')
    const userRow = handle.database.prepare('SELECT password_version FROM auth_user WHERE id = 1').get()
    assert.equal(userRow.password_version, 3, 'password_version preserved without bumping')
    const goods = await (async () => {
      const ro = new DatabaseSync(legacyDbPath, { readOnly: true })
      try { return ro.prepare('SELECT COUNT(*) AS c FROM goods WHERE article_number = ?').get('ROLLBACK-G1').c } finally { ro.close() }
    })()
    assert.equal(goods, 1, 'business goods preserved')
  } finally {
    handle.close()
  }
})

test('drill 2 (config authority separation, §5.2): password changed after config split never resurrects old business DB password on restart', async () => {
  const dir = tempDir('no-old-pw-resurrect')
  const { legacyHash } = await seedLegacyV14WithLock(dir)
  const legacyDbPath = path.join(dir, 'ims-local.db')

  let handle = bootstrapApplicationStorage({ userDataDir: dir, setAsDefault: false })
  assert.equal(handle.status, 'migrated-legacy')
  const newHash = hashPasswordSync('NewPass-999')
  // 迁移完成后在新应用库修改密码并递增版本；旧业务库配置停止写入
  handle.database.prepare('UPDATE auth_user SET password_hash = ?, password_version = password_version + 1, updated_at = ? WHERE id = 1')
    .run(newHash, new Date().toISOString())
  handle.close()

  // 旧业务库里的密码哈希仍是迁移时的旧值（未被回写）
  const ro = new DatabaseSync(legacyDbPath, { readOnly: true })
  const legacyRow = ro.prepare('SELECT password_hash FROM auth_user WHERE id = 1').get()
  ro.close()
  assert.equal(legacyRow.password_hash, legacyHash, 'legacy business DB auth row never written back after split')

  // 重启重新打开配置存储：只认新密码，不复活旧密码
  handle = bootstrapApplicationStorage({ userDataDir: dir, setAsDefault: false })
  try {
    assert.notEqual(handle.status, 'locked-recovery-required')
    const auth = new AuthService(handle.database, handle.lockRecoveryMessage)
    assert.equal((await auth.login(fakeSender, { username: 'legacy-admin', password: 'LegacyPass-123' })).ok, false, 'old password cannot log in after restart')
    assert.equal((await auth.login(fakeSender, { username: 'legacy-admin', password: 'NewPass-999' })).ok, true, 'new password logs in after restart')
  } finally {
    handle.close()
  }
})

test('drill 3 (offline backup compatible rollback): full-directory offline restore recovers consistent data and password without mixing partial snapshots', async () => {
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

  let handle = bootstrapApplicationStorage({ userDataDir: userData, setAsDefault: false })
  const backupHash = hashPasswordSync('BackupPass-111')
  handle.database.prepare("DELETE FROM auth_user").run()
  handle.database.prepare("INSERT INTO auth_user (id, username, password_hash, password_version, created_at, updated_at) VALUES (1, 'backup-admin', ?, 1, ?, ?)")
    .run(backupHash, new Date().toISOString(), new Date().toISOString())
  handle.database.prepare("INSERT INTO app_settings (section, key, value, updated_at) VALUES ('auth', 'loginEnabled', 'true', ?) ON CONFLICT(section, key) DO UPDATE SET value = 'true'")
    .run(new Date().toISOString())
  handle.close()

  // 全连接关闭后整目录离线备份（ims-app.db + 标记 + 业务库 + 图片整体一致）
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
  handle = bootstrapApplicationStorage({ userDataDir: userData, setAsDefault: false })
  handle.database.prepare('UPDATE auth_user SET password_hash = ? WHERE id = 1').run(hashPasswordSync('ChangedPass-222'))
  handle.close()

  // 兼容回退：整目录离线恢复备份（绝不只拿旧业务库覆盖新配置库造成错配）
  const modifiedSaved = path.join(root, 'modified-for-audit')
  fs.cpSync(userData, modifiedSaved, { recursive: true })
  fs.rmSync(userData, { recursive: true, force: true })
  fs.cpSync(offlineBackup, userData, { recursive: true })

  handle = bootstrapApplicationStorage({ userDataDir: userData, setAsDefault: false })
  try {
    assert.notEqual(handle.status, 'locked-recovery-required', 'full directory backup restores clean app-storage authority without lock recovery')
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

test('drill 4 (incompatible schema rollback guard): business DB schema version newer than supported is rejected without downgrade writes', () => {
  const dir = tempDir('future-schema')
  const s = createLocalService({ dataDir: dir })
  s.initialize()
  s.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  s.close()

  const dbPath = path.join(dir, 'ims-local.db')
  const rw = new DatabaseSync(dbPath)
  rw.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (99, 'future_test_version', '2026-12-29')").run()
  rw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  rw.close()
  const shaBefore = sha256(dbPath)

  const reopened = createLocalService({ dataDir: dir })
  assert.throws(() => reopened.initialize(), /版本|version|schema|支持/i)
  try { reopened.close() } catch { /* ignore */ }

  assert.equal(sha256(dbPath), shaBefore, 'future-schema DB file bytes unchanged (no destructive downgrade write)')
  const ro = new DatabaseSync(dbPath, { readOnly: true })
  const maxV = ro.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v
  ro.close()
  assert.equal(maxV, 99)
})
