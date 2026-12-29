import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, statSync } from 'node:fs'

export const LEGACY_MAX_SUPPORTED_SCHEMA_VERSION = 14
export const ACTIVE_DATA_SOURCE_METADATA_KEY = 'active_data_source'

export interface LegacyAuthUserRecord {
  readonly username: string
  readonly passwordHash: string
  readonly passwordVersion: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface LegacySettingsRow {
  readonly section: string
  readonly key: string
  readonly value: string
  readonly updatedAt: string
}

export interface LegacyAppConfigBundle {
  readonly sourceSchemaVersion: number
  readonly authUser: LegacyAuthUserRecord | null
  readonly loginEnabled: boolean
  /** 除 auth.loginEnabled 外的全部应用设置行（含 update.*、remote.* 与未知兼容行） */
  readonly settingsRows: readonly LegacySettingsRow[]
  readonly activeSource: string | null
  readonly sourceFingerprint: string
}

export type LegacyReadResult =
  | { readonly ok: true; readonly bundle: LegacyAppConfigBundle }
  | { readonly ok: false; readonly reason: string }

interface RawAuthRow {
  id: number
  username: string
  password_hash: string
  password_version: number
  must_change_password?: number
  created_at: string
  updated_at: string
}

function parseStoredBoolean(value: string | undefined, label: string): { ok: true; value: boolean | undefined } | { ok: false; reason: string } {
  if (value === undefined) return { ok: true, value: undefined }
  try {
    const parsed: unknown = JSON.parse(value)
    if (typeof parsed === 'boolean') return { ok: true, value: parsed }
  } catch { /* handled below */ }
  return { ok: false, reason: `旧库中的 ${label} 取值损坏，无法确认应用锁设置` }
}

export function computeConfigFingerprint(input: Omit<LegacyAppConfigBundle, 'sourceFingerprint'>): string {
  const canonical = JSON.stringify({
    sourceSchemaVersion: input.sourceSchemaVersion,
    authUser: input.authUser
      ? {
          username: input.authUser.username,
          passwordHash: input.authUser.passwordHash,
          passwordVersion: input.authUser.passwordVersion
        }
      : null,
    loginEnabled: input.loginEnabled,
    settingsRows: [...input.settingsRows].sort((a, b) => `${a.section}.${a.key}`.localeCompare(`${b.section}.${b.key}`)),
    activeSource: input.activeSource
  })
  return createHash('sha256').update(canonical).digest('hex')
}

function validateAuthRow(row: RawAuthRow): string | null {
  if (typeof row.username !== 'string' || row.username.trim().length === 0 || row.username.length > 64 || /[\u0000-\u001f\u007f]/.test(row.username)) {
    return '旧库凭据用户名无效，无法确认应用锁'
  }
  if (typeof row.password_hash !== 'string' || !row.password_hash.startsWith('scrypt$v=1$')) {
    return '旧库密码哈希格式无法识别，已保持锁定'
  }
  if (!Number.isSafeInteger(row.password_version) || row.password_version < 1) {
    return '旧库密码版本号无效，已保持锁定'
  }
  return null
}

/**
 * 只读检查旧业务库中的应用配置（§5.1 第 2–3 条）。
 * - 使用 SQLite readOnly 连接与单只读事务读取一致性快照，正确处理 WAL，不复制主库文件。
 * - 绝不执行任何业务迁移、绝不写入或删除业务库中的任何表。
 * - 未知版本、认证数据矛盾或读取失败一律返回 ok:false（调用方保持锁定），绝不当作全新安装。
 */
export function readLegacyAppConfig(legacyDbPath: string): LegacyReadResult {
  if (!existsSync(legacyDbPath) || statSync(legacyDbPath).size === 0) {
    return { ok: false, reason: '旧数据库文件不存在或为空' }
  }

  let database: DatabaseSync | null = null
  try {
    database = new DatabaseSync(legacyDbPath, { readOnly: true })
    database.exec('BEGIN')
    try {
      const hasTable = (name: string) => Boolean(
        database!.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name)
      )
      if (!hasTable('schema_migrations')) {
        database.exec('ROLLBACK')
        return { ok: false, reason: '旧库缺少 schema_migrations 表，无法确认版本与应用锁状态' }
      }

      const versionRow = database.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get() as { version: number }
      const version = versionRow.version
      if (!Number.isSafeInteger(version) || version > LEGACY_MAX_SUPPORTED_SCHEMA_VERSION) {
        database.exec('ROLLBACK')
        return { ok: false, reason: `旧库结构版本（v${version}）高于当前支持版本（v${LEGACY_MAX_SUPPORTED_SCHEMA_VERSION}），无法确认应用锁` }
      }

      const settingsRows: LegacySettingsRow[] = []
      let storedLoginEnabledRaw: string | undefined
      if (hasTable('app_settings')) {
        const rows = database
          .prepare('SELECT section, "key" AS key, value, updated_at FROM app_settings ORDER BY section, "key"')
          .all() as Array<{ section: string; key: string; value: string; updated_at: string }>
        for (const row of rows) {
          if (row.section === 'auth' && row.key === 'loginEnabled') {
            storedLoginEnabledRaw = row.value
            continue
          }
          settingsRows.push({ section: row.section, key: row.key, value: row.value, updatedAt: row.updated_at })
        }
      }
      const loginEnabledParsed = parseStoredBoolean(storedLoginEnabledRaw, 'auth.loginEnabled')
      if (!loginEnabledParsed.ok) {
        database.exec('ROLLBACK')
        return { ok: false, reason: loginEnabledParsed.reason }
      }
      const storedLoginEnabled = loginEnabledParsed.value

      let activeSource: string | null = null
      if (hasTable('app_metadata')) {
        const row = database
          .prepare('SELECT value FROM app_metadata WHERE key = ?')
          .get(ACTIVE_DATA_SOURCE_METADATA_KEY) as { value: string } | undefined
        activeSource = row?.value ?? null
      }

      let authUser: LegacyAuthUserRecord | null = null
      let loginEnabled = false

      if (version < 12 && !hasTable('auth_user')) {
        // 012 之前的已知版本：尚无应用锁模型，保持免登录（仍可能保存了 active_data_source 与基础设置）
        if (storedLoginEnabled === true) {
          database.exec('ROLLBACK')
          return { ok: false, reason: '012 之前的旧库出现了无法解释的登录开关记录，已保持锁定' }
        }
      } else {
        if (!hasTable('auth_user')) {
          if (storedLoginEnabled === true) {
            database.exec('ROLLBACK')
            return { ok: false, reason: '旧库标记为已开启登录保护，但 auth_user 表缺失' }
          }
          database.exec('ROLLBACK')
          return { ok: true, bundle: finalizeBundle(version, null, false, settingsRows, activeSource) }
        }

        const columns = (database.prepare('PRAGMA table_info(auth_user)').all() as Array<{ name: string }>).map((c) => c.name)
        const hasMustChange = columns.includes('must_change_password')
        if (version >= 14 && hasMustChange) {
          database.exec('ROLLBACK')
          return { ok: false, reason: '014 版本记录的 auth_user 仍含旧强制改密字段，schema 记录不一致' }
        }

        const selectColumns = hasMustChange
          ? 'id, username, password_hash, password_version, must_change_password, created_at, updated_at'
          : 'id, username, password_hash, password_version, created_at, updated_at'
        const row = database.prepare(`SELECT ${selectColumns} FROM auth_user WHERE id = 1`).get() as RawAuthRow | undefined

        if (hasMustChange) {
          // 012–013：区分未个性化初始种子账户（must_change_password=1）与用户真正设置过的凭据（0）
          if (!row) {
            if (storedLoginEnabled === true) {
              database.exec('ROLLBACK')
              return { ok: false, reason: '012–013 旧库开启登录但凭据行缺失' }
            }
          } else if (row.must_change_password === 1) {
            if (storedLoginEnabled === true) {
              database.exec('ROLLBACK')
              return { ok: false, reason: '012–013 旧库未设置凭据却开启登录标记' }
            }
            authUser = null
            loginEnabled = false // 初始种子账户绝不识别为锁凭据
          } else if (row.must_change_password === 0) {
            const invalid = validateAuthRow(row)
            if (invalid) {
              database.exec('ROLLBACK')
              return { ok: false, reason: invalid }
            }
            authUser = {
              username: row.username,
              passwordHash: row.password_hash,
              passwordVersion: row.password_version,
              createdAt: row.created_at,
              updatedAt: row.updated_at
            }
            loginEnabled = storedLoginEnabled ?? true // 与 014 规则一致：已自定义凭据默认开启锁，显式存储值优先
          } else {
            database.exec('ROLLBACK')
            return { ok: false, reason: '旧库 must_change_password 标志无效' }
          }
        } else {
          // 014+：凭据行 + 可选登录开关
          if (row) {
            const invalid = validateAuthRow(row)
            if (invalid) {
              database.exec('ROLLBACK')
              return { ok: false, reason: invalid }
            }
            authUser = {
              username: row.username,
              passwordHash: row.password_hash,
              passwordVersion: row.password_version,
              createdAt: row.created_at,
              updatedAt: row.updated_at
            }
            loginEnabled = storedLoginEnabled ?? false
          } else {
            if (storedLoginEnabled === true) {
              database.exec('ROLLBACK')
              return { ok: false, reason: '旧库标记已开启登录保护但凭据缺失（认证数据矛盾）' }
            }
            authUser = null
            loginEnabled = false
          }
        }
      }

      database.exec('COMMIT')
      return { ok: true, bundle: finalizeBundle(version, authUser, loginEnabled, settingsRows, activeSource) }
    } catch (error) {
      try { database.exec('ROLLBACK') } catch { /* transaction already closed */ }
      throw error
    }
  } catch (error) {
    return { ok: false, reason: `读取旧库配置失败：${error instanceof Error ? error.message : String(error)}` }
  } finally {
    try { database?.close() } catch { /* already closed */ }
  }
}

function finalizeBundle(
  sourceSchemaVersion: number,
  authUser: LegacyAuthUserRecord | null,
  loginEnabled: boolean,
  settingsRows: readonly LegacySettingsRow[],
  activeSource: string | null
): LegacyAppConfigBundle {
  const base = { sourceSchemaVersion, authUser, loginEnabled, settingsRows, activeSource }
  return { ...base, sourceFingerprint: computeConfigFingerprint(base) }
}
