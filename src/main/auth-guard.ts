import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { requireAccess } from './auth'

/**
 * 业务通道守卫（`goods:*` / `goods-transfer:*`）：
 * 免登录直接放行；开启登录后必须已认证，否则抛异常（沿用现有导入导出结果包装语义）。
 */
export function protectedHandle<Args extends unknown[]>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: Args) => unknown
): void {
  ipcMain.handle(channel, (event, ...args) => {
    requireAccess(event.sender)
    return handler(event, ...args as Args)
  })
}
