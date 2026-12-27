import { BrowserWindow, ipcMain } from 'electron'
import { UPDATE_CHANNELS } from '../../shared/update'
import type { UpdateService } from './service'

export function registerUpdateHandlers(service: UpdateService): void {
  ipcMain.handle(UPDATE_CHANNELS.getState, () => ({ ok: true as const, value: service.getState() }))
  ipcMain.handle(UPDATE_CHANNELS.check, () => service.check())
  ipcMain.handle(UPDATE_CHANNELS.download, () => service.download())
  ipcMain.handle(UPDATE_CHANNELS.install, () => service.install())
  ipcMain.handle(UPDATE_CHANNELS.openReleasePage, () => service.openReleasePage())

  service.subscribe((state) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(UPDATE_CHANNELS.changed, state)
      }
    }
  })
}
