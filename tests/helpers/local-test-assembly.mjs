/**
 * 公共本地测试装配工厂（纯 ESM JS，替代各测试手工重复注册 Handler 的序列）：
 * 复用传入的本地 LocalService 实例连接，通过 options.load 加载真实模块并注册 Handler。
 * 纯后端单测可传 registerIpcHandlers: false 只拿调度器而不触碰全局 ipcMain。
 */
export async function createLocalTestAssembly(options) {
  const load = options.load
  const { bootstrapApplicationStorage } = await load('/src/main/app-storage/bootstrap.ts')
  const { DataSourceManager } = await load('/packages/adapter/src/router.ts')
  const { AuthService, registerAuthHandlers } = await load('/src/main/auth.ts')
  const { SettingsService, registerSettingsHandlers } = await load('/src/main/settings/index.ts')
  const { registerGoodsHandlers } = await load('/src/main/goods.ts')
  const { registerDataSourceHandlers } = await load('/src/main/data-source/ipc.ts')
  const { registerGoodsTransferHandlers } = await load('/src/main/goods-transfer.ts')

  const service = options.localService
  service.initialize()
  const appStorage = bootstrapApplicationStorage({ userDataDir: service.dataDir })
  const { database, dataSourcePersistence: persistence } = appStorage

  const authService = new AuthService(database)
  const settingsService = new SettingsService(database, authService)

  const manager = await DataSourceManager.create({
    backends: { local: service.goods },
    transfer: {
      local: service.createImportTransfer(options.inspectorFactory ? { inspectorFactory: options.inspectorFactory } : undefined)
    },
    persistence,
    ...(options.managerOptions ?? {})
  })

  if (options.registerIpcHandlers !== false) {
    registerAuthHandlers(authService)
    registerSettingsHandlers(settingsService)
    registerGoodsHandlers(manager)
    registerDataSourceHandlers(manager)
    if (options.loadImage) {
      registerGoodsTransferHandlers({
        manager,
        loadImage: options.loadImage,
        ...(options.importTemplate ? { importTemplate: options.importTemplate } : {})
      })
    }
  }

  return {
    service,
    database,
    authService,
    settingsService,
    manager,
    close() { appStorage.close(); service.close() }
  }
}
