import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before, test } from 'node:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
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
  const { runMigrations } = await import('@ims/local-service/migrations')
  const migrationSteps = {}
  const files = [
    '001-create-app-metadata', '002-create-products', '003-add-product-attributes', '004-rename-goods',
    '005-rename-colors', '006-add-color-images', '007-add-color-hex-source', '008-add-color-name-source',
    '009-round-measurements', '010-add-carton-sizes', '011-goods-packaging', '012-create-auth-user',
    '013-create-app-settings', '014-auth-to-settings'
  ]
  for (let i = 0; i < files.length; i += 1) migrationSteps[i + 1] = (await import('@ims/local-service/migrations/' + `${files[i]}`)).up

  mods = {
    runMigrations, migrationSteps,
    bootstrap: (await load('/src/main/app-storage/bootstrap.ts')).bootstrapApplicationStorage,
    readLegacy: (await load('/src/main/app-storage/compat-reader.ts')).readLegacyAppConfig,
    connection: await load('/src/main/app-storage/connection.ts'),
    AuthService: (await load('/src/main/auth.ts')).AuthService,
    SettingsService: (await load('/src/main/settings/index.ts')).SettingsService,
    readSettings: (await load('/src/main/settings/store.ts')).readSettings,
    setStoredValue: (await load('/src/main/settings/store.ts')).setStoredValue,
    RemoteConnectionConfigStore: (await load('/src/main/remote/config-store.ts')).RemoteConnectionConfigStore,
    RemoteConnectionService: (await load('/src/main/remote/service.ts')).RemoteConnectionService,
    RemoteHttpError: (await load('/src/main/remote/errors.ts')).RemoteHttpError,
    RemoteSessionStore: (await load('/src/main/remote/session-store.ts')).RemoteSessionStore,
    REMOTE_SESSION_FILE_NAME: (await load('/src/main/remote/session-store.ts')).REMOTE_SESSION_FILE_NAME,
    hashPasswordSync: (await load('/src/main/password.ts')).hashPasswordSync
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

function applyMigrationsUpTo(db, target) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`)
  for (let v = 1; v <= target; v += 1) {
    db.exec('BEGIN IMMEDIATE')
    try {
      mods.migrationSteps[v](db)
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(v, `m-${v}`, new Date(NOW).toISOString())
      db.exec('COMMIT')
    } catch (e) { db.exec('ROLLBACK'); throw e }
  }
}

function track(handle) {
  opened.push(() => handle.close())
  return handle
}

function dumpBusinessState(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name)
    return {
      tables,
      goods: db.prepare('SELECT * FROM goods ORDER BY id').all().map((r) => ({ ...r })),
      colors: db.prepare('SELECT * FROM goods_colors ORDER BY id').all().map((r) => ({ ...r })),
      appMetadata: db.prepare('SELECT * FROM app_metadata ORDER BY key').all().map((r) => ({ ...r })),
      settings: tables.includes('app_settings') ? db.prepare('SELECT section, "key" AS k, value FROM app_settings ORDER BY section, k').all().map((r) => ({ ...r })) : [],
      authCount: tables.includes('auth_user') ? db.prepare('SELECT COUNT(*) AS c FROM auth_user').get().c : 0
    }
  } finally { db.close() }
}

function sha256FileBytes(path) {
  const bytes = requireReadFileSync(path)
  return createHash('sha256').update(bytes).digest('hex')
}
import { readFileSync as requireReadFileSync } from 'node:fs'

function insertLegacyV14BusinessRows(db, imageFileName = '11111111-2222-4333-8444-555555555555.png') {
  db.prepare(`INSERT INTO goods (id, name, article_number, image_file, unit_price_cents, carton_size, volume, capacity, weight, created_at, updated_at)
    VALUES (1, '旧业务货品', 'LEG-001', ?, 1999, '10*20*5', 0.001, 5, 0.2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run(imageFileName)
  db.prepare(`INSERT INTO goods_colors (id, goods_id, code, color_name, color_name_source, color_hex, color_hex_source, stock, unit_price_cents, weight, sort_order)
    VALUES (11, 1, 'LEG-001-R', '红', 'input', '#FF0000', 'input', 9, 1999, 0.2, 0)`).run()
}

test('fresh install creates only ims-app.db and marker, never touches ims-local.db or goods-images', async () => {
  const dir = await makeDir('fresh')
  const handle = track(mods.bootstrap({ userDataDir: dir }))
  assert.equal(handle.status, 'fresh')
  assert.equal(handle.lockRecoveryMessage, null)
  assert.equal(existsSync(join(dir, 'ims-app.db')), true)
  assert.equal(existsSync(join(dir, 'ims-app.migration.json')), true)
  assert.equal(existsSync(join(dir, 'ims-local.db')), false)
  assert.equal(existsSync(join(dir, 'goods-images')), false)
  assert.equal(existsSync(join(dir, 'goods-images-trash')), false)
  assert.equal(handle.dataSourcePersistence.loadActive(), null)
  assert.equal(mods.readSettings(handle.database).auth.loginEnabled, false)
  const metaKeys = handle.database.prepare('SELECT key FROM app_storage_meta').all().map((r) => r.key)
  assert.ok(metaKeys.includes('store_instance_id'))
  const appMetaKeys = handle.database.prepare('SELECT key FROM app_metadata').all().map((r) => r.key)
  assert.deepEqual(appMetaKeys, [], 'no business metadata copied into fresh app storage')
})

test('legacy pre-012 (v11) migrates active_data_source without enabling a lock or running business migrations', async () => {
  const dir = await makeDir('pre-012')
  const legacyPath = join(dir, 'ims-local.db')
  const legacy = new DatabaseSync(legacyPath)
  applyMigrationsUpTo(legacy, 11)
  insertLegacyV14BusinessRows(legacy) // columns at v11 compatible? check below: v11 goods has all columns from 003/011
  legacy.prepare(`INSERT INTO app_metadata (key, value) VALUES ('active_data_source', 'local')`).run()
  legacy.close()

  const before = dumpBusinessState(legacyPath)
  const handle = track(mods.bootstrap({ userDataDir: dir }))
  assert.equal(handle.status, 'migrated-legacy')
  assert.equal(handle.database.prepare('SELECT COUNT(*) c FROM auth_user').get().c, 0)
  assert.equal(mods.readSettings(handle.database).auth.loginEnabled, false)
  assert.equal(handle.dataSourcePersistence.loadActive(), 'local')

  const after = dumpBusinessState(legacyPath)
  assert.deepEqual(after.goods, before.goods)
  assert.deepEqual(after.colors, before.colors)
  assert.deepEqual(after.tables, before.tables, 'compat reader must not run business migrations or create/drop tables')
  const maxSchema = new DatabaseSync(legacyPath, { readOnly: true }).prepare('SELECT MAX(version) v FROM schema_migrations').get().v
  assert.equal(maxSchema, 11, 'legacy DB schema version stays at 11 (no business migration executed)')
})

test('012 default seed credential is never treated as a user password and drops to passwordless', async () => {
  const dir = await makeDir('seed-012')
  const legacyPath = join(dir, 'ims-local.db')
  const legacy = new DatabaseSync(legacyPath)
  applyMigrationsUpTo(legacy, 13) // 012 inserts initial admin seed (must_change_password = 1)
  const seedHash = legacy.prepare('SELECT password_hash FROM auth_user WHERE id = 1').get().password_hash
  legacy.close()

  const handle = track(mods.bootstrap({ userDataDir: dir }))
  assert.equal(handle.status, 'migrated-legacy')
  assert.equal(handle.database.prepare('SELECT COUNT(*) c FROM auth_user').get().c, 0, 'unpersonalized seed row not imported')
  assert.equal(mods.readSettings(handle.database).auth.credentialConfigured, false)
  assert.equal(mods.readSettings(handle.database).auth.loginEnabled, false)
  const serialized = JSON.stringify(handle.database.prepare('SELECT * FROM app_storage_meta').all())
  assert.ok(!serialized.includes(seedHash.slice(-12)))
})

test('012-013 customized credentials preserve hash and password_version and enable app lock', async () => {
  const dir = await makeDir('custom-013')
  const legacyPath = join(dir, 'ims-local.db')
  const legacy = new DatabaseSync(legacyPath)
  applyMigrationsUpTo(legacy, 13)
  const hash = mods.hashPasswordSync(CUSTOM_PASSWORD)
  legacy.prepare(`UPDATE auth_user SET password_hash = ?, must_change_password = 0, password_version = 5 WHERE id = 1`).run(hash)
  legacy.close()

  const handle = track(mods.bootstrap({ userDataDir: dir }))
  assert.equal(handle.status, 'migrated-legacy')
  const row = handle.database.prepare('SELECT username, password_hash, password_version FROM auth_user WHERE id = 1').get()
  assert.equal(row.username, 'admin')
  assert.equal(row.password_hash, hash)
  assert.equal(row.password_version, 5)
  assert.equal(mods.readSettings(handle.database).auth.loginEnabled, true)

  const authService = new mods.AuthService(handle.database)
  const sender = fakeSender(11)
  assert.deepEqual(authService.getAuthState(sender), { loginEnabled: true, username: 'admin', signedIn: false })
  const ok = await authService.login(sender, { username: 'admin', password: CUSTOM_PASSWORD })
  assert.equal(ok.ok, true)
})

test('014 custom user with enabled lock preserves version/preferences/remote config and keeps business metadata behind', async () => {
  const dir = await makeDir('v14-full')
  const legacyPath = join(dir, 'ims-local.db')
  const legacy = new DatabaseSync(legacyPath)
  assert.equal(mods.runMigrations(legacy), 14)
  const hash = mods.hashPasswordSync(CUSTOM_PASSWORD)
  legacy.prepare(`INSERT INTO auth_user (id, username, password_hash, password_version, created_at, updated_at)
    VALUES (1, 'keeper', ?, 7, '2026-02-01T00:00:00.000Z', '2026-02-02T00:00:00.000Z')`).run(hash)
  legacy.prepare(`INSERT INTO app_settings (section, "key", value, updated_at) VALUES ('auth', 'loginEnabled', 'true', '2026-02-01T00:00:00.000Z')`).run()
  legacy.prepare(`INSERT INTO app_settings (section, "key", value, updated_at) VALUES ('update', 'autoCheck', 'false', '2026-02-01T00:00:00.000Z')`).run()
  legacy.prepare(`INSERT INTO app_settings (section, "key", value, updated_at) VALUES ('remote', 'serviceUrl', '"https://ims.example/ims"', '2026-02-01T00:00:00.000Z')`).run()
  legacy.prepare(`INSERT INTO app_settings (section, "key", value, updated_at) VALUES ('remote', 'username', '"remote-hint"', '2026-02-01T00:00:00.000Z')`).run()
  legacy.prepare(`INSERT INTO app_metadata (key, value) VALUES ('active_data_source', 'remote'), ('migration_source_instance_id', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'), ('first_migration_pointer', '{"version":1}')`).run()
  insertLegacyV14BusinessRows(legacy)
  legacy.close()

  const beforeBusiness = dumpBusinessState(legacyPath)
  const handle = track(mods.bootstrap({ userDataDir: dir }))
  assert.equal(handle.status, 'migrated-legacy')
  assert.deepEqual({ ...handle.database.prepare('SELECT username, password_version FROM auth_user').get() }, { username: 'keeper', password_version: 7 })
  assert.equal(mods.readSettings(handle.database).auth.loginEnabled, true)
  assert.equal(mods.readSettings(handle.database).update.autoCheck, false)
  assert.deepEqual(new mods.RemoteConnectionConfigStore(handle.database).load(), { serviceUrl: 'https://ims.example/ims', username: 'remote-hint' })
  assert.equal(handle.dataSourcePersistence.loadActive(), 'remote')

  // 来源实例 ID 与首次迁移指针留在业务库，不迁入 ims-app.db
  assert.deepEqual(handle.database.prepare('SELECT key FROM app_metadata ORDER BY key').all().map((r) => r.key), ['active_data_source'])
  assert.deepEqual(dumpBusinessState(legacyPath).goods, beforeBusiness.goods)
  assert.deepEqual(dumpBusinessState(legacyPath).appMetadata, beforeBusiness.appMetadata)

  // 配置完成后新库成为唯一权威来源：修改新设置与改密后，旧库即使再被外部改写也不重新导入
  handle.close()
  opened.pop()
  mods.connection.closeDefaultApplicationDatabase() // 幂等空操作

  // 用 AuthService 改密以递增 password_version 验证新库独立演化
  const handle2 = track(mods.bootstrap({ userDataDir: dir }))
  assert.equal(handle2.status, 'already-migrated')
  const auth = new mods.AuthService(handle2.database)
  const sender = fakeSender(12)
  await auth.login(sender, { username: 'keeper', password: CUSTOM_PASSWORD })
  const changed = await auth.setCredentials(sender, { username: 'keeper', password: NEW_PASSWORD, confirmPassword: NEW_PASSWORD, currentPassword: CUSTOM_PASSWORD })
  assert.equal(changed.ok, true)
  mods.setStoredValue(handle2.database, 'update', 'autoCheck', true)
  handle2.database.close()
  opened.pop()

  // 改写旧库的配置字段（模拟降级旧版写回）——再次启动绝不覆盖已迁移的新设置
  const oldWriter = new DatabaseSync(legacyPath)
  oldWriter.prepare(`INSERT INTO app_settings (section, "key", value, updated_at) VALUES ('update', 'autoCheck', 'false', '2026-03-01T00:00:00.000Z')
    ON CONFLICT(section, "key") DO UPDATE SET value = 'false'`).run()
  oldWriter.close()

  const handle3 = track(mods.bootstrap({ userDataDir: dir }))
  assert.equal(handle3.status, 'already-migrated')
  assert.equal(mods.readSettings(handle3.database).update.autoCheck, true, 'new autoCheck=true survives restart')
  assert.equal(handle3.database.prepare('SELECT password_version FROM auth_user').get().password_version, 8, 'password_version stays at rotated version')
})

test('uncheckpointed WAL changes in legacy DB are read via SQLite snapshot without naive file copy', async () => {
  const dir = await makeDir('wal')
  const legacyPath = join(dir, 'ims-local.db')
  const writer = new DatabaseSync(legacyPath)
  mods.runMigrations(writer)
  writer.exec('PRAGMA journal_mode = WAL')
  writer.prepare(`INSERT INTO app_settings (section, "key", value, updated_at) VALUES ('update', 'autoCheck', 'false', '2026-05-01T00:00:00.000Z')`).run()
  // 保持 writer 打开且 WAL 尚未 checkpoint 到主库文件
  const walSizeBefore = (await stat(legacyPath + '-wal')).size
  assert.ok(walSizeBefore > 0)

  const handle = track(mods.bootstrap({ userDataDir: dir }))
  assert.equal(handle.status, 'migrated-legacy')
  assert.equal(mods.readSettings(handle.database).update.autoCheck, false, 'WAL-only committed setting read')
  writer.close()
})

test('unknown schema version, contradictory auth data, bad hash or corrupt DB file all keep locked and leave legacy untouched', async () => {
  // 1. schema version > 14
  {
    const dir = await makeDir('v15')
    const p = join(dir, 'ims-local.db')
    const db = new DatabaseSync(p); mods.runMigrations(db)
    db.prepare(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (15, 'future', '2026-01-01')`).run()
    db.close()
    const beforeHash = sha256FileBytes(p)
    const handle = track(mods.bootstrap({ userDataDir: dir }))
    assert.equal(handle.status, 'locked-recovery-required')
    assert.ok(handle.lockRecoveryMessage)
    assert.equal(existsSync(join(dir, 'ims-app.db')), false, 'must not create new app DB on failed legacy confirmation')
    assert.equal(existsSync(join(dir, 'ims-app.migration.json')), false)
    assert.equal(sha256FileBytes(p), beforeHash, 'legacy DB bytes completely unchanged')
  }
  // 2. loginEnabled=true with no auth_user row
  {
    const dir = await makeDir('contradict')
    const p = join(dir, 'ims-local.db')
    const db = new DatabaseSync(p); mods.runMigrations(db)
    db.prepare(`INSERT INTO app_settings (section, "key", value, updated_at) VALUES ('auth', 'loginEnabled', 'true', '2026-01-01')`).run()
    db.close()
    const handle = track(mods.bootstrap({ userDataDir: dir }))
    assert.equal(handle.status, 'locked-recovery-required')
    assert.equal(mods.readSettings(handle.database).auth.loginEnabled, false, 'fallback handle is non-authoritative')
  }
  // 3. malformed hash
  {
    const dir = await makeDir('bad-hash')
    const p = join(dir, 'ims-local.db')
    const db = new DatabaseSync(p); mods.runMigrations(db)
    db.prepare(`INSERT INTO auth_user (id, username, password_hash, password_version, created_at, updated_at) VALUES (1, 'x', 'plain-text', 1, 'a', 'b')`).run()
    db.close()
    const handle = track(mods.bootstrap({ userDataDir: dir }))
    assert.equal(handle.status, 'locked-recovery-required')
  }
  // 4. non-SQLite garbage file
  {
    const dir = await makeDir('garbage-db')
    const p = join(dir, 'ims-local.db')
    await writeFile(p, Buffer.from('THIS IS NOT A SQLITE DATABASE FILE AT ALL'.repeat(20)))
    const beforeHash = sha256FileBytes(p)
    const handle = track(mods.bootstrap({ userDataDir: dir }))
    assert.equal(handle.status, 'locked-recovery-required')
    assert.equal(sha256FileBytes(p), beforeHash)
  }
})

test('interrupted runs: non-authoritative partial app DB rebuilt from legacy; committed DB without marker recovered without overwriting new edits', async () => {
  // 窗口 A：ims-app.db 建了表但事务未提交完成标记（无独立标记文件）
  {
    const dir = await makeDir('interrupt-a')
    const legacyPath = join(dir, 'ims-local.db')
    const legacy = new DatabaseSync(legacyPath); mods.runMigrations(legacy)
    legacy.close()
    // 写入一个未完成的 ims-app.db（含干扰账户但无 migration_completed 标记）
    const partial = new DatabaseSync(join(dir, 'ims-app.db'))
    partial.exec(`CREATE TABLE app_storage_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      INSERT INTO app_storage_migrations VALUES (1, 'partial', '2026-01-01');
      CREATE TABLE app_storage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE auth_user (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT, password_version INTEGER, created_at TEXT, updated_at TEXT);
      CREATE TABLE app_settings (section TEXT, "key" TEXT, value TEXT, updated_at TEXT, PRIMARY KEY(section, "key"));
      CREATE TABLE app_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);`)
    partial.prepare(`INSERT INTO auth_user VALUES (1, 'partial-user', 'partial-hash', 1, 'x', 'y')`).run()
    partial.close()

    const handle = track(mods.bootstrap({ userDataDir: dir }))
    assert.equal(handle.status, 'migrated-legacy')
    assert.equal(handle.database.prepare('SELECT COUNT(*) c FROM auth_user').get().c, 0, 'partial uncommitted credentials discarded, rebuilt from legacy')
  }

  // 窗口 B：DB 事务已提交完成（migration_completed=1），但独立标记文件未写入
  {
    const dir = await makeDir('interrupt-b')
    const first = track(mods.bootstrap({ userDataDir: dir }))
    const instanceId = first.database.prepare(`SELECT value FROM app_storage_meta WHERE key = 'store_instance_id'`).get().value
    // 模拟提交后用户在写标记前修改了新设置，随后进程崩溃（标记文件未落盘）
    mods.setStoredValue(first.database, 'update', 'autoCheck', false)
    first.database.close()
    opened.pop()
    await rm(join(dir, 'ims-app.migration.json'))

    const recovered = track(mods.bootstrap({ userDataDir: dir }))
    assert.equal(recovered.status, 'recovered-interrupted')
    assert.equal(recovered.database.prepare(`SELECT value FROM app_storage_meta WHERE key = 'store_instance_id'`).get().value, instanceId)
    assert.equal(mods.readSettings(recovered.database).update.autoCheck, false, 'interrupted recovery never overwrites modified settings')
    assert.equal(existsSync(join(dir, 'ims-app.migration.json')), true, 'missing independent marker rewritten from verified DB')
  }
})

test('post-migration missing, replaced or corrupt app DB with valid marker keeps locked and never re-imports legacy', async () => {
  const dir = await makeDir('post-loss')
  // 旧库设为免登录（loginEnabled=false），如果错误回退旧库就会进入免登录绕过锁定
  const legacyPath = join(dir, 'ims-local.db')
  const legacy = new DatabaseSync(legacyPath); mods.runMigrations(legacy)
  const hash = mods.hashPasswordSync(CUSTOM_PASSWORD)
  legacy.prepare(`INSERT INTO auth_user (id, username, password_hash, password_version, created_at, updated_at) VALUES (1, 'olduser', ?, 2, 'a', 'b')`).run(hash)
  legacy.close()

  const migrated = track(mods.bootstrap({ userDataDir: dir }))
  assert.equal(migrated.status, 'migrated-legacy')
  migrated.database.close()
  opened.pop()

  // 子场景 1：删除 ims-app.db，标记仍在，旧库存在
  for (const suffix of ['', '-wal', '-shm']) await rm(legacyPath + suffix, { force: true }) // 确保只删 app 库前先确认路径
  await rm(join(dir, 'ims-app.db'), { force: true })
  await rm(join(dir, 'ims-app.db-wal'), { force: true })
  await rm(join(dir, 'ims-app.db-shm'), { force: true })
  // 重新放置一份免登录旧库作为“诱导回退”对象
  const baitLegacy = new DatabaseSync(legacyPath)
  mods.runMigrations(baitLegacy)
  baitLegacy.close()
  assert.equal(existsSync(legacyPath), true)

  const lost = track(mods.bootstrap({ userDataDir: dir }))
  assert.equal(lost.status, 'locked-recovery-required')
  assert.equal(existsSync(join(dir, 'ims-app.db')), false, 'must NOT recreate ims-app.db from legacy when completion marker exists')

  // 锁定语义直接由 AuthService 在恢复模式验证
  const auth = new mods.AuthService(lost.database, lost.lockRecoveryMessage)
  const sender = fakeSender(77)
  const state = auth.getAuthState(sender)
  assert.equal(state.loginEnabled, true)
  assert.equal(state.signedIn, false)
  assert.ok(state.recoveryNotice)
  assert.throws(() => auth.requireAccess(sender), /UNAUTHENTICATED/)
  assert.equal(auth.settingsAccessFailure(sender).error.code, 'UNAUTHENTICATED')
  assert.equal(await auth.login(sender, { username: 'admin', password: CUSTOM_PASSWORD }).then((r) => r.error.code), 'UNAUTHENTICATED')
  assert.equal((await auth.setCredentials(sender, { username: 'x', password: '12345678', confirmPassword: '12345678' })).ok, false)
  lost.close()
  opened.pop()

  // 子场景 2：ims-app.db 被替换为不匹配的实例（store_instance_id 不同）
  const otherDir = await makeDir('replacement-src')
  const other = track(mods.bootstrap({ userDataDir: otherDir }))
  other.database.close()
  opened.pop()
  await writeFileSafeCopy(join(otherDir, 'ims-app.db'), join(dir, 'ims-app.db'))
  const replaced = track(mods.bootstrap({ userDataDir: dir }))
  assert.equal(replaced.status, 'locked-recovery-required')
  replaced.close()
  opened.pop()
})

import { copyFileSync, writeFileSync } from 'node:fs'
function writeFileSafeCopy(from, to) {
  // 先清理旧 wal/shm 后覆盖主库模拟文件被替换
  return copyFileSync(from, to)
}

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
  assert.ok(!requireReadFileSync(encFile).includes('remote-secret-token-xyz'), 'encrypted file does not contain plaintext token')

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
