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
  ipcMain.handle(channel, async (event, ...args) => {
    requireAccess(event.sender)
    try {
      return await handler(event, ...args as Args)
    } catch (error) {
      // Electron invoke 只传递异常消息。显式传输业务错误码，避免用中文文案推断错误类型。
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(error.code)) {
        throw Object.assign(new Error(error.code + ': ' + error.message, { cause: error }), { code: error.code })
      }
      throw error
    }
  })
}
