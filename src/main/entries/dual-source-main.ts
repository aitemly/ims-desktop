import { runDesktopApplication } from '../desktop-runner'
import { bootstrapMainServices } from '../bootstrap'

// 双源验证桌面入口（显式验证变体，不改变正式标准入口默认开放范围）：同时启用本地子进程后端与远端会话业务后端。
runDesktopApplication({
  label: 'dual-source',
  createComposition: (ctx) => bootstrapMainServices({
    updater: ctx.updater,
    userDataDir: ctx.userDataDir,
    appVersion: ctx.appVersion,
    isPackaged: ctx.isPackaged,
    feedUrlOverride: ctx.feedUrlOverride,
    enableLocalService: true,
    enableRemoteDataBackend: true,
    defaultSource: 'local'
  })
})
