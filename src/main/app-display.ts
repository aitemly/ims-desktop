import { app } from 'electron'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { APP_DESCRIPTION, APP_DISPLAY_NAME } from '@ims/contracts'

export function configureAppDisplay(): void {
  // 独立开发数据目录，不读写旧版配置、业务库和会话。
  const userDataPath = join(app.getPath('appData'), 'IMS Desktop')
  mkdirSync(userDataPath, { recursive: true })
  app.setPath('userData', userDataPath)
  app.setPath('sessionData', userDataPath)
  app.setName(APP_DISPLAY_NAME)
}

export function configureAboutPanel(): void {
  app.setAboutPanelOptions({
    applicationName: APP_DISPLAY_NAME,
    applicationVersion: app.getVersion(),
    version: app.getVersion(),
    credits: APP_DESCRIPTION
  })
}
