import { app } from 'electron'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { APP_DESCRIPTION, APP_DISPLAY_NAME } from '../shared/app-info'

export function configureAppDisplay(): void {
  // 显示名与存储目录分开，沿用旧目录，避免改名后生成新的空数据库。
  const userDataPath = join(app.getPath('appData'), 'IMS Local')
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
