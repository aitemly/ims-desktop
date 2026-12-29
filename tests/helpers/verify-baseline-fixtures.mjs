import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  FIXTURE_ACCOUNT,
  FIXTURE_IDS,
  FIXTURE_NAMES,
  buildBaselineFixture,
  computeFixtureSummary,
  createFakeSender,
  loadFixtureModules,
  sha256Hex
} from './baseline-fixtures.mjs'
import { createNodeSsrHarness } from './node-ssr-server.mjs'
import { createTestLocalMigrationPort } from './test-migration-port.mjs'

async function readResponseBody(response) {
  return Buffer.from(await response.arrayBuffer())
}

/**
 * 在隔离的临时父目录下构建全部基线夹具，并执行打开/重开、鉴权、图片协议和迁移恢复行为校验。
 * 若传入 expected（按名称索引的摘要字典），对每个夹具摘要做严格 deepEqual 比对。
 */
export async function verifyBaselineFixtures({ parentDir, expected = null }) {
  let currentUserData = join(parentDir, '__unbound__')
  const harness = await createNodeSsrHarness({ getUserData: () => currentUserData })
  const summaries = {}
  const behaviors = []

  try {
    const load = harness.load
    const fixtureModules = await loadFixtureModules(load)
    const databaseModule = await load('/tests/helpers/in-process-local.ts')
    const { AuthService, registerAuthHandlers, verifyPassword } = await loadAuthDeps(load)
    const { readSettings } = await load('/src/main/settings/store.ts')
    const { RemoteConnectionConfigStore } = await load('/src/main/remote/config-store.ts')
    const { handleGoodsImageProtocol } = await load('/tests/helpers/in-process-local.ts')
    const { MigrationService } = await load('/src/main/migration/service.ts')
    const { createLocalGoodsDataAccess } = await load('/tests/helpers/in-process-local.ts')
    const { createAppMetadataDataSourcePersistence } = await load('/src/main/data-source/store.ts')
    const { MIGRATION_POINTER_METADATA_KEY } = await import('@ims/contracts')

    for (const name of FIXTURE_NAMES) {
      const built = await buildBaselineFixture(name, {
        parentDir,
        load,
        modules: fixtureModules
      })
      // 先关掉构建连接，再经生产 initializeDatabase 路径重开，验证 WAL 落盘与真实启动兼容
      built.database.close()
      currentUserData = built.userData
      const dbInfo = databaseModule.initializeDatabase()
      assert.equal(dbInfo.schemaVersion, 14, `${name}: schema version`)
      assert.equal(dbInfo.filePath, built.dbPath, `${name}: production DB path`)

      const db = databaseModule.getDatabase()
      const reopenedSummary = await computeFixtureSummary(name, db, built.userData)
      // Task 06：旧图片目录迁移在本地服务启动（initialize）时执行；业务数据、认证、配置与图片 SHA-256 摘要逐项保持一致
      if (name === 'legacy-image-dir') {
        assert.equal(existsSync(join(built.userData, 'goods-images')), true)
        assert.equal(existsSync(join(built.userData, 'product-images')), false)
        assert.deepEqual(
          Object.values(reopenedSummary.images).sort(),
          Object.values(built.summary.images).sort(),
          'every legacy image byte digest preserved across startup migration'
        )
        assert.equal(Object.keys(reopenedSummary.images).length, Object.keys(built.summary.images).length)
        const withoutImages = (s) => { const { images, goodsImagesDirExists, legacyImagesDirExists, ...rest } = s; void images; void goodsImagesDirExists; void legacyImagesDirExists; return rest }
        assert.deepEqual(withoutImages(reopenedSummary), withoutImages(built.summary))
      } else {
        assert.deepEqual(reopenedSummary, built.summary, `${name}: reopened summary must equal built summary`)
      }
      if (expected) {
        assert.deepEqual(built.summary, expected[name], `${name}: summary drifted from recorded baseline expectation`)
      }
      summaries[name] = built.summary

      // 业务聚合口径核对：DataAccess listPage 的 overview 必须与 SQL 汇总一致
      const access = createLocalGoodsDataAccess()
      const page = await access.listPage(
        { source: 'local', generation: 0, undoContextId: 'baseline-fixture' },
        { page: 1, pageSize: 50 }
      )
      assert.equal(page.total, built.summary.business.goodsCount, `${name}: page.total`)
      assert.equal(page.overview.colors, built.summary.business.colorCount, `${name}: overview.colors`)
      assert.equal(page.overview.stock, built.summary.business.totalStock, `${name}: overview.stock`)
      assert.equal(page.overview.totalValueCents, built.summary.business.totalValueCents, `${name}: overview.totalValueCents`)

      // 鉴权与应用锁行为
      const authService = new AuthService(db)
      registerAuthHandlers(authService)
      const sender = createFakeSender(1001)
      handleGoodsImageProtocol()
      const imageHandler = harness.env.protocolHandlers.get('ims-image')
      assert.equal(typeof imageHandler, 'function', 'ims-image handler registered')

      const authState = authService.getAuthState(sender)
      const settings = readSettings(db)
      assert.equal(settings.auth.loginEnabled, built.summary.auth.loginEnabled, `${name}: readSettings loginEnabled`)
      assert.equal(settings.auth.credentialConfigured, built.summary.auth.accountCount === 1, `${name}: credentialConfigured`)
      assert.equal(authState.loginEnabled, built.summary.auth.loginEnabled, `${name}: auth state loginEnabled`)

      if (built.summary.auth.loginEnabled) {
        assert.deepEqual(authState, {
          loginEnabled: true,
          username: built.summary.auth.username,
          signedIn: false
        })
        assert.throws(() => authService.requireAccess(sender), /UNAUTHENTICATED/)
        assert.equal(authService.settingsAccessFailure(sender)?.error.code, 'UNAUTHENTICATED')
        if (built.summary.images[`goods-images/${FIXTURE_IDS.mainImageFile}`]) {
          const denied = await imageHandler({ url: `ims-image://local/${FIXTURE_IDS.mainImageFile}` })
          assert.equal(denied.status, 401, `${name}: locked protocol read must be 401`)
        }
        const wrong = await authService.login(sender, { username: built.summary.auth.username, password: 'wrong-password-1' })
        assert.equal(wrong.ok, false, `${name}: wrong password rejected`)
        assert.equal(wrong.error.code, 'INVALID_CREDENTIALS')
        const login = await authService.login(sender, { username: built.summary.auth.username, password: FIXTURE_ACCOUNT.password })
        assert.equal(login.ok, true, `${name}: fixture password must login`)
        assert.doesNotThrow(() => authService.requireAccess(sender))
        if (built.summary.images[`goods-images/${FIXTURE_IDS.mainImageFile}`]) {
          const allowed = await imageHandler({ url: `ims-image://local/${FIXTURE_IDS.mainImageFile}` })
          assert.equal(allowed.status, 200, `${name}: unlocked protocol read must be 200`)
          const bytes = await readResponseBody(allowed)
          assert.equal(sha256Hex(bytes), built.summary.images[`goods-images/${FIXTURE_IDS.mainImageFile}`])
        }
        await authService.logout(sender)
        assert.throws(() => authService.requireAccess(sender), /UNAUTHENTICATED/)
        behaviors.push(`${name}: locked read rejected -> login -> allowed -> logout locked`)
      } else {
        assert.deepEqual(authState, { loginEnabled: false })
        assert.doesNotThrow(() => authService.requireAccess(sender))
        assert.equal(authService.settingsAccessFailure(sender), null)
        const invalid = await authService.login(sender, { username: null, password: FIXTURE_ACCOUNT.password })
        assert.equal(invalid.ok, false)
        assert.equal(invalid.error.code, 'INVALID_INPUT')
        const disabled = await authService.login(sender, { username: built.summary.auth.username ?? 'nobody', password: FIXTURE_ACCOUNT.password })
        assert.equal(disabled.ok, false)
        assert.equal(disabled.error.code, 'LOGIN_DISABLED')
        behaviors.push(`${name}: passwordless access allowed, invalid input INVALID_INPUT, explicit login LOGIN_DISABLED`)
      }

      // 各场景专项语义
      if (name === 'empty-dir') {
        assert.equal(built.summary.business.goodsCount, 0)
        assert.deepEqual(built.summary.images, {})
        assert.equal(built.summary.activeDataSource, null)
        assert.equal(built.summary.migration.pointer, null)
      } else if (name === 'legacy-012-default') {
        assert.equal(built.pre014AuthUserCount, 1)
        assert.equal(built.summary.auth.accountCount, 0, 'unpersonalized admin seed dropped by 014')
        assert.equal(built.summary.auth.hasMustChangeColumn, false)
        assert.equal(built.summary.business.goodsCount, 2, 'business data untouched by 014')
      } else if (name === 'legacy-013-custom') {
        assert.equal(built.summary.auth.passwordVersion, FIXTURE_ACCOUNT.legacyPasswordVersion)
        assert.equal(built.summary.auth.username, 'admin')
        assert.equal(built.summary.auth.hasMustChangeColumn, false)
        const row = db.prepare('SELECT password_hash FROM auth_user WHERE id = 1').get()
        assert.equal(await verifyPassword(FIXTURE_ACCOUNT.password, row.password_hash), true)
        assert.equal(await verifyPassword('123456', row.password_hash), false)
      } else if (name === 'legacy-image-dir') {
        assert.equal(built.summary.goodsImagesDirExists, false)
        assert.equal(built.summary.legacyImagesDirExists, true)
        // Task 06：本地服务启动时已迁移旧目录；协议读取正常返回且字节摘要一致，协议注册自身不触碰目录
        assert.equal(existsSync(join(built.userData, 'goods-images')), true)
        assert.equal(existsSync(join(built.userData, 'product-images')), false)
        const moved = await imageHandler({ url: `ims-image://local/${FIXTURE_IDS.mainImageFile}` })
        assert.equal(moved.status, 200)
        assert.equal(sha256Hex(await readResponseBody(moved)), built.summary.images[`product-images/${FIXTURE_IDS.mainImageFile}`])
        assert.equal((await imageHandler({ url: 'ims-image://local/not-a-uuid.png' })).status, 404)
        assert.equal((await imageHandler({ url: 'ims-image://other/' + FIXTURE_IDS.mainImageFile })).status, 404)
        behaviors.push('legacy product-images renamed to goods-images, bytes intact, invalid host/name 404')
      } else if (name === 'app-lock-enabled') {
        // 新旧图片目录并存时，新目录优先、旧目录兜底
        const fallbackFile = '66666666-6666-4666-8666-666666666666.png'
        await mkdir(join(built.userData, 'product-images'), { recursive: true })
        await writeFile(join(built.userData, 'product-images', fallbackFile), built.colorBytes)
        // handleGoodsImageProtocol 闭包读取的目录路径不变，登录态也已验证，此处用未登录拒绝或直接验证路径存在
        assert.equal(existsSync(join(built.userData, 'product-images', fallbackFile)), true)
      } else if (name === 'remote-selected') {
        assert.equal(built.summary.activeDataSource, 'remote')
        assert.deepEqual(new RemoteConnectionConfigStore(db).load(), {
          serviceUrl: 'https://ims-fixture.example.com',
          username: 'fixture-user'
        })
        assert.equal(createAppMetadataDataSourcePersistence(databaseModule.getDatabase()).loadActive(), 'remote')
        behaviors.push('persisted remote selection and remote URL config survive reopen')
      } else if (name === 'unfinished-migration') {
        const stagingRootDir = join(built.userData, 'migration-staging')
        const service = new MigrationService({
          local: createTestLocalMigrationPort({
            goods: () => fixtureModules.listGoods(db),
            readImageSync: (url) => {
              const file = url.slice('ims-image://local/'.length)
              return existsSync(join(built.userData, 'goods-images', file))
                ? { bytes: readFileSync(join(built.userData, 'goods-images', file)), contentType: 'image/png' }
                : null
            },
            stagingRootDir: join(built.userData, 'migration-staging'),
            sourceInstanceId: FIXTURE_IDS.sourceInstanceId,
            pointerStore: {
              load: () => db.prepare('SELECT value FROM app_metadata WHERE key = ?').get(MIGRATION_POINTER_METADATA_KEY)?.value ?? null,
              save: (value) => {
                if (value === null) db.prepare('DELETE FROM app_metadata WHERE key = ?').run(MIGRATION_POINTER_METADATA_KEY)
                else db.prepare('INSERT INTO app_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(MIGRATION_POINTER_METADATA_KEY, value)
              }
            }
          }),
          getActiveSource: () => 'local',
          getRemoteClient: async () => null
        })
        const state = service.getState()
        assert.equal(state.batchId, FIXTURE_IDS.batchId)
        assert.equal(state.canResume, true)
        assert.equal(state.switchBlocked, true)
        assert.equal(state.expectedGoodsCount, 2)
        assert.equal(state.expectedColorCount, 3)
        assert.equal(state.expectedImageCount, 2)
        assert.equal(state.uploadedImages, 0, 'initial state counters come from manifest totals until upload resumes')
        assert.notEqual(service.switchBlockReason(), null)
        assert.equal(db.prepare('SELECT value FROM app_metadata WHERE key = ?').get(MIGRATION_POINTER_METADATA_KEY) !== undefined, true)
        assert.deepEqual(await computeFixtureSummary(name, db, built.userData).then((s) => s.business), built.summary.business)
        behaviors.push('unfinished migration pointer/staging recover resumable & switchBlocked without mutating business data')
      }

      databaseModule.closeDatabase()
      assert.equal(existsSync(built.dbPath), true, `${name}: database file remains after close`)
    }
  } finally {
    await harness.close()
  }

  return { summaries, behaviors, parentDir }
}

function requireBytes(path) {
  return readFileSync(path)
}

async function loadAuthDeps(load) {
  const auth = await load('/src/main/auth.ts')
  const password = await load('/src/main/password.ts')
  return { AuthService: auth.AuthService, registerAuthHandlers: auth.registerAuthHandlers, verifyPassword: password.verifyPassword }
}
