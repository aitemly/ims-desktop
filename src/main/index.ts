import { runDesktopApplication } from './desktop-runner'
import { bootstrapMainServices } from './bootstrap'

// 标准桌面入口：保留本地服务 Utility Process，远端业务切换按既有默认开关（生产默认不注入远端业务后端）。
runDesktopApplication({
  label: 'standard',
  createComposition: (ctx) => bootstrapMainServices({
    updater: ctx.updater,
    userDataDir: ctx.userDataDir,
    appVersion: ctx.appVersion,
    isPackaged: ctx.isPackaged,
    feedUrlOverride: ctx.feedUrlOverride,
    enableLocalService: process.env.IMS_LOCAL_SERVICE !== 'disabled',
    enableRemoteDataBackend: process.env.IMS_ENABLE_REMOTE_DATA === '1'
  })
})
