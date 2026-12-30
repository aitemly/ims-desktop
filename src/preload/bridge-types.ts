/**
 * 桌面 Preload / Window Bridge 的类型名称。
 * 直接复用 @ims/contracts 中对应的客户端接口，保证 Bridge 与契约客户端结构一致。
 */
import type {
  AuthClient,
  DataSourceClient,
  GoodsClient,
  GoodsTransferClient,
  MigrationClient,
  RemoteClient,
  RuntimeClient,
  SettingsClient,
  UpdateClient
} from '@ims/contracts'

export type RuntimeBridge = RuntimeClient
export type AuthBridge = AuthClient
export type GoodsBridge = GoodsClient
export type GoodsTransferBridge = GoodsTransferClient
export type SettingsBridge = SettingsClient
export type DataSourceBridge = DataSourceClient
export type RemoteBridge = RemoteClient
export type MigrationBridge = MigrationClient
export type UpdateBridge = UpdateClient
