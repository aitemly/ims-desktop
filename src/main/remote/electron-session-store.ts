import { app, safeStorage } from 'electron'
import { RemoteSessionStore } from './session-store'

/** 必须在 app ready 之后创建：safeStorage 的可用性依赖 Electron 初始化完成。 */
export function createElectronRemoteSessionStore(): RemoteSessionStore {
  return new RemoteSessionStore({
    directory: app.getPath('userData'),
    secureStorage: safeStorage
  })
}
