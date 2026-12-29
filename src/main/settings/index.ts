import type { DatabaseSync } from 'node:sqlite'
import { ipcMain, type WebContents } from 'electron'
import type { ApiResult } from '../../shared/api'
import { SETTINGS_CHANNELS } from '../ipc/channels'
import { type AppSettings, type SettingsMutation } from '../../shared/settings'
import { getActiveAuthService, type AuthService } from '../auth'
import { getAppDatabase } from '../app-storage/connection'
import { readSettings, writeSettings } from './store'

/**
 * 设置通道的编排层：唯一同时认识 `store` 与 `AuthService` 的地方。
 * `settings:get` / `settings:update` 不走 `protectedHandle`，预期失败以 `ApiFailure` 返回。
 */
export class SettingsService {
  constructor(
    private readonly database: DatabaseSync,
    private readonly auth: AuthService
  ) {}

  get(sender: WebContents): ApiResult<AppSettings> {
    const failure = this.auth.settingsAccessFailure(sender)
    if (failure) return failure
    return { ok: true, value: readSettings(this.database) }
  }

  update(sender: WebContents, patch: unknown): ApiResult<SettingsMutation> {
    const failure = this.auth.settingsAccessFailure(sender)
    if (failure) return failure

    const authPatch = typeof patch === 'object' && patch !== null && !Array.isArray(patch)
      ? (patch as Record<string, unknown>).auth
      : undefined
    const disablesLogin = typeof authPatch === 'object' && authPatch !== null && !Array.isArray(authPatch) &&
      (authPatch as Record<string, unknown>).loginEnabled === false
    if (disablesLogin && this.auth.isLoginEnabled()) {
      return {
        ok: false,
        error: { code: 'INVALID_INPUT', message: '请输入当前密码', path: 'auth.loginEnabled' }
      }
    }

    const result = writeSettings(this.database, patch, new Date().toISOString())
    if (!result.ok) return result

    // 开关副作用：开启时为当前窗口建立会话，关闭时清空全部会话
    if (result.changedKeys.includes('auth.loginEnabled')) {
      this.auth.applyLoginEnabled(result.settings.auth.loginEnabled, sender)
    }
    // 只有真正变化才推送；事件顺序为 settings:changed → auth:state-changed
    if (result.changedKeys.length > 0) this.auth.publishAuthAndSettings()

    return {
      ok: true,
      value: { settings: result.settings, auth: this.auth.getAuthState(sender) }
    }
  }
}

let activeService: SettingsService | null = null

export function getActiveSettingsService(): SettingsService {
  if (!activeService) throw new Error('Settings service is not initialized')
  return activeService
}

export function registerSettingsHandlers(
  service: SettingsService = new SettingsService(getAppDatabase(), getActiveAuthService())
): void {
  activeService = service
  ipcMain.handle(SETTINGS_CHANNELS.get, (event) => service.get(event.sender))
  ipcMain.handle(SETTINGS_CHANNELS.update, (event, patch: unknown) => service.update(event.sender, patch))
}
