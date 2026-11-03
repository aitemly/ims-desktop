import type { ApiResult } from './api'
import type { AuthState } from './auth'

export const SETTINGS_CHANNELS = {
  get: 'settings:get',
  update: 'settings:update',
  changed: 'settings:changed'
} as const

export interface AuthSettings {
  /** 有效值（存储值 AND credentialConfigured） */
  readonly loginEnabled: boolean
  readonly username: string | null
  readonly credentialConfigured: boolean
}

export interface AppSettings {
  readonly auth: AuthSettings
  // 未来新增：readonly ui: UiSettings; ...
}

/** 可经 PATCH 写入的字段集合；派生字段刻意不在此类型中 */
export interface WritableSettings {
  auth: { loginEnabled: boolean }
}
export type SettingsPatch = { [K in keyof WritableSettings]?: Partial<WritableSettings[K]> }

/** 任何写操作后的统一返回：新快照 + 新认证状态，前端一次替换即可 */
export interface SettingsMutation {
  readonly settings: AppSettings
  readonly auth: AuthState
}

export interface SettingsBridge {
  get(): Promise<ApiResult<AppSettings>>
  update(patch: SettingsPatch): Promise<ApiResult<SettingsMutation>>
  onChanged(listener: (settings: AppSettings) => void): () => void
}
