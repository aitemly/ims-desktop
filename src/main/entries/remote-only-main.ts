import { runDesktopApplication } from '../desktop-runner'
import { bootstrapRemoteComposition } from '../remote-only/composition'

// 纯远端桌面入口：无本地服务、Local Adapter、子进程或本地迁移实现的静态依赖；远端业务后端默认启用连接真实 ims-service。
runDesktopApplication({
  label: 'remote-only',
  createComposition: (ctx) => bootstrapRemoteComposition({
    variant: 'remote-only',
    updater: ctx.updater,
    userDataDir: ctx.userDataDir,
    appVersion: ctx.appVersion,
    isPackaged: ctx.isPackaged,
    feedUrlOverride: ctx.feedUrlOverride,
    enableRemoteDataBackend: true,
    defaultSource: 'remote'
  })
})
