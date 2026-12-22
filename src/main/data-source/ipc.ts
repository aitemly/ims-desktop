import { BrowserWindow } from 'electron'
import { DATA_SOURCE_CHANNELS } from '../../shared/data-source'
import { protectedHandle } from '../auth-guard'
import type { DataSourceManager } from './manager'

/**
 * 数据源通道只注册一次：查询状态、请求切换、订阅状态变化。
 * 状态变化（含 transitioning 翻转和提交）向全部存活窗口广播完整快照。
 */
export function registerDataSourceHandlers(manager: DataSourceManager): void {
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
}
