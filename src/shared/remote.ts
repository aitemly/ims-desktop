// @deprecated 短期兼容转发入口（Task 09 清理）。新代码请从 @ims/contracts 或宿主通信层导入。
export { REMOTE_CHANNELS } from '../main/ipc/channels'
export type {
  RemoteConnectionStatus, RemoteConnectionError, RemoteConnectionState, RemoteResult,
  ConfigureRemoteRequest, RemoteLoginRequest, RemoteCredentialsRequest
} from '@ims/contracts'
export type { RemoteBridge } from '../preload/bridge-types'
