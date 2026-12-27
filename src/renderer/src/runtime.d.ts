import type { GoodsBridge } from '../../shared/goods'
import type { RuntimeBridge } from '../../shared/runtime'
import type { GoodsTransferBridge } from '../../shared/goods-transfer'
import type { AuthBridge } from '../../shared/auth'
import type { SettingsBridge } from '../../shared/settings'
import type { DataSourceBridge } from '../../shared/data-source'
import type { RemoteBridge } from '../../shared/remote'
import type { MigrationBridge } from '../../shared/migration'
import type { UpdateBridge } from '../../shared/update'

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
