import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { EventEmitter } from 'node:events'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'

export const FIXTURE_NAMES = [
  'empty-dir',
  'legacy-012-default',
  'legacy-013-custom',
  'app-lock-enabled',
  'app-lock-disabled',
  'legacy-image-dir',
  'remote-selected',
  'unfinished-migration'
]

export const FIXTURE_IDS = {
  sourceInstanceId: '11111111-1111-4111-8111-111111111111',
  snapshotId: '22222222-2222-4222-8222-222222222222',
  batchId: '33333333-3333-4333-8333-333333333333',
  mainImageFile: '44444444-4444-4444-8444-444444444444.png',
  colorImageFile: '55555555-5555-4555-8555-555555555555.png'
}

export const FIXTURE_ACCOUNT = {
  username: 'custom-admin',
  password: 'FixturePass-987',
  legacyPasswordVersion: 3
}

export const FIXED_TIMESTAMP = '2026-12-01T08:00:00.000Z'

const MIGRATION_FILES = [
  '001-create-app-metadata',
  '002-create-products',
  '003-add-product-attributes',
  '004-rename-goods',
  '005-rename-colors',
  '006-add-color-images',
  '007-add-color-hex-source',
  '008-add-color-name-source',
  '009-round-measurements',
  '010-add-carton-sizes',
  '011-goods-packaging',
  '012-create-auth-user',
  '013-create-app-settings',
  '014-auth-to-settings'
]

function pngCrc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : (crc >>> 1)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(pngCrc32(Buffer.concat([typeBytes, data])))
  return Buffer.concat([length, typeBytes, data, crc])
}

/** 确定性 PNG 像素内容，保证跨进程/跨运行 SHA-256 摘要稳定。 */
export function makePngBytes(width, height, rgb) {
  const rowLength = width * 3 + 1
  const raw = Buffer.alloc(rowLength * height, 0)
  for (let row = 0; row < height; row += 1) {
    const offset = row * rowLength + 1
    for (let col = 0; col < width; col += 1) {
      raw[offset + col * 3] = (rgb[0] + row) % 256
      raw[offset + col * 3 + 1] = (rgb[1] + col) % 256
      raw[offset + col * 3 + 2] = rgb[2]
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
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function createFakeSender(id = 1) {
  const sender = new EventEmitter()
  sender.id = id
  sender.sent = []
  sender.send = (channel, payload) => { sender.sent.push({ channel, payload }) }
  sender.isDestroyed = () => false
  return sender
}

export async function collectImageDigests(userData) {
  const result = {}
  for (const dirName of ['goods-images', 'product-images']) {
    const dir = join(userData, dirName)
    if (!existsSync(dir)) continue
    const entries = (await readdir(dir)).sort()
    for (const name of entries) {
      if (!name.endsWith('.png')) continue
      result[`${dirName}/${name}`] = sha256Hex(await readFile(join(dir, name)))
    }
  }
  return result
}

function createSchemaMigrationsTable(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `)
}

async function runMigrationsUpTo(database, modules, targetVersion) {
  createSchemaMigrationsTable(database)
  for (let index = 0; index < targetVersion; index += 1) {
    const version = index + 1
    const fileName = MIGRATION_FILES[index]
    database.exec('BEGIN IMMEDIATE')
    try {
      modules[version].up(database)
      database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(version, fileName, FIXED_TIMESTAMP)
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
  }
}

async function seedAuthCredentials(database, hashPasswordSync, username = 'custom-admin', legacyMustChange = false) {
  const now = FIXED_TIMESTAMP
  if (legacyMustChange) {
    database.prepare(`
      UPDATE auth_user SET username = ?, password_hash = ?, must_change_password = 0, password_version = ?, created_at = ?, updated_at = ?
      WHERE id = 1
    `).run(username, hashPasswordSync(FIXTURE_ACCOUNT.password), FIXTURE_ACCOUNT.legacyPasswordVersion, now, now)
  } else {
    database.prepare(`
      INSERT INTO auth_user (id, username, password_hash, password_version, created_at, updated_at)
      VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET username = excluded.username, password_hash = excluded.password_hash, password_version = excluded.password_version, updated_at = excluded.updated_at
    `).run(username, hashPasswordSync(FIXTURE_ACCOUNT.password), FIXTURE_ACCOUNT.legacyPasswordVersion, now, now)
  }
}

async function seedBusinessRows(database, imageFileName) {
  const now = FIXED_TIMESTAMP
  database.prepare(`
    INSERT INTO goods (id, name, article_number, image_file, unit_price_cents, carton_size, volume, capacity, weight, created_at, updated_at)
    VALUES (1, '夹具货品一', 'FIX-001', ?, 1250, '20*10*5', 0.001, 10, 250, ?, ?)
  `).run(imageFileName ?? null, now, now)
  database.prepare(`
    INSERT INTO goods_colors (id, goods_id, code, color_name, color_name_source, color_hex, color_hex_source, image_file, sort_order, stock, unit_price_cents, weight)
    VALUES (101, 1, 'FIX-001-RED', '正红', 'input', '#FF0000', 'picker', ?, 0, 12, 1250, 250)
  `).run(imageFileName ? FIXTURE_IDS.colorImageFile : null)
  database.prepare(`
    INSERT INTO goods_colors (id, goods_id, code, color_name, color_name_source, color_hex, color_hex_source, image_file, sort_order, stock, unit_price_cents, weight)
    VALUES (102, 1, 'FIX-001-BLU', '', 'auto', '#0000FF', 'input', NULL, 1, 8, 1300, 255)
  `).run()
  database.prepare(`
    INSERT INTO goods (id, name, article_number, image_file, unit_price_cents, carton_size, volume, capacity, weight, created_at, updated_at)
    VALUES (2, '夹具货品二', 'FIX-002', NULL, 800, '', 0, 0, 100, ?, ?)
  `).run(now, now)
  database.prepare(`
    INSERT INTO goods_colors (id, goods_id, code, color_name, color_name_source, color_hex, color_hex_source, image_file, sort_order, stock, unit_price_cents, weight)
    VALUES (201, 2, 'FIX-002-GRN', '绿', 'input', '#008800', 'input', NULL, 0, 5, 800, 100)
  `).run()
}

function setMetadata(database, key, value) {
  if (value === null) {
    database.prepare('DELETE FROM app_metadata WHERE key = ?').run(key)
  } else {
    database.prepare(`
      INSERT INTO app_metadata (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value)
  }
}

async function writeFixtureImages(directory, mainBytes, colorBytes) {
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, FIXTURE_IDS.mainImageFile), mainBytes)
  await writeFile(join(directory, FIXTURE_IDS.colorImageFile), colorBytes)
}

function readGoodsImagesSync(userData) {
  return async (imageUrl) => {
    const fileName = imageUrl.slice('ims-image://local/'.length)
    try {
      const bytes = await readFile(join(userData, 'goods-images', fileName))
      return { bytes, contentType: 'image/png' }
    } catch {
      return null
    }
  }
}

function readGoodsImagesSyncFs(userData) {
  return (imageUrl) => {
    const fileName = imageUrl.slice('ims-image://local/'.length)
    const path = join(userData, 'goods-images', fileName)
    if (!existsSync(path)) return null
    return { bytes: readFileSync(path), contentType: 'image/png' }
  }
}


/**
 * 构建一个隔离夹具：数据库和文件全部位于 userData（调用方传入临时目录子目录）。
 * 返回数据库句柄（保持打开供断言，由调用方负责 close）与上下文摘要。
 */
export async function buildBaselineFixture(name, { parentDir, load, modules }) {
  const userData = join(parentDir, name, 'user-data')
  await mkdir(userData, { recursive: true })
  const dbPath = join(userData, 'ims-local.db')
  const database = new DatabaseSync(dbPath)
  database.exec('PRAGMA foreign_keys = ON')
  database.exec('PRAGMA journal_mode = WAL')

  const { runMigrations } = modules.migrations
  const hashPasswordSync = modules.hashPasswordSync
  const mainBytes = makePngBytes(8, 6, [200, 40, 30])
  const colorBytes = makePngBytes(6, 4, [20, 160, 60])
  let extra = {}

  if (name === 'empty-dir') {
    runMigrations(database)
  } else if (name === 'legacy-012-default') {
    await runMigrationsUpTo(database, modules.migrationSteps, 13)
    // 012 自带默认 admin/123456（must_change_password = 1）已由 up() 写入
    seedBusinessRows(database, null)
    extra.pre014AuthUserCount = database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count
    runMigrations(database)
  } else if (name === 'legacy-013-custom') {
    await runMigrationsUpTo(database, modules.migrationSteps, 13)
    await seedAuthCredentials(database, hashPasswordSync, 'admin', true)
    seedBusinessRows(database, FIXTURE_IDS.mainImageFile)
    await writeFixtureImages(join(userData, 'goods-images'), mainBytes, colorBytes)
    runMigrations(database)
  } else if (name === 'app-lock-enabled' || name === 'app-lock-disabled') {
    runMigrations(database)
    await seedAuthCredentials(database, hashPasswordSync)
    database.prepare(`
      INSERT INTO app_settings (section, "key", value, updated_at) VALUES ('auth', 'loginEnabled', ?, ?)
    `).run(name === 'app-lock-enabled' ? 'true' : 'false', FIXED_TIMESTAMP)
    seedBusinessRows(database, FIXTURE_IDS.mainImageFile)
    await writeFixtureImages(join(userData, 'goods-images'), mainBytes, colorBytes)
  } else if (name === 'legacy-image-dir') {
    runMigrations(database)
    seedBusinessRows(database, FIXTURE_IDS.mainImageFile)
    await writeFixtureImages(join(userData, 'product-images'), mainBytes, colorBytes)
  } else if (name === 'remote-selected') {
    runMigrations(database)
    seedBusinessRows(database, FIXTURE_IDS.mainImageFile)
    await writeFixtureImages(join(userData, 'goods-images'), mainBytes, colorBytes)
    setMetadata(database, 'active_data_source', 'remote')
    const upsert = database.prepare(`
      INSERT INTO app_settings (section, "key", value, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(section, "key") DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `)
    upsert.run('remote', 'serviceUrl', JSON.stringify('https://ims-fixture.example.com'), FIXED_TIMESTAMP)
    upsert.run('remote', 'username', JSON.stringify('fixture-user'), FIXED_TIMESTAMP)
  } else if (name === 'unfinished-migration') {
    runMigrations(database)
    seedBusinessRows(database, FIXTURE_IDS.mainImageFile)
    await writeFixtureImages(join(userData, 'goods-images'), mainBytes, colorBytes)
    setMetadata(database, 'migration_source_instance_id', FIXTURE_IDS.sourceInstanceId)
    const listGoods = modules.listGoods
    const goods = listGoods(database)
    const stagingDir = join(userData, 'migration-staging', FIXTURE_IDS.snapshotId)
    const { manifest } = modules.buildLocalMigrationSnapshotSync({
      goods,
      sourceInstanceId: FIXTURE_IDS.sourceInstanceId,
      stagingDir,
      snapshotId: FIXTURE_IDS.snapshotId,
      readImageSync: readGoodsImagesSyncFs(userData)
    })
    modules.writeSnapshotProgressSync(stagingDir, new Set([manifest.images[0].id]))
    setMetadata(database, 'first_migration_pointer', JSON.stringify({
      version: 1,
      snapshotId: FIXTURE_IDS.snapshotId,
      sourceInstanceId: FIXTURE_IDS.sourceInstanceId,
      batchId: FIXTURE_IDS.batchId
    }))
    extra.stagingDir = stagingDir
  } else {
    database.close()
    throw new Error(`Unknown baseline fixture: ${name}`)
  }

  database.prepare(`
    INSERT INTO app_metadata (key, value) VALUES ('last_opened_at', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(FIXED_TIMESTAMP)

  const summary = await computeFixtureSummary(name, database, userData)
  return { name, userData, dbPath, database, summary, mainBytes, colorBytes, pre014AuthUserCount: extra.pre014AuthUserCount }
}


export async function computeFixtureSummary(name, database, userData) {
  const goodsCount = database.prepare('SELECT COUNT(*) AS count FROM goods').get().count
  const colorCount = database.prepare('SELECT COUNT(*) AS count FROM goods_colors').get().count
  const totalStock = database.prepare('SELECT COALESCE(SUM(stock), 0) AS stock FROM goods_colors').get().stock
  const valuation = database.prepare('SELECT unit_price_cents, stock FROM goods_colors')
  valuation.setReadBigInts(true)
  let valueCents = 0n
  for (const row of valuation.iterate()) valueCents += row.unit_price_cents * row.stock

  const goodsRows = database.prepare('SELECT id, article_number, unit_price_cents, carton_size, volume, capacity FROM goods ORDER BY id').all()
  const colorRows = database.prepare('SELECT id, goods_id, code, stock, unit_price_cents FROM goods_colors ORDER BY id').all()
  const schemaVersion = database.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get().version
  const authColumns = database.prepare('PRAGMA table_info(auth_user)').all().map((row) => row.name)
  const account = database.prepare('SELECT * FROM auth_user WHERE id = 1').get()
  const loginEnabledRow = database.prepare(`SELECT value FROM app_settings WHERE section = 'auth' AND "key" = 'loginEnabled'`).get()
  const activeSourceRow = database.prepare('SELECT value FROM app_metadata WHERE key = ?').get('active_data_source')
  const remoteRows = database.prepare(`SELECT "key", value FROM app_settings WHERE section = 'remote' ORDER BY "key"`).all()
  const remote = {}
  for (const row of remoteRows) remote[row.key] = JSON.parse(row.value)
  const pointerRow = database.prepare('SELECT value FROM app_metadata WHERE key = ?').get('first_migration_pointer')
  const sourceInstanceRow = database.prepare('SELECT value FROM app_metadata WHERE key = ?').get('migration_source_instance_id')
  const pointer = pointerRow ? JSON.parse(pointerRow.value) : null
  const stagingDir = pointer ? join(userData, 'migration-staging', pointer.snapshotId) : null

  let migrationManifest = null
  let uploadedProgressCount = 0
  if (stagingDir && existsSync(join(stagingDir, 'manifest.json'))) {
    migrationManifest = JSON.parse(await readFile(join(stagingDir, 'manifest.json'), 'utf8'))
    if (existsSync(join(stagingDir, 'progress.json'))) {
      uploadedProgressCount = JSON.parse(await readFile(join(stagingDir, 'progress.json'), 'utf8')).uploadedImageIds.length
    }
  }

  return {
    schemaVersion,
    business: {
      goodsCount,
      colorCount,
      totalStock: Number(totalStock),
      totalValueCents: valueCents.toString(),
      goods: goodsRows.map((row) => ({ ...row })),
      colors: colorRows.map((row) => ({ ...row }))
    },
    images: await collectImageDigests(userData),
    goodsImagesDirExists: existsSync(join(userData, 'goods-images')),
    legacyImagesDirExists: existsSync(join(userData, 'product-images')),
    auth: {
      hasMustChangeColumn: authColumns.includes('must_change_password'),
      accountCount: database.prepare('SELECT COUNT(*) AS count FROM auth_user').get().count,
      username: account?.username ?? null,
      passwordVersion: account?.password_version ?? null,
      hashFormat: account ? account.password_hash.split('$').slice(0, 4).join('$') : null,
      loginEnabled: loginEnabledRow ? JSON.parse(loginEnabledRow.value) : false
    },
    activeDataSource: activeSourceRow?.value ?? null,
    remote,
    migration: {
      sourceInstanceId: sourceInstanceRow?.value ?? null,
      pointer,
      manifest: migrationManifest ? {
        goodsCount: migrationManifest.goodsCount,
        colorCount: migrationManifest.colorCount,
        imageCount: migrationManifest.imageCount,
        chunks: migrationManifest.chunks.length,
        sourceSchemaVersion: migrationManifest.sourceSchemaVersion
      } : null,
      uploadedProgressCount
    }
  }
}

export async function loadFixtureModules(load) {
  const { runMigrations } = await import('@ims/local-service/migrations')
  const migrationSteps = {}
  for (let index = 0; index < MIGRATION_FILES.length; index += 1) {
    migrationSteps[index + 1] = await import('@ims/local-service/migrations/' + `${MIGRATION_FILES[index]}`)
  }
  const { hashPasswordSync } = await load('/src/main/password.ts')
  const { listGoods } = await load('/tests/helpers/in-process-local.ts')
  const { buildLocalMigrationSnapshotSync, writeSnapshotProgressSync } = await import('@ims/local-service/migration/snapshot')
  return {
    migrations: { runMigrations },
    migrationSteps,
    hashPasswordSync,
    listGoods,
    buildLocalMigrationSnapshotSync,
    writeSnapshotProgressSync
  }
}
