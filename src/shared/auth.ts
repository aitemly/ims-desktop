// @deprecated 短期兼容转发入口（Task 09 清理）。新代码请从 @ims/contracts 或宿主通信层导入。
export { AUTH_CHANNELS } from '../main/ipc/channels'
export type { AuthState, LoginRequest, SetCredentialsRequest, DisableLoginRequest } from '@ims/contracts'
export type { AuthBridge } from '../preload/bridge-types'
