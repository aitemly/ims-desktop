import { runDesktopApplication } from '../desktop-runner'
import { bootstrapRemoteComposition } from '../remote-only/composition'

// 无源验证桌面入口：本地服务与远端业务后端均不装配（远端连接配置仍可用），未选择状态 active=null 由 UI 明确展示。
runDesktopApplication({
  label: 'no-source',
  createComposition: (ctx) => bootstrapRemoteComposition({
    variant: 'no-source',
    updater: ctx.updater,
    userDataDir: ctx.userDataDir,
    appVersion: ctx.appVersion,
    isPackaged: ctx.isPackaged,
    feedUrlOverride: ctx.feedUrlOverride,
    enableRemoteDataBackend: false,
    defaultSource: null
  })
})
