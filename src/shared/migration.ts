export const MIGRATION_SOURCE_SCHEMA_VERSION = 14
export const LOCAL_SOURCE_INSTANCE_METADATA_KEY = 'migration_source_instance_id'
export const MIGRATION_POINTER_METADATA_KEY = 'first_migration_pointer'

export const MIGRATION_CHANNELS = {
  getState: 'migration:get-state',
  precheck: 'migration:precheck',
  start: 'migration:start',
  cancel: 'migration:cancel',
  reconcile: 'migration:reconcile',
  abandonBatch: 'migration:abandon-batch',
  changed: 'migration:changed'
} as const

export type MigrationPhase =
  | 'idle'
  | 'precheck'
  | 'snapshot'
  | 'uploading'
  | 'committing'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type MigrationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly message: string }

export interface MigrationPrecheckInfo {
  readonly localGoodsCount: number
  readonly localColorCount: number
  /** 本地引用到的不同图片文件数（未按内容去重前的展示参考值；正式快照按内容 SHA-256 去重） */
  readonly localImageCount: number
  readonly targetEmpty: boolean
  readonly targetGoodsCount: number
  readonly targetColorCount: number
  /** 远端当前未结束批次 ID（无则 null），用于发现创建批次丢响应后的孤儿批次 */
  readonly activeBatchId: string | null
  /** 本机保存指针中的批次 ID */
  readonly localBatchId: string | null
  /** 是否为与本地暂存快照匹配、可直接继续上传的远端批次 */
  readonly resumable: boolean
  readonly message: string | null
}

export interface MigrationResultSummary {
  readonly goodsCount: number
  readonly colorCount: number
  readonly imageCount: number
}

export interface MigrationState {
  readonly phase: MigrationPhase
  readonly batchId: string | null
  readonly expectedGoodsCount: number
  readonly expectedColorCount: number
  readonly expectedImageCount: number
  readonly totalChunks: number
  readonly uploadedChunks: number
  readonly uploadedImages: number
  readonly percent: number
  readonly errorCode: string | null
  readonly errorMessage: string | null
  /** 本地暂存快照完整存在，可断点继续未完成批次 */
  readonly canResume: boolean
  /** 未完成的远端批次会阻止数据源切换 */
  readonly switchBlocked: boolean
  readonly running: boolean
  readonly result: MigrationResultSummary | null
  readonly updatedAt: string
}

export interface MigrationBridge {
  getState(): Promise<MigrationState>
  precheck(): Promise<MigrationResult<MigrationPrecheckInfo>>
  start(): Promise<MigrationResult<MigrationState>>
  cancel(): Promise<MigrationResult<MigrationState>>
  reconcile(): Promise<MigrationResult<MigrationState>>
  /** 取消用户明确确认远端残留的未结束批次（不得静默调用） */
  abandonBatch(batchId: string): Promise<MigrationResult<MigrationState>>
  onChanged(listener: (state: MigrationState) => void): () => void
}
