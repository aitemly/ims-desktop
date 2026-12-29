import type { SnapshotManifest } from './migration/snapshot.ts'
import type { MaybePromise } from './types.ts'

/**
 * 本地服务对外提供的首次迁移受限数据接口。
 * 参数与返回值均为可结构化克隆的数据，不传递函数、句柄、窗口或外部文件路径。
 * 返回值允许同步或 Promise，以同时支持同进程与跨进程 RPC 代理。
 */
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
