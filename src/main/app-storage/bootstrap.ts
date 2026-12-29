import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DataSourcePersistence } from '../data-source/manager'
import type { DataSource } from '../../shared/data-source'
import { ACTIVE_DATA_SOURCE_METADATA_KEY, computeConfigFingerprint, readLegacyAppConfig, type LegacyAppConfigBundle } from './compat-reader'
import { openApplicationDatabase, setDefaultApplicationDatabase } from './connection'
import { APP_STORAGE_DB_FILE, APP_STORAGE_MARKER_FILE, APP_STORAGE_META_KEYS, getAppStorageMeta, runAppStorageSchemaMigrations } from './schema'

export type AppStorageStatus =
  | 'fresh'
  | 'migrated-legacy'
  | 'already-migrated'
  | 'recovered-interrupted'
  | 'locked-recovery-required'

export interface AppStorageHandle {
  readonly database: DatabaseSync
  readonly filePath: string
  readonly status: AppStorageStatus
  readonly lockRecoveryMessage: string | null
  readonly dataSourcePersistence: DataSourcePersistence
  close(): void
}

interface AppStorageMarker {
  readonly version: 1
  readonly storeInstanceId: string
  readonly sourceFingerprint: string
  readonly sourceSchemaVersion: number
  readonly completedAt: string
}

export interface BootstrapAppStorageOptions {
  readonly userDataDir: string
  readonly setAsDefault?: boolean
}


function closeQuietly(database: DatabaseSync): void {
  try { database.close() } catch { /* 已关闭 */ }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function atomicWriteJson(filePath: string, value: unknown): void {
  const temporary = `${filePath}.tmp-${process.pid}-${randomUUID()}`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  const fd = openSync(temporary, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(temporary, filePath)
}

function readMarker(markerPath: string): AppStorageMarker | null | 'invalid' {
  if (!existsSync(markerPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(markerPath, 'utf8')) as Partial<AppStorageMarker>
    if (parsed?.version !== 1 || typeof parsed.storeInstanceId !== 'string' || !UUID_PATTERN.test(parsed.storeInstanceId) ||
      typeof parsed.sourceFingerprint !== 'string' || typeof parsed.sourceSchemaVersion !== 'number') {
      return 'invalid'
    }
    return {
      version: 1,
      storeInstanceId: parsed.storeInstanceId,
      sourceFingerprint: parsed.sourceFingerprint,
      sourceSchemaVersion: parsed.sourceSchemaVersion,
      completedAt: typeof parsed.completedAt === 'string' ? parsed.completedAt : ''
    }
  } catch {
    return 'invalid'
  }
}

function writeMarker(markerPath: string, meta: { storeInstanceId: string; sourceFingerprint: string; sourceSchemaVersion: number }): void {
  atomicWriteJson(markerPath, {
    version: 1,
    storeInstanceId: meta.storeInstanceId,
    sourceFingerprint: meta.sourceFingerprint,
    sourceSchemaVersion: meta.sourceSchemaVersion,
    completedAt: new Date().toISOString()
  } satisfies AppStorageMarker)
}

function runQuickCheck(database: DatabaseSync): boolean {
  const row = database.prepare('PRAGMA quick_check').get() as { quick_check?: string } | Record<string, unknown>
  return Object.values(row).some((value) => value === 'ok')
}

/**
 * 校验磁盘上的 ims-app.db 确实是对应完成迁移的那个库（store_instance_id 匹配且完整性正常）。
 * 返回新打开的 DatabaseSync（调用方拥有并关闭）或抛出异常。
 */
function openVerifiedDatabase(dbPath: string, expectedInstanceId: string, expectedFingerprint?: string): DatabaseSync {
  const database = openApplicationDatabase(dbPath, { initializeSchema: false })
  try {
    database.exec('PRAGMA busy_timeout = 5000')
    if (!runQuickCheck(database)) throw new Error('应用配置库完整性检查未通过')
    runAppStorageSchemaMigrations(database) // 已存在的表为 no-op；校验版本未超出支持范围
    const instanceId = getAppStorageMeta(database, APP_STORAGE_META_KEYS.storeInstanceId)
    const completed = getAppStorageMeta(database, APP_STORAGE_META_KEYS.migrationCompleted)
    const fingerprint = getAppStorageMeta(database, APP_STORAGE_META_KEYS.sourceFingerprint)
    if (instanceId !== expectedInstanceId || completed !== '1') {
      throw new Error('应用配置库实例标识与完成记录不一致')
    }
    if (expectedFingerprint !== undefined && fingerprint !== expectedFingerprint) {
      throw new Error('应用配置库迁移指纹与完成记录不一致')
    }
    database.prepare('SELECT id FROM auth_user').all()
    database.prepare('SELECT section, "key" FROM app_settings LIMIT 5').all()
    return database
  } catch (error) {
    try { database.close() } catch { /* ignore */ }
    throw error
  }
}

/** 通过内存数据库提供锁定期间的只读占位句柄；绝不落盘、绝不改写旧业务库。 */
function createLockedFallback(userDataDir: string, filePath: string, status: AppStorageStatus, lockRecoveryMessage: string): AppStorageHandle {
  const memory = openApplicationDatabase(':memory:')
  return {
    database: memory,
    filePath,
    status,
    lockRecoveryMessage,
    dataSourcePersistence: {
      loadActive: () => null,
      saveActive: () => { /* 锁定恢复状态下不允许持久化改源 */ }
    },
    close: () => closeQuietly(memory)
  }
}

function buildBundleDatabase(stagingPath: string, bundle: Omit<LegacyAppConfigBundle, 'sourceFingerprint'> & { sourceFingerprint: string }, storeInstanceId: string): DatabaseSync {
  if (existsSync(stagingPath)) rmSync(stagingPath)
  const database = openApplicationDatabase(stagingPath)
  try {
    const now = new Date().toISOString()
    database.exec('BEGIN IMMEDIATE')
    try {
      if (bundle.authUser) {
        database.prepare(`
          INSERT INTO auth_user (id, username, password_hash, password_version, created_at, updated_at)
          VALUES (1, ?, ?, ?, ?, ?)
        `).run(bundle.authUser.username, bundle.authUser.passwordHash, bundle.authUser.passwordVersion, bundle.authUser.createdAt, bundle.authUser.updatedAt)
      }
      const insertSetting = database.prepare(`
        INSERT INTO app_settings (section, "key", value, updated_at) VALUES (?, ?, ?, ?)
      `)
      for (const row of bundle.settingsRows) insertSetting.run(row.section, row.key, row.value, row.updatedAt || now)
      if (bundle.loginEnabled) {
        insertSetting.run('auth', 'loginEnabled', 'true', now)
      }
      if (bundle.activeSource !== null) {
        database.prepare('INSERT INTO app_metadata (key, value) VALUES (?, ?)').run(ACTIVE_DATA_SOURCE_METADATA_KEY, bundle.activeSource)
      }
      const insertMeta = database.prepare('INSERT INTO app_storage_meta (key, value) VALUES (?, ?)')
      insertMeta.run(APP_STORAGE_META_KEYS.storeInstanceId, storeInstanceId)
      insertMeta.run(APP_STORAGE_META_KEYS.migrationCompleted, '1')
      insertMeta.run(APP_STORAGE_META_KEYS.sourceFingerprint, bundle.sourceFingerprint)
      insertMeta.run(APP_STORAGE_META_KEYS.sourceSchemaVersion, String(bundle.sourceSchemaVersion))
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
    database.close()
    // 提交后重新打开磁盘文件校验，返回给调用方作为已验证的新权威句柄
    return openVerifiedDatabase(stagingPath, storeInstanceId, bundle.sourceFingerprint)
  } catch (error) {
    try { database.close() } catch { /* ignore */ }
    throw error
  }
}

function verifyBundleMatches(bundle: Omit<LegacyAppConfigBundle, 'sourceFingerprint'>, database: DatabaseSync): void {
  const account = database.prepare('SELECT username, password_hash, password_version FROM auth_user WHERE id = 1').get() as { username: string; password_hash: string; password_version: number } | undefined
  if (bundle.authUser === null && account) throw new Error('重开校验失败：凭据不应存在')
  if (bundle.authUser !== null && (!account || account.username !== bundle.authUser.username ||
    account.password_hash !== bundle.authUser.passwordHash || account.password_version !== bundle.authUser.passwordVersion)) {
    throw new Error('重开校验失败：凭据或密码版本与导入快照不一致')
  }
  const settingsRow = database.prepare(`SELECT value FROM app_settings WHERE section = 'auth' AND "key" = 'loginEnabled'`).get() as { value: string } | undefined
  const effectiveLogin = settingsRow ? JSON.parse(settingsRow.value) === true : false
  if (effectiveLogin !== bundle.loginEnabled) throw new Error('重开校验失败：登录开关不一致')
  const sourceRow = database.prepare('SELECT value FROM app_metadata WHERE key = ?').get(ACTIVE_DATA_SOURCE_METADATA_KEY) as { value: string } | undefined
  if ((sourceRow?.value ?? null) !== bundle.activeSource) throw new Error('重开校验失败：已选数据源不一致')
}

export function createMetadataDataSourcePersistence(database: DatabaseSync): DataSourcePersistence {
  return {
    loadActive: () => {
      const row = database.prepare('SELECT value FROM app_metadata WHERE key = ?').get(ACTIVE_DATA_SOURCE_METADATA_KEY) as { value: string } | undefined
      return row?.value ?? null
    },
    saveActive: (source: DataSource) => {
      database.prepare(`
        INSERT INTO app_metadata (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(ACTIVE_DATA_SOURCE_METADATA_KEY, source)
    }
  }
}

/**
 * 在窗口创建和业务服务装配前识别并初始化应用存储（§5.1 顺序）。
 * 应用存储完成后，旧业务库中的 auth_user / app_settings / active_data_source 不再是权威来源。
 */
export function bootstrapApplicationStorage(options: BootstrapAppStorageOptions): AppStorageHandle {
  const { userDataDir, setAsDefault = true } = options
  mkdirSync(userDataDir, { recursive: true })
  const dbPath = join(userDataDir, APP_STORAGE_DB_FILE)
  const markerPath = join(userDataDir, APP_STORAGE_MARKER_FILE)
  const legacyPath = join(userDataDir, 'ims-local.db')

  // 清理上次崩溃遗留的非权威构建暂存文件（不触碰 ims-app.db 本体）
  for (const entry of readdirSync(userDataDir)) {
    if (entry.startsWith(`${APP_STORAGE_DB_FILE}.building-`)) {
      try { rmSync(join(userDataDir, entry), { force: true }) } catch { /* ignore */ }
    }
  }

  const marker = readMarker(markerPath)
  if (marker === 'invalid') {
    return createLockedFallback(userDataDir, dbPath, 'locked-recovery-required',
      '应用配置完成标记损坏，为安全起见已保持应用锁定。请检查或恢复 ims-app.migration.json 与 ims-app.db 后重启。')
  }

  if (marker) {
    if (!existsSync(dbPath)) {
      return createLockedFallback(userDataDir, dbPath, 'locked-recovery-required',
        '应用配置库 ims-app.db 在升级完成后丢失，为防止回退到旧凭据或绕过应用锁，已保持锁定。请恢复该文件后重启。')
    }
    try {
      const database = openVerifiedDatabase(dbPath, marker.storeInstanceId, marker.sourceFingerprint)
      if (setAsDefault) setDefaultApplicationDatabase(database, dbPath)
      return {
        database,
        filePath: dbPath,
        status: 'already-migrated',
        lockRecoveryMessage: null,
        dataSourcePersistence: createMetadataDataSourcePersistence(database),
        close: () => closeQuietly(database)
      }
    } catch {
      return createLockedFallback(userDataDir, dbPath, 'locked-recovery-required',
        '应用配置库 ims-app.db 已被替换或内容损坏，与升级完成记录不一致，已保持锁定。请从备份恢复该库后重启。')
    }
  }

  // 无独立标记：检查是否存在上次提交前中断留下的未完成 ims-app.db
  if (existsSync(dbPath)) {
    let completedMeta: { instanceId: string; fingerprint: string; schemaVersion: number } | null = null
    let probe: DatabaseSync | null = null
    try {
      probe = openApplicationDatabase(dbPath, { initializeSchema: false })
      const instanceId = getAppStorageMeta(probe, APP_STORAGE_META_KEYS.storeInstanceId)
      const completed = getAppStorageMeta(probe, APP_STORAGE_META_KEYS.migrationCompleted)
      const fingerprint = getAppStorageMeta(probe, APP_STORAGE_META_KEYS.sourceFingerprint)
      const schemaVersion = Number(getAppStorageMeta(probe, APP_STORAGE_META_KEYS.sourceSchemaVersion) ?? '0')
      if (instanceId && UUID_PATTERN.test(instanceId) && completed === '1' && fingerprint) {
        completedMeta = { instanceId, fingerprint, schemaVersion }
      }
      probe.close()
    } catch {
      try { probe?.close() } catch { /* ignore */ }
    }

    if (!completedMeta) {
      // 从未提交完成的非权威半成品：仅当不存在独立完成标记时安全清除，然后按旧库或全新安装重建
      rmSync(dbPath, { force: true })
      for (const suffix of ['-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
    } else {
      // DB 事务已提交完成、仅独立标记文件尚未写入（中断窗口 B）：重开校验并补写独立标记，绝不覆盖新设置
      try {
        const database = openVerifiedDatabase(dbPath, completedMeta.instanceId, completedMeta.fingerprint)
        writeMarker(markerPath, { storeInstanceId: completedMeta.instanceId, sourceFingerprint: completedMeta.fingerprint, sourceSchemaVersion: completedMeta.schemaVersion })
        if (setAsDefault) setDefaultApplicationDatabase(database, dbPath)
        return {
          database,
          filePath: dbPath,
          status: 'recovered-interrupted',
          lockRecoveryMessage: null,
          dataSourcePersistence: createMetadataDataSourcePersistence(database),
          close: () => closeQuietly(database)
        }
      } catch {
        return createLockedFallback(userDataDir, dbPath, 'locked-recovery-required',
          '应用配置库在中断恢复校验时损坏，已保持锁定，请恢复后重试。')
      }
    }
  }

  const hasLegacyDb = existsSync(legacyPath) && statSync(legacyPath).size > 0
  let bundle: Omit<LegacyAppConfigBundle, 'sourceFingerprint'> & { sourceFingerprint: string }
  let status: AppStorageStatus

  if (hasLegacyDb) {
    const legacy = readLegacyAppConfig(legacyPath)
    if (!legacy.ok) {
      // 旧库无法确认时不写新库、不写标记，保持内存级锁定；原始业务库原封不动，修复后重启可正常迁移
      return createLockedFallback(userDataDir, dbPath, 'locked-recovery-required',
        `${legacy.reason}。为防止误关应用锁或覆盖旧凭据，已保持锁定；原始 ims-local.db 未被修改，请从备份恢复或修复后重启。`)
    }
    bundle = legacy.bundle
    status = 'migrated-legacy'
  } else {
    const freshBase = { sourceSchemaVersion: 0, authUser: null, loginEnabled: false, settingsRows: [], activeSource: null }
    // 复用 compat 模块的计算口径：直接走 readLegacy 空对象等价哈希函数
    bundle = { ...freshBase, sourceFingerprint: fingerprintOfFresh(freshBase) }
    status = 'fresh'
  }

  const storeInstanceId = randomUUID()
  const stagingPath = join(userDataDir, `${APP_STORAGE_DB_FILE}.building-${process.pid}-${randomUUID()}`)
  let reopened: DatabaseSync | null = null
  try {
    reopened = buildBundleDatabase(stagingPath, bundle, storeInstanceId)
    verifyBundleMatches(bundle, reopened)
    reopened.close()
    renameSync(stagingPath, dbPath) // 目标尚不存在，原子落位

    const verified = openVerifiedDatabase(dbPath, storeInstanceId, bundle.sourceFingerprint)
    verifyBundleMatches(bundle, verified)
    writeMarker(markerPath, { storeInstanceId, sourceFingerprint: bundle.sourceFingerprint, sourceSchemaVersion: bundle.sourceSchemaVersion })
    if (setAsDefault) setDefaultApplicationDatabase(verified, dbPath)
    return {
      database: verified,
      filePath: dbPath,
      status,
      lockRecoveryMessage: null,
      dataSourcePersistence: createMetadataDataSourcePersistence(verified),
      close: () => closeQuietly(verified)
    }
  } catch (error) {
    try { reopened?.close() } catch { /* ignore */ }
    rmSync(stagingPath, { force: true })
    return createLockedFallback(userDataDir, dbPath, 'locked-recovery-required',
      `应用配置初始化失败（${error instanceof Error ? error.message : String(error)}），已保持锁定；原始配置库未受影响，请重试或恢复。`)
  }
}

function fingerprintOfFresh(input: Omit<LegacyAppConfigBundle, 'sourceFingerprint'>): string {
  return computeConfigFingerprint(input)
}
