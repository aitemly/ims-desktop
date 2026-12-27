import type { DatabaseSync } from 'node:sqlite'
import type { AppSettings } from '../../shared/settings'

export type FieldKind = 'boolean' | 'integer' | 'string' | 'enum' | 'string-array'

export interface SettingsReadContext {
  database: DatabaseSync
  /** 由调用方注入，registry 不直接依赖 auth 表结构 */
  account: { username: string } | undefined
}

export interface StoredField<T> {
  source: 'stored'
  kind: FieldKind
  defaultValue: T
  /** false = 只读，PATCH 返回 READ_ONLY_FIELD */
  writable: boolean
  /** secret = 永不序列化到 IPC（v1 无此类字段，为将来预留） */
  exposure: 'public' | 'secret'
  /** 返回 null 表示类型/范围非法 */
  parse(value: unknown): T | null
  serialize(value: T): string
  deserialize(raw: string): T | null
}

export interface DerivedField<T> {
  /** 从其他表/运行时投影，不落 app_settings */
  source: 'derived'
  read(context: SettingsReadContext): T
}

export type FieldDefinition<T> = StoredField<T> | DerivedField<T>

/** 编译期保证：注册表的节与字段必须和 AppSettings 完全一致（多一个少一个都编译失败） */
export type SettingsRegistry = {
  readonly [S in keyof AppSettings]: {
    readonly [F in keyof AppSettings[S]]-?: FieldDefinition<AppSettings[S][F]>
  }
}

export function booleanField(defaultValue: boolean, options: { writable?: boolean } = {}): StoredField<boolean> {
  return {
    source: 'stored',
    kind: 'boolean',
    defaultValue,
    writable: options.writable ?? true,
    exposure: 'public',
    parse: (value) => (typeof value === 'boolean' ? value : null),
    serialize: (value) => JSON.stringify(value),
    deserialize: (raw) => {
      try {
        const parsed: unknown = JSON.parse(raw)
        return typeof parsed === 'boolean' ? parsed : null
      } catch {
        return null
      }
    }
  }
}

export const SETTINGS_REGISTRY: SettingsRegistry = {
  auth: {
    loginEnabled: booleanField(false),
    username: { source: 'derived', read: ({ account }) => account?.username ?? null },
    credentialConfigured: { source: 'derived', read: ({ account }) => account !== undefined }
  },
  update: {
    autoCheck: booleanField(true)
  }
}

/** 运行时遍历用的宽类型视图（逐字段泛型在遍历时不可用） */
export const REGISTRY_ENTRIES = SETTINGS_REGISTRY as unknown as
  Record<string, Record<string, FieldDefinition<unknown>>>
