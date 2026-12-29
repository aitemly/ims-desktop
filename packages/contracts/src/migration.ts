import { toContractError, type ContractResult } from './api.ts'

export const MIGRATION_SOURCE_SCHEMA_VERSION = 14
export const LOCAL_SOURCE_INSTANCE_METADATA_KEY = 'migration_source_instance_id'
export const MIGRATION_POINTER_METADATA_KEY = 'first_migration_pointer'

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
  readonly localImageCount: number
  readonly targetEmpty: boolean
  readonly targetGoodsCount: number
  readonly targetColorCount: number
  readonly activeBatchId: string | null
  readonly localBatchId: string | null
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
  readonly canResume: boolean
  readonly switchBlocked: boolean
  readonly running: boolean
  readonly result: MigrationResultSummary | null
  readonly updatedAt: string
}

/** 旧 MigrationResult（扁平 code/message）→ 统一 ContractResult */
export function fromMigrationResult<T>(result: MigrationResult<T>): ContractResult<T> {
  if (result.ok) return { ok: true, value: result.value }
  return { ok: false, error: toContractError({ code: result.code, message: result.message }) }
}
