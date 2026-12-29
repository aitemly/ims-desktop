import { BrowserWindow, ipcMain } from 'electron'
import { DATA_SOURCE_CHANNELS } from '../ipc/channels'
import { protectedHandle } from '../auth-guard'
import type { DataSourceManager } from '@ims/adapter/router'
import { SwitchPrecheckBroker } from './precheck'

export interface DataSourceHandlerOptions {
  /** 多窗口预检查协调器；提供后注册受控回复通道（仅主进程发起 ID 的回复被接受） */
  precheckBroker?: SwitchPrecheckBroker
}

/** 基于当前存活 BrowserWindow 的预检查协调器；窗口销毁即时视为无阻塞 */
export function createWindowPrecheckBroker(timeoutMs?: number): SwitchPrecheckBroker {
  return new SwitchPrecheckBroker({
    timeoutMs,
    getParticipants: () => BrowserWindow.getAllWindows()
      .filter((window) => !window.isDestroyed() && !window.webContents.isDestroyed())
      .map((window) => {
        const contents = window.webContents
        return {
          id: contents.id,
          isDestroyed: () => window.isDestroyed() || contents.isDestroyed(),
          send: (channel, payload) => {
            if (!window.isDestroyed() && !contents.isDestroyed()) contents.send(channel, payload)
          },
          onceDestroyed: (listener) => {
            contents.once('destroyed', listener)
            return () => {
              try { contents.removeListener('destroyed', listener) } catch { /* webContents 已销毁 */ }
            }
          }
        }
      })
  })
}

/**
 * 数据源通道只注册一次：查询状态、请求切换、订阅状态变化。
 * 状态变化（含 transitioning 翻转和提交）向全部存活窗口广播完整快照。
 */
export function registerDataSourceHandlers(manager: DataSourceManager, options: DataSourceHandlerOptions = {}): void {
  manager.subscribe((state) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue
      const contents = window.webContents
      if (contents.isDestroyed()) continue
      contents.send(DATA_SOURCE_CHANNELS.changed, state)
    }
  })

  protectedHandle(DATA_SOURCE_CHANNELS.getState, () => manager.getState())
  protectedHandle(DATA_SOURCE_CHANNELS.switch, (_event, input: unknown) => {
    const target = typeof input === 'object' && input !== null ? (input as { target?: unknown }).target : undefined
    return manager.switchSource(target)
  })
  protectedHandle(DATA_SOURCE_CHANNELS.acknowledgeUnknown, () => manager.acknowledgeUnknownOutcomes())
  if (options.precheckBroker) {
    const broker = options.precheckBroker
    // 预检查回复是切换协调 IPC：登录页窗口在本地未登录时也必须能回复，避免触发 10s 超时。
    // 不携带任何业务数据，broker 严格校验 sender.id、switchRequestId 和当前 checking 批次。
    ipcMain.handle(DATA_SOURCE_CHANNELS.precheckReply, (event, reply: unknown) =>
      broker.submit(event.sender.id, reply))
  }
}
