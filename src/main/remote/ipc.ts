import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { REMOTE_CHANNELS } from '../ipc/channels'
import { type RemoteResult } from '../../shared/remote'
import { getActiveAuthService } from '../auth'
import type { RemoteConnectionService } from './service'

function accessFailure(event: IpcMainInvokeEvent): RemoteResult<never> | null {
  const failure = getActiveAuthService().settingsAccessFailure(event.sender)
  if (failure === null) return null
  return { ok: false, error: { code: failure.error.code, message: failure.error.message } }
}

/**
 * 远端配置与会话通道沿用本地应用认证守卫：未通过本地登录的窗口
 * 不能读取、保存或撤销远端凭据。状态变化向全部存活窗口广播。
 */
export function registerRemoteHandlers(service: RemoteConnectionService): void {
  service.subscribe((state) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue
      const contents = window.webContents
      if (contents.isDestroyed()) continue
      contents.send(REMOTE_CHANNELS.stateChanged, state)
    }
  })

  const guarded = <Args extends unknown[], T>(run: (...args: Args) => Promise<T>) =>
    async (event: IpcMainInvokeEvent, ...args: Args): Promise<RemoteResult<T> | T> => {
      const failure = accessFailure(event)
      if (failure !== null) return failure
      return run(...args)
    }

  ipcMain.handle(REMOTE_CHANNELS.getState, guarded(async () => ({ ok: true as const, value: await service.getState() })))
  ipcMain.handle(REMOTE_CHANNELS.configure, guarded((input: unknown) => service.configure(input)))
  ipcMain.handle(REMOTE_CHANNELS.check, guarded(() => service.check()))
  ipcMain.handle(REMOTE_CHANNELS.login, guarded((input: unknown) => service.login(input)))
  ipcMain.handle(REMOTE_CHANNELS.logout, guarded(() => service.logout()))
  ipcMain.handle(REMOTE_CHANNELS.updateCredentials, guarded((input: unknown) => service.updateCredentials(input)))
}
