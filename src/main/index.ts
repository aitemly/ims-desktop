import { runDesktopApplication } from './desktop-runner'
import { bootstrapMainServices } from './bootstrap'

// 标准桌面入口：默认本地数据源，同时启用远端业务后端与完整远端能力；IMS_ENABLE_REMOTE_DATA=0 可显式关闭。
runDesktopApplication({
  label: 'standard',
  createComposition: (ctx) => bootstrapMainServices({
    updater: ctx.updater,
    userDataDir: ctx.userDataDir,
    appVersion: ctx.appVersion,
    isPackaged: ctx.isPackaged,
    feedUrlOverride: ctx.feedUrlOverride,
    enableLocalService: process.env.IMS_LOCAL_SERVICE !== 'disabled',
    enableRemoteDataBackend: process.env.IMS_ENABLE_REMOTE_DATA !== '0'
  })
})
