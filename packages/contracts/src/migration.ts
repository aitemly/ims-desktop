type MaybePromise<T> = T | Promise<T>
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

export interface SnapshotManifestChunk {
  readonly chunkNumber: number
  readonly sha256: string
  readonly goodsCount: number
  readonly colorCount: number
  readonly sizeBytes: number
  readonly fileName: string
}

export interface SnapshotManifestImage {
  readonly id: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly contentType: string
  readonly fileName: string
}

export interface SnapshotManifest {
  readonly formatVersion: 1
  readonly snapshotId: string
  readonly sourceInstanceId: string
  readonly sourceSchemaVersion: number
  readonly manifestSha256: string
  readonly goodsCount: number
  readonly colorCount: number
  readonly imageCount: number
  readonly chunks: readonly SnapshotManifestChunk[]
  readonly images: readonly SnapshotManifestImage[]
}

/** 首次迁移本地受限数据端口（纯数据契约，可同进程实现或跨进程 RPC 代理） */
export interface LocalMigrationStagingPort {
  getMigrationStats(): MaybePromise<{ goodsCount: number; colorCount: number; imageCount: number }>
  getSourceInstanceId(): MaybePromise<string>
  loadMigrationPointer(): MaybePromise<string | null>
  saveMigrationPointer(value: string | null): MaybePromise<void>
  captureMigrationSnapshot(sourceInstanceId: string): Promise<{ snapshotId: string; manifest: SnapshotManifest }>
  loadMigrationManifest(snapshotId: string): MaybePromise<SnapshotManifest | null>
  hasMigrationSnapshotFiles(manifest: SnapshotManifest): MaybePromise<boolean>
  readMigrationStagedFile(request: { snapshotId: string; fileName: string; sha256: string; sizeBytes: number }): MaybePromise<Uint8Array>
  readMigrationProgress(snapshotId: string): MaybePromise<string[]>
  writeMigrationProgress(request: { snapshotId: string; uploadedImageIds: string[] }): MaybePromise<void>
  discardMigrationSnapshot(snapshotId: string): MaybePromise<void>
}
