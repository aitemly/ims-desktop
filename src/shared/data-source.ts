// @deprecated 短期兼容转发入口（Task 09 清理）。新代码请从 @ims/contracts 或宿主通信层导入。
export { DATA_SOURCE_CHANNELS } from '../main/ipc/channels'
export { isDataSourceTransitionReadError, isDataSource, formatPrecheckBlockers } from '@ims/contracts'
export type {
  DataSource, DataSourceErrorCode, DataSourcePhase, DataSourceState, DataSourceSwitchInput,
  SwitchPrecheckRequest, SwitchPrecheckReply, SwitchPrecheckOutcome
} from '@ims/contracts'
export type { DataSourceBridge } from '../preload/bridge-types'
