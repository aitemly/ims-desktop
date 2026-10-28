import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { requireAuthenticatedSession } from './auth'

export function protectedHandle<Args extends unknown[]>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: Args) => unknown
): void {
  ipcMain.handle(channel, (event, ...args) => {
    requireAuthenticatedSession(event.sender)
    return handler(event, ...args as Args)
  })
}
