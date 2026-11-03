import type { DatabaseSync } from 'node:sqlite'
import type { ApiFailure } from '../../shared/api'
import type { AppSettings } from '../../shared/settings'
import {
  REGISTRY_ENTRIES,
  type SettingsReadContext,
  type StoredField
} from './registry'

export type SettingsFailure = { ok: false; error: ApiFailure['error'] }
export type SettingsWriteResult = { ok: true; changedKeys: string[] } | SettingsFailure
export type SettingsSnapshotResult =
  | { ok: true; settings: AppSettings; changedKeys: string[] }
  | SettingsFailure
export type SetStoredValueResult = { ok: true; changed: boolean } | SettingsFailure

function fieldId(section: string, key: string): string {
  return `${section}.${key}`
}

function failure(code: ApiFailure['error']['code'], message: string, path?: string): SettingsFailure {
  return { ok: false, error: { code, message, ...(path ? { path } : {}) } }
}

function readStoredRows(database: DatabaseSync): Map<string, string> {
  const rows = database
    .prepare('SELECT section, "key" AS key, value FROM app_settings')
    .all() as Array<{ section: string; key: string; value: string }>
  const stored = new Map<string, string>()
  for (const row of rows) stored.set(fieldId(row.section, row.key), row.value)
  return stored
}

/** 只读取设置投影需要的账号信息，registry 的派生字段通过它拿到用户名 */
export function readAccountForSettings(database: DatabaseSync): { username: string } | undefined {
  const row = database
    .prepare('SELECT username FROM auth_user WHERE id = 1')
    .get() as { username: string } | undefined
  return row ? { username: row.username } : undefined
}

function readStoredField<T>(
  section: string,
  key: string,
  definition: StoredField<T>,
  stored: Map<string, string>
): T | undefined {
  const raw = stored.get(fieldId(section, key))
  if (raw === undefined) return undefined
  const parsed = definition.deserialize(raw)
  if (parsed === null) {
    // 库中值损坏或与注册表类型不符：按“无覆盖值”回落到默认值，不崩溃、不记录值本身
    console.warn(`Ignoring invalid stored setting ${fieldId(section, key)}`)
    return undefined
  }
  return parsed
}

/**
 * 读取完整设置快照：注册表决定输出哪些节与字段，库中的未知行被忽略（不删除，便于降级再升级）。
 * `exposure: 'secret'` 的字段永不出现。
 */
export function readSettings(database: DatabaseSync): AppSettings {
  const stored = readStoredRows(database)
  const context: SettingsReadContext = { database, account: readAccountForSettings(database) }
  const result: Record<string, Record<string, unknown>> = {}

  for (const [section, fields] of Object.entries(REGISTRY_ENTRIES)) {
    const values: Record<string, unknown> = {}
    for (const [key, definition] of Object.entries(fields)) {
      if (definition.source === 'derived') {
        values[key] = definition.read(context)
        continue
      }
      if (definition.exposure === 'secret') continue
      values[key] = readStoredField(section, key, definition, stored) ?? definition.defaultValue
    }
    result[section] = values
  }

  // auth.loginEnabled 对外是“有效值” = 存储值 AND credentialConfigured（设计 4.3）。
  // 凭据行被手工删除时降级为免登录并记警告，避免把自己锁在应用外。
  const auth = result.auth
  if (auth && auth.loginEnabled === true && auth.credentialConfigured !== true) {
    console.warn('Stored auth.loginEnabled is enabled but no credentials exist; falling back to passwordless mode')
    auth.loginEnabled = false
  }

  return result as unknown as AppSettings
}

interface PreparedField {
  section: string
  key: string
  definition: StoredField<unknown>
  value: unknown
}

type PreparedPatch = { ok: true; fields: PreparedField[] } | SettingsFailure

/** 先校验整个 patch，任一字段非法则整批不写 */
function preparePatch(database: DatabaseSync, patch: unknown): PreparedPatch {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return failure('INVALID_INPUT', '设置内容格式不正确')
  }
  const account = readAccountForSettings(database)
  const loginEnabled = readSettings(database).auth.loginEnabled
  const fields: PreparedField[] = []

  for (const [section, sectionPatch] of Object.entries(patch as Record<string, unknown>)) {
    const sectionDefinition = REGISTRY_ENTRIES[section]
    if (!sectionDefinition) return failure('UNKNOWN_SECTION', `未知的设置分区：${section}`, section)
    if (sectionPatch === null || typeof sectionPatch !== 'object' || Array.isArray(sectionPatch)) {
      return failure('INVALID_INPUT', `设置分区 ${section} 的格式不正确`, section)
    }

    for (const [key, value] of Object.entries(sectionPatch as Record<string, unknown>)) {
      const path = fieldId(section, key)
      const definition = sectionDefinition[key]
      if (!definition) return failure('UNKNOWN_FIELD', `未知的设置项：${path}`, path)
      if (definition.source !== 'stored') return failure('READ_ONLY_FIELD', `设置项 ${path} 为只读`, path)
      if (!definition.writable) return failure('READ_ONLY_FIELD', `设置项 ${path} 为只读`, path)
      const parsed = definition.parse(value)
      if (parsed === null) return failure('INVALID_INPUT', `设置项 ${path} 的取值不合法`, path)
      if (section === 'auth' && key === 'loginEnabled' && parsed === true && !account) {
        return failure('CREDENTIALS_NOT_SET', '请先设置登录用户名和密码', path)
      }
      fields.push({ section, key, definition, value: parsed })
    }
  }

  // 整个 patch 先通过字段校验，再应用登录策略，保持未知字段等错误优先级不变。
  if (!loginEnabled && fields.some(({ section, key, value }) => section === 'auth' && key === 'loginEnabled' && value === true)) {
    return failure('INVALID_INPUT', '开启密码登录前请重新设置新密码', 'auth.loginEnabled')
  }

  return { ok: true, fields }
}

/**
 * 在调用方已有的事务内应用 patch（SQLite 不支持嵌套 BEGIN）。
 * 未变化的字段不写、不进入 changedKeys。
 */
export function applySettingsPatch(
  database: DatabaseSync,
  patch: unknown,
  now: string = new Date().toISOString()
): SettingsWriteResult {
  const prepared = preparePatch(database, patch)
  if (!prepared.ok) return prepared

  const stored = readStoredRows(database)
  const changedKeys: string[] = []

  for (const { section, key, definition, value } of prepared.fields) {
    const serialized = definition.serialize(value)
    if (stored.get(fieldId(section, key)) === serialized) continue
    database
      .prepare(`
        INSERT INTO app_settings (section, "key", value, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(section, "key") DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `)
      .run(section, key, serialized, now)
    changedKeys.push(fieldId(section, key))
  }

  return { ok: true, changedKeys }
}

/** 自带事务的设置写入，供纯设置通道使用 */
export function writeSettings(
  database: DatabaseSync,
  patch: unknown,
  now: string = new Date().toISOString()
): SettingsSnapshotResult {
  database.exec('BEGIN IMMEDIATE')
  try {
    const result = applySettingsPatch(database, patch, now)
    if (!result.ok) {
      database.exec('ROLLBACK')
      return result
    }
    database.exec('COMMIT')
    return { ok: true, settings: readSettings(database), changedKeys: result.changedKeys }
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

/**
 * 单字段写入，供凭据事务内复用（例如同一次事务里开启登录）。
 * 不在已开启的事务里也安全：调用方决定事务边界。
 */
export function setStoredValue(
  database: DatabaseSync,
  section: string,
  key: string,
  value: unknown,
  now: string = new Date().toISOString()
): SetStoredValueResult {
  const path = fieldId(section, key)
  const definition = REGISTRY_ENTRIES[section]?.[key]
  if (!definition) return failure('UNKNOWN_FIELD', `未知的设置项：${path}`, path)
  if (definition.source !== 'stored') return failure('READ_ONLY_FIELD', `设置项 ${path} 为只读`, path)
  if (!definition.writable) return failure('READ_ONLY_FIELD', `设置项 ${path} 为只读`, path)
  const parsed = definition.parse(value)
  if (parsed === null) return failure('INVALID_INPUT', `设置项 ${path} 的取值不合法`, path)

  const serialized = definition.serialize(parsed)
  const current = database
    .prepare('SELECT value FROM app_settings WHERE section = ? AND "key" = ?')
    .get(section, key) as { value: string } | undefined
  if (current?.value === serialized) return { ok: true, changed: false }

  database
    .prepare(`
      INSERT INTO app_settings (section, "key", value, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(section, "key") DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `)
    .run(section, key, serialized, now)

  return { ok: true, changed: true }
}
