import type { AdapterClient } from '@ims/contracts'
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

/** 桌面 Preload 暴露的全局 Bridge 集合（仅在桌面绑定层读取） */
export interface DesktopBridgeWindow {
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

/**
 * 将桌面 Preload Bridge 装配为契约 AdapterClient。
 * 这是桌面端唯一访问 window.*Api / window.runtime 的模块；UI 组件只通过 Provider 注入使用。
 */
export function createDesktopAdapterClient(source: DesktopBridgeWindow = window): AdapterClient {
  return {
    business: {
      goods: source.goodsApi,
      transfer: source.goodsTransferApi,
      dataSource: source.dataSourceApi,
      migration: source.migrationApi
    },
    platform: {
      auth: source.authApi,
      settings: source.settingsApi,
      remote: source.remoteApi,
      update: source.updateApi,
      runtime: source.runtime
    }
  }
}
