import type {
  AuthBridge,
  DataSourceBridge,
  GoodsBridge,
  GoodsTransferBridge,
  MigrationBridge,
  RemoteBridge,
  RuntimeBridge,
  SettingsBridge,
  UpdateBridge
} from '../../preload/bridge-types'

declare global {
  interface Window {
    readonly runtime: RuntimeBridge
    readonly goodsApi: GoodsBridge
    readonly goodsTransferApi: GoodsTransferBridge
    readonly authApi: AuthBridge
    readonly settingsApi: SettingsBridge
    readonly dataSourceApi: DataSourceBridge
    readonly remoteApi: RemoteBridge
    readonly migrationApi: MigrationBridge
    readonly updateApi: UpdateBridge
  }
}

export {}
