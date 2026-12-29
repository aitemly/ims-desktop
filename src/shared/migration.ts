// @deprecated 短期兼容转发入口（Task 09 清理）。新代码请从 @ims/contracts 或宿主通信层导入。
export { MIGRATION_SOURCE_SCHEMA_VERSION, LOCAL_SOURCE_INSTANCE_METADATA_KEY, MIGRATION_POINTER_METADATA_KEY } from '@ims/contracts'
export type {
  MigrationPhase, MigrationResult, MigrationPrecheckInfo, MigrationResultSummary, MigrationState
} from '@ims/contracts'
export { MIGRATION_CHANNELS } from '../main/ipc/channels'
export type { MigrationBridge } from '../preload/bridge-types'
